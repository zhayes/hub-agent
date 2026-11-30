import type { ChatMessage, ChatMessageDetail } from '../../shared/api'

/**
 * 把「一个回合的过程消息」派生成可渲染的运行视图（纯函数，零 IO）。
 *
 * 存在的理由：界面原来直接从消息流推结构，所以并行只能退化成顺序——
 * 3 个 Agent 同时跑，读起来是「派给 A」「派给 B」「A 的工具」「B 的工具」交错。
 * 分组必须来自结构化字段（`detail.subtaskId`），不能解析中文散文。
 *
 * 老数据没有 `subtaskId`：按 `agentName` + 相邻顺序降级配对，
 * 表现与现状等价，不产生空轨道，也不产生「未知」行。
 */

/** 一条轨道（一个子任务）的状态。 */
export type RunState = 'queued' | 'running' | 'needs_you' | 'failed' | 'done'

export interface RunLane {
  /** `subtaskId`；老数据降级成 `agent:<名字>#<序号>`。 */
  key: string
  subtaskId?: string
  agentName?: string
  /** 跨机派单的目标标签（这类行没有 agentName）。 */
  peer?: string
  /** 来自计划的标题；拿不到时为空，不猜。 */
  title?: string
  state: RunState
  startedAt?: string
  endedAt?: string
  elapsedMs?: number
  /** 该轨道最后一行的内容（工具 / 思考 / 输出），不含派单完成这类状态行。 */
  lastLine?: string
  verdict?: string
  executionId?: string
  /** 归属到这条轨道的原始消息，顺序保留。 */
  steps: ChatMessage[]
}

export interface RunView {
  /** 编排行：thinking / planned / 跨机汇总 / 全局等待 / 验收。 */
  shared: ChatMessage[]
  lanes: RunLane[]
  /** 回合级摘要：整体状态 + 已完成数 / 总数。 */
  outcome: { state: RunState; done: number; total: number }
}

export function parseDetail(raw: string | undefined): ChatMessageDetail | undefined {
  if (raw === undefined || raw === '') return undefined
  try {
    const value: unknown = JSON.parse(raw)
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
    return value as ChatMessageDetail
  } catch {
    return undefined
  }
}

/**
 * 按消息对象缓存解析结果。
 *
 * 回合块每次进度更新都会重建，而消息对象的引用是稳定的；
 * 不缓存的话，200 个可见回合 × 每回合上百步会在每次更新时重复解析。
 */
const DETAIL_CACHE = new WeakMap<ChatMessage, ChatMessageDetail | undefined>()

function detailOf(message: ChatMessage): ChatMessageDetail | undefined {
  if (DETAIL_CACHE.has(message)) return DETAIL_CACHE.get(message)
  const parsed = parseDetail(message.detail)
  DETAIL_CACHE.set(message, parsed)
  return parsed
}

const isLaneStep = (stage: ChatMessage['stage']): boolean =>
  stage === 'tool' || stage === 'thought' || stage === 'output'

