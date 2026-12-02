/**
 * 把一次 run 的 ACP 事件折叠成会话里可读的行。
 *
 * 规则沿用旧 event-sink 的经验：
 *   - 思考/输出按「工具调用」分段（思考 → 工具 → 思考 → 工具）；
 *   - 同一个 toolCallId 只建一行，后续就地更新；
 *   - 工具标题取更长的那个（裸工具名后到时不覆盖带命令的标题）。
 *
 * 折叠是旁路：任何错误都不能拖垮 ACP，所以整体 try/catch。
 */
import type { AcpExecutionEvent } from '../agent/acp/event'
import type { ChatWriter } from './types'

const SEGMENT_CHARS = 2_000

/**
 * 「只有心跳、没有实质进展」的阈值与节流。
 *
 * 有 Agent 在服务端连不上时会反复重试（实测 30s～2min），期间只发
 * `session_info_update` 心跳：AgentHost 的 idle 超时被心跳不断重置，用户看到
 * 的就是「运行中」但什么都没发生。这里只给一条可见提示，不杀进程、不判失败。
 */
const STALL_AFTER_MS = 90_000
const STALL_REFRESH_MS = 30_000
const WATCH_TICK_MS = 15_000

interface ToolEntry {
  id: string
  title: string
  detail?: string
  status: string
}

export interface AgentFolding {
  onEvent: (event: AcpExecutionEvent) => void
  dispose: () => void
}

export function createAgentFolding(input: {
  writer: ChatWriter
  runId: string
  agentName: string
}): AgentFolding {
  const { writer, runId, agentName } = input
  const tools = new Map<string, ToolEntry>()
  let thoughtId: string | undefined
  let thoughtText = ''
  let outputId: string | undefined
  let outputText = ''
  let timer: ReturnType<typeof setTimeout> | undefined
  let closed = false
  let lastProgressAt = Date.now()
  let watchTimer: ReturnType<typeof setInterval> | undefined
  let stallId: string | undefined
  let stallNoticedAt = 0

  const clearTimer = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
  }
  const schedule = (): void => {
    if (timer === undefined) timer = setTimeout(flush, 80)
  }
  const flush = (): void => {
    clearTimer()
    try {
      if (thoughtId !== undefined)
        writer.update(thoughtId, { content: thoughtText.slice(0, SEGMENT_CHARS) })
      if (outputId !== undefined)
        writer.update(outputId, { content: outputText.slice(0, SEGMENT_CHARS) })
    } catch {
      // 展示失败不影响执行
    }
  }
  const seal = (): void => {
    flush()
    if (thoughtId !== undefined)
      writer.finalize(thoughtId, { content: thoughtText.slice(0, SEGMENT_CHARS) })
    if (outputId !== undefined)
      writer.finalize(outputId, { content: outputText.slice(0, SEGMENT_CHARS) })
    thoughtId = undefined
    thoughtText = ''
    outputId = undefined
    outputText = ''
  }

  const closeStallNotice = (): void => {
    if (stallId === undefined) return
    try {
      writer.finalize(stallId)
    } catch {
      // 旁路：提示行关不上不影响执行
    }
    stallId = undefined
  }

  const stopWatch = (): void => {
    if (watchTimer !== undefined) {
      clearInterval(watchTimer)
      watchTimer = undefined
    }
    closeStallNotice()
  }

  /** 实质进展（思考/正文/工具/计划）：重置等待，并把先前的提示收口。 */
  const touch = (): void => {
    lastProgressAt = Date.now()
    closeStallNotice()
  }

  const reportStall = (elapsedMs: number): void => {
    const seconds = Math.round(elapsedMs / 1000)
    const content = `Agent 已 ${seconds}s 没有实质进展（仍在运行）：可能是网络/鉴权重试，也可能是长任务`
    if (stallId === undefined) {
      seal()
      stallId = writer.open({ runId, agentName, kind: 'notice', content })
      stallNoticedAt = Date.now()
      return
    }
    if (Date.now() - stallNoticedAt < STALL_REFRESH_MS) return
    stallNoticedAt = Date.now()
    writer.update(stallId, { content })
  }

  const writeTool = (
    toolCallId: string,
    title: string,
    detail: string | undefined,
    status: string,
  ): void => {
    const entry = tools.get(toolCallId)
    if (entry === undefined) {
      const id = writer.open({
        runId,
        agentName,
        kind: 'tool',
        content: title,
        ...(detail === undefined ? {} : { detail }),
        status,
      })
      tools.set(toolCallId, { id, title, ...(detail === undefined ? {} : { detail }), status })
      return
    }
    const merged = entry.title.length > title.length ? entry.title : title
    const mergedDetail = mergeDetail(entry.detail, detail)
    tools.set(toolCallId, {
      id: entry.id,
      title: merged,
      ...(mergedDetail === undefined ? {} : { detail: mergedDetail }),
      status,
    })
    writer.update(entry.id, {
      content: merged,
      ...(mergedDetail === undefined ? {} : { detail: mergedDetail }),
      status,
    })
  }

  const handle = (event: AcpExecutionEvent): void => {
    switch (event.kind) {
      case 'tool.call': {
        touch()
        seal()
        const entry = tools.get(event.toolCallId)
        writeTool(
          event.toolCallId,
          event.title ?? entry?.title ?? '工具调用',
          toolDetail(event.raw),
          mapStatus(event.status) ?? 'pending',
        )
        break
      }
      case 'tool.call.update': {
        touch()
        const entry = tools.get(event.toolCallId)
        if (entry === undefined) break
        writeTool(
          event.toolCallId,
          event.title ?? entry.title,
          toolDetail(event.raw),
          mapStatus(event.status) ?? entry.status,
        )
        break
      }
      case 'message.delta': {
        touch()
        if (event.role === 'thought') {
          if (thoughtId === undefined) {
            thoughtText = event.text
            thoughtId = writer.open({
              runId,
              agentName,
              kind: 'thought',
              content: thoughtText.slice(0, SEGMENT_CHARS),
            })
          } else {
            thoughtText += event.text
            schedule()
          }
        } else if (event.role === 'agent') {
          if (outputId === undefined) {
            outputText = event.text
            outputId = writer.open({
              runId,
              agentName,
              kind: 'text',
              content: outputText.slice(0, SEGMENT_CHARS),
            })
          } else {
            outputText += event.text
            schedule()
          }
        }
        break
      }
      case 'plan.updated': {
        touch()
        const text = event.entries
          .map((entry) => entry.content)
          .join(' / ')
          .slice(0, 240)
        if (text !== '') writer.open({ runId, agentName, kind: 'notice', content: `计划：${text}` })
        break
      }
      case 'prompt.finished':
      case 'process.exit': {
        stopWatch()
        seal()
        for (const entry of tools.values()) {
          writer.finalize(entry.id, { status: entry.status === 'running' ? 'ok' : entry.status })
        }
        break
      }
      default:
        break
    }
  }

  /* 定时器不拖住进程退出：daemon 退出时不等这 15s 一跳。 */
  watchTimer = setInterval(() => {
    if (closed) return
    const elapsed = Date.now() - lastProgressAt
    if (elapsed < STALL_AFTER_MS) return
    try {
      reportStall(elapsed)
    } catch {
      // 折叠是旁路
    }
  }, WATCH_TICK_MS)
  ;(watchTimer as { unref?: () => void }).unref?.()

  return {
    onEvent: (event) => {
      if (closed) return
      try {
        handle(event)
      } catch {
        // 折叠是旁路
      }
    },
    dispose: () => {
      closed = true
      clearTimer()
      stopWatch()
    },
  }
}

