import { parseDiffStat } from '../../components/ui/diff-stat'
import type { ChatMessage, ChatMessageDetail, TaskView } from '../../shared/api'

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
  /**
   * 计划清单（§4.4）：`planned` 里的结构化子任务 + 它们对应的 lane 状态。
   *
   * 用它替掉「计划 3 个步骤：a / b / c」的散文行：清单项与 lane 同一个 key，
   * 点一下就能定位，而状态直接来自 lane，不用再解析文字。
   */
  plan: RunPlanItem[]
  /** 回合级摘要：整体状态 + 已完成数 / 总数。 */
  outcome: { state: RunState; done: number; total: number }
}

export interface RunPlanItem {
  /** 与 `RunLane.key` 同一个 key（即 `subtaskId`）。 */
  id: string
  title: string
  state: RunState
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
 * 工具行折叠态的拆分（纯函数，可单测）。
 *
 * 有三件事必须在这里收敛：
 * 1. 旧数据把状态写进了 `content`（`bash · completed`），折叠行里不想再看到它；
 * 2. 用户要看的是「哪个工具 + 具体命令/路径」，不是一个 `completed`；
 * 3. 还在跑的工具用转圈表示，跑完就消失——不写「已完成」这类副标题。
 */
export interface ToolRow {
  /** 工具名（`bash` / `read` / `skill`…），已去掉尾部的状态词。 */
  title: string
  /** 折叠行要显示的命令 / 路径 / 查询；没有或与标题重复时缺省。 */
  target?: string
  /** 还在跑：折叠行用转圈代替图标。 */
  busy: boolean
}

/** ACP 的 `ToolCallStatus`（以及旧数据里出现过的写法）。 */
const KNOWN_STATUSES = new Set([
  'completed',
  'failed',
  'cancelled',
  'canceled',
  'in_progress',
  'pending',
  'running',
])
const FINISHED_STATUSES = new Set(['completed', 'failed', 'cancelled', 'canceled'])

export function toolRow(content: string, detail: ChatMessageDetail | undefined): ToolRow {
  /* 只剥已知状态词：`运行命令 · ls` 里的 `ls` 不是状态，不能被吃掉。 */
  const match = / · ([a-z_]+)$/i.exec(content)
  const trailing = match?.[1]?.toLowerCase()
  const isStatus = trailing !== undefined && KNOWN_STATUSES.has(trailing)
  const title = (match !== null && isStatus ? content.slice(0, match.index) : content).trim()

  const status = (
    detail?.status ?? (isStatus && trailing !== undefined ? trailing : '')
  ).toLowerCase()
  const busy = status !== '' && !FINISHED_STATUSES.has(status)

  const target = detail?.command ?? detail?.path ?? detail?.pattern
  const showTarget = target !== undefined && target !== '' && !title.includes(target)
  return { title, ...(showTarget ? { target } : {}), busy }
}

/**
 * ACP 的工具结果常把结构信息包在 `<path>/<type>/<content>` 里：
 *
 * ```text
 * <path>/a/b.py</path>
 * <type>file</type>
 * <content>
 * 1: ...
 * ```
 *
 * 路径与类型已经在展开块的头行显示了，预览里再出现一次只是噪声。
 * 只在**开头就是这个形状**时剥壳；普通输出原样返回。
 */
export function stripToolWrapper(output: string): string {
  const match = /^<path>[^\n]*<\/path>\n<type>[^\n]*<\/type>\n<content>\n?/.exec(output)
  if (match === null) return output
  return output.slice(match[0].length).replace(/\n<\/content>\s*$/, '')
}

/** 回答超过这个规模就先折起来；短回答不折，免得每句都多一个按钮。 */
export const ANSWER_COLLAPSE_CHARS = 1_000
export const ANSWER_COLLAPSE_LINES = 18

/**
 * 回合的最终回答是否长到需要默认折叠。
 *
 * 按「字符数」或「行数」任一超限判定：一份结构化报告（表格 / 多段清单）
 * 往往不算字符很多，但行数很多，两者都要能触发。
 */
export function answerIsLong(content: string): boolean {
  return (
    content.length >= ANSWER_COLLAPSE_CHARS || content.split('\n').length > ANSWER_COLLAPSE_LINES
  )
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

/** lane 的副标题：工具行带上命令/路径（正文里已不再携带状态）。 */
function laneLine(message: ChatMessage, detail: ChatMessageDetail | undefined): string {
  if (message.stage !== 'tool') return message.content
  const row = toolRow(message.content, detail)
  return row.target === undefined ? row.title : `${row.title} · ${row.target}`
}

export function buildRunView(messages: readonly ChatMessage[]): RunView {
  const lanes: RunLane[] = []
  const byKey = new Map<string, RunLane>()
  const shared: ChatMessage[] = []
  /** 降级配对用：同一个 Agent 可能有多条轨道，取最近一条还没收尾的。 */
  const byAgent = new Map<string, RunLane[]>()
  /** 计划清单的原始顺序；重复下发（重规划）时按 id 去重，保留第一次出现的位置。 */
  const planOrder: { id: string; title: string }[] = []
  const planIds = new Set<string>()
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
        if (!planIds.has(item.id)) {
          planIds.add(item.id)
          planOrder.push({ id: item.id, title: item.title })
        }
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
      lane.lastLine = laneLine(message, detail)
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
  const plan = planOrder.map((item) => ({
    id: item.id,
    title: item.title,
    state: byKey.get(item.id)?.state ?? 'queued',
  }))
  return { shared, lanes, plan, outcome }
}

/** 超过这么久没有任何新输出，就认为这条轨道可能卡住了（纯前端判断，两分钟）。 */
export const LANE_STALL_MS = 2 * 60_000

/** 这条轨道最后一次有动静的时间戳；拿不到时间时返回 undefined。 */
function lastActivityAt(lane: RunLane): number | undefined {
  const stamp = lane.steps.at(-1)?.createdAt ?? lane.startedAt
  if (stamp === undefined) return undefined
  const at = Date.parse(stamp)
  return Number.isFinite(at) ? at : undefined
}

/**
 * 在跑的轨道距离上次输出过去了多久。
 *
 * 只对 `running` 有意义：收尾的轨道“没有输出”是正常的。
 * `nowMs <= 0` 表示调用方没有时钟（例如静态渲染），此时不判断。
 */
export function laneIdleMs(lane: RunLane, nowMs: number): number | undefined {
  if (lane.state !== 'running' || nowMs <= 0) return undefined
  const at = lastActivityAt(lane)
  if (at === undefined) return undefined
  return Math.max(0, nowMs - at)
}

/**
 * 轨道的用时：在跑的用真实时钟走，收尾的用记下来的时长。
 *
 * 收尾后 `elapsedMs` 只算到最后一行的 `createdAt`；在跑时必须另取当前时间，
 * 否则计时会在派单那一刻冻住（真实反馈：分轨计时一直停在 0:00）。
 */
export function laneElapsedMs(lane: RunLane, nowMs: number): number | undefined {
  if (lane.state === 'queued') return undefined
  if (lane.state === 'running' && nowMs > 0 && lane.startedAt !== undefined) {
    const at = Date.parse(lane.startedAt)
    if (Number.isFinite(at)) return Math.max(0, nowMs - at)
  }
  return lane.elapsedMs
}

function summaryState(lanes: readonly RunLane[]): RunState {
  if (lanes.some((lane) => lane.state === 'failed')) return 'failed'
  if (lanes.some((lane) => lane.state === 'needs_you')) return 'needs_you'
  if (lanes.some((lane) => lane.state === 'running')) return 'running'
  if (lanes.length > 0 && lanes.every((lane) => lane.state === 'done')) return 'done'
  return 'queued'
}

/**
 * 一条 lane 的产物：哪些文件、大概多少行、要不要展开看 patch。
 *
 * 数据来自 `TaskView.executions[].evidence`（`Execution` 本来就带 `subtaskId`），
 * 不需要为「谁改了什么」再请求一次。
 */
export interface LaneArtifact {
  files: readonly string[]
  diffstat?: string
  diff?: string
  diffTruncated: boolean
  /** `+N −M`；算不出来时为 undefined（例如只读任务）。 */
  added?: number
  removed?: number
}

/**
 * 按 subtaskId 与 executionId 双键索引产物，`RunLane` 两个都有。
 *
 * 同一子任务重试多次时后一次覆盖前一次（读者关心的是最终产物）。
 */
export function laneArtifacts(executions: TaskView['executions']): Map<string, LaneArtifact> {
  const byKey = new Map<string, LaneArtifact>()
  for (const execution of executions) {
    const evidence = execution.evidence
    if (evidence === undefined) continue
    const files = evidence.changedFiles ?? []
    const hasDiff = evidence.diff !== undefined && evidence.diff !== ''
    if (files.length === 0 && !hasDiff) continue
    const totals = diffTotals(evidence.diffstat)
    const artifact: LaneArtifact = {
      files,
      ...(evidence.diffstat === undefined ? {} : { diffstat: evidence.diffstat }),
      ...(hasDiff ? { diff: evidence.diff } : {}),
      diffTruncated: evidence.diffTruncated === true,
      ...totals,
    }
    if (execution.subtaskId !== undefined) byKey.set(execution.subtaskId, artifact)
    byKey.set(execution.id, artifact)
  }
  return byKey
}

/**
 * `git diff --stat` 每行的 `+`/`-` 是按宽度**缩放**过的，不能直接相加；
 * 结尾的 summary 行（`2 files changed, 14 insertions(+), 8 deletions(-)`）才是精确值。
 * 没有 summary 时才退回累加（数字可能偏小，总比不显示诚实）。
 */
function diffTotals(stat: string | undefined): { added?: number; removed?: number } {
  if (stat === undefined || stat.trim() === '') return {}
  const parsed = parseDiffStat(stat)
  if (parsed.summary !== undefined) {
    const added = /(\d+) insertions?\(\+\)/.exec(parsed.summary)
    const removed = /(\d+) deletions?\(-\)/.exec(parsed.summary)
    return { added: Number(added?.[1] ?? 0), removed: Number(removed?.[1] ?? 0) }
  }
  if (parsed.files.length === 0) return {}
  return {
    added: parsed.files.reduce((sum, file) => sum + file.added, 0),
    removed: parsed.files.reduce((sum, file) => sum + file.removed, 0),
  }
}