export function buildRunView(messages: readonly ChatMessage[]): RunView {
  const lanes: RunLane[] = []
  const byKey = new Map<string, RunLane>()
  const shared: ChatMessage[] = []
  /** 降级配对用：同一个 Agent 可能有多条轨道，取最近一条还没收尾的。 */
  const byAgent = new Map<string, RunLane[]>()
  let synthetic = 0

  const open = (lane: RunLane): RunLane => {
    lanes.push(lane)
    byKey.set(lane.key, lane)
    if (lane.agentName !== undefined) {
      const list = byAgent.get(lane.agentName) ?? []
      list.push(lane)
      byAgent.set(lane.agentName, list)
    }
    return lane
  }

  /**
   * 把 Agent 名字绑到已有的轨道上。
   *
   * `planned` 建出的轨道只有 id 与标题，agent 要等派单才知道；
   * 而工具行只有 agentName，靠这个索引才能回落。换 Agent 重试时从旧名下摘掉。
   */
  const bindAgent = (lane: RunLane, agent: string | undefined): void => {
    if (agent === undefined || lane.agentName === agent) return
    if (lane.agentName !== undefined) {
      const previous = byAgent.get(lane.agentName)
      if (previous !== undefined) {
        byAgent.set(
          lane.agentName,
          previous.filter((item) => item !== lane),
        )
      }
    }
    lane.agentName = agent
    const list = byAgent.get(agent) ?? []
    list.push(lane)
    byAgent.set(agent, list)
  }

  /** 已经存在的轨道优先；没有就按结构化 id 新建，id 缺失时留空由调用方决定。 */
  const laneWithId = (subtaskId: string | undefined): RunLane | undefined =>
    subtaskId === undefined ? undefined : byKey.get(subtaskId)

  /** 老数据降级：同 Agent 里最近一条还在跑的轨道。 */
  const openLaneFor = (message: ChatMessage): RunLane | undefined => {
    const agent = message.agentName
    if (agent === undefined) return undefined
    const candidates = byAgent.get(agent) ?? []
    for (let index = candidates.length - 1; index >= 0; index -= 1) {
      const lane = candidates[index]
      if (lane !== undefined && (lane.state === 'running' || lane.state === 'needs_you'))
        return lane
    }
    return undefined
  }

  const ensureLane = (input: {
    subtaskId?: string
    agentName?: string
    peer?: string
  }): RunLane => {
    if (input.subtaskId !== undefined) {
      const existing = byKey.get(input.subtaskId)
      if (existing !== undefined) return existing
    }
    synthetic += 1
    return open({
      key: input.subtaskId ?? `agent:${input.agentName ?? input.peer ?? 'unknown'}#${synthetic}`,
      ...(input.subtaskId === undefined ? {} : { subtaskId: input.subtaskId }),
      ...(input.agentName === undefined ? {} : { agentName: input.agentName }),
      ...(input.peer === undefined ? {} : { peer: input.peer }),
      state: 'queued',
      steps: [],
    })
  }

  const attach = (lane: RunLane, message: ChatMessage): void => {
    lane.steps.push(message)
  }

  const finish = (lane: RunLane, state: RunState, message: ChatMessage): void => {
    lane.state = state
    lane.endedAt = message.createdAt
    if (lane.startedAt !== undefined) {
      const start = Date.parse(lane.startedAt)
      const end = Date.parse(message.createdAt)
      if (Number.isFinite(start) && Number.isFinite(end) && end >= start) {
        lane.elapsedMs = end - start
      }
    }
  }

  for (const message of messages) {
    const detail = detailOf(message)
    const stage = message.stage

    /* 计划：先按 id 排出「排队中」的轨道，等派单来复用同一条。 */
    if (stage === 'planned' && detail?.plan !== undefined) {
      for (const item of detail.plan) {
        if (byKey.has(item.id)) continue
        open({ key: item.id, subtaskId: item.id, title: item.title, state: 'queued', steps: [] })
      }
      shared.push(message)
      continue
    }

    if (stage === 'dispatching') {
      const known = laneWithId(detail?.subtaskId)
      const lane =
        known ??
        ensureLane({
          ...(detail?.subtaskId === undefined ? {} : { subtaskId: detail.subtaskId }),
          ...(message.agentName === undefined ? {} : { agentName: message.agentName }),
          ...(detail?.peer === undefined ? {} : { peer: detail.peer }),
        })
      /* 并行时同一个子任务可能被重派（换 Agent），状态回到在跑。 */
      bindAgent(lane, message.agentName)
      /* 计划里建出的轨道只有标题，跨机目标要等派单才知道；这里补上。 */
      if (lane.peer === undefined && detail?.peer !== undefined) lane.peer = detail.peer
      lane.state = 'running'
      lane.startedAt = lane.startedAt ?? message.createdAt
      lane.endedAt = undefined
      lane.elapsedMs = undefined
      lane.verdict = undefined
      attach(lane, message)
      continue
    }

    if (stage === 'completed' || stage === 'failed') {
      const lane =
        laneWithId(detail?.subtaskId) ??
        openLaneFor(message) ??
        ensureLane({
          ...(detail?.subtaskId === undefined ? {} : { subtaskId: detail.subtaskId }),
          ...(message.agentName === undefined ? {} : { agentName: message.agentName }),
        })
      if (detail?.executionId !== undefined) lane.executionId = detail.executionId
      if (detail?.verdict !== undefined) lane.verdict = detail.verdict
      finish(lane, stage === 'completed' ? 'done' : 'failed', message)
      attach(lane, message)
      continue
    }

    if (stage === 'waiting') {
      /*
       * 只有能定位到子任务 / 执行的等待才属于某条轨道；
       * 「N 个子任务依赖未满足」「已提交远程」这类是回合级的，留在编排行。
       */
      const lane =
        laneWithId(detail?.subtaskId) ??
        (detail?.executionId === undefined
          ? undefined
          : lanes.find((item) => item.executionId === detail.executionId)) ??
        openLaneFor(message)
      if (lane === undefined) {
        shared.push(message)
        continue
      }
      if (detail?.executionId !== undefined) lane.executionId = detail.executionId
      lane.state = 'needs_you'
      attach(lane, message)
      continue
    }

    if (isLaneStep(stage)) {
      const lane = laneWithId(detail?.subtaskId) ?? openLaneFor(message)
      if (lane === undefined) {
        shared.push(message)
        continue
      }
      lane.lastLine = message.content
      attach(lane, message)
      continue
    }

    shared.push(message)
  }

  const done = lanes.filter((lane) => lane.state === 'done').length
  const outcome = {
    state: summaryState(lanes),
    done,
    total: lanes.length,
  }
  return { shared, lanes, outcome }
}

function summaryState(lanes: readonly RunLane[]): RunState {
  if (lanes.some((lane) => lane.state === 'failed')) return 'failed'
  if (lanes.some((lane) => lane.state === 'needs_you')) return 'needs_you'
  if (lanes.some((lane) => lane.state === 'running')) return 'running'
  if (lanes.length > 0 && lanes.every((lane) => lane.state === 'done')) return 'done'
  return 'queued'
}