function mapStatus(status: string | undefined): string | undefined {
  if (status === undefined) return undefined
  switch (status) {
    case 'pending':
      return 'pending'
    case 'in_progress':
      return 'running'
    case 'completed':
      return 'ok'
    case 'failed':
      return 'error'
    default:
      return status
  }
}

function toolDetail(raw: unknown): string | undefined {
  const value = raw as
    | {
        kind?: string
        rawInput?: Record<string, unknown>
        content?: Array<{ content?: { text?: string } }>
      }
    | undefined
  const input = value?.rawInput ?? {}
  const command = typeof input.command === 'string' ? input.command : undefined
  const path =
    typeof input.path === 'string'
      ? input.path
      : typeof input.file_path === 'string'
        ? input.file_path
        : undefined
  const pattern =
    typeof input.pattern === 'string'
      ? input.pattern
      : typeof input.query === 'string'
        ? input.query
        : typeof input.glob === 'string'
          ? input.glob
          : undefined
  const output = (value?.content ?? [])
    .map((item) => item.content?.text ?? '')
    .filter((text) => text !== '')
    .join('\n')
  const payload = {
    ...(command === undefined ? {} : { command: command.slice(0, 2_000) }),
    ...(path === undefined ? {} : { path }),
    ...(pattern === undefined ? {} : { pattern }),
    ...(value?.kind === undefined ? {} : { kind: value.kind }),
    ...(output === '' ? {} : { output: output.slice(0, 8_000) }),
  }
  return Object.keys(payload).length === 0 ? undefined : JSON.stringify(payload)
}

function mergeDetail(previous: string | undefined, next: string | undefined): string | undefined {
  if (previous === undefined) return next
  if (next === undefined) return previous
  try {
    return JSON.stringify({
      ...(JSON.parse(previous) as Record<string, unknown>),
      ...(JSON.parse(next) as Record<string, unknown>),
    })
  } catch {
    return next
  }
}
