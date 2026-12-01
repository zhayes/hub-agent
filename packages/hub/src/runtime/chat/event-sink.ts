import type { AcpExecutionEvent } from '../../adapters/acp/event'
import type { ChatProgressStage } from '../../domain/chat'
import { asChatMessageId, type ChatThreadId } from '../../domain/ids'
import type { Db } from '../../storage/db'
import { appendChatMessage, updateChatMessage } from '../../storage/queries/chat'

/**
 * ACP 事件 → 可读过程行。
 *
 * ## 为什么按工具调用分段
 *
 * 旧实现每个 sink 只有**一对** `thoughtId` / `outputId`，所有思考增量都往同一条消息里追加。
 * 那条消息的 `created_at` 停在**第一次**思考，内容却包含全程——于是它在时间轴上永远排在
 * 本次 run 的所有工具行之前，读起来是「思考全在上、工具全在下」。
 *
 * 现在在工具调用处「封段」：思考/输出各按段落库，顺序回到
 * 思考 → 工具 → 思考 → 工具（与各家 Agent 自己的 TUI 一致）。
 *
 * ## 为什么不是逐条落库
 *
 * 实测一次 review 回合 2 分 21 秒产生 6857 条 `session/update`（瘦身后 7.88 MB）。
 * 逐条进 SQLite 不可行：这里只留「用户要读的那一层」，完整过程在
 * `~/.hubagent/transcripts/<executionId>.jsonl`（`evidence.transcriptRef`）。
 */

/** 单段思考/输出的字符上限：对话面是摘要，全文在 transcript。 */
const SEGMENT_CHARS = 2_000

/** 合并窗口：高频 delta 直接落库会写爆 SQLite。 */
const FLUSH_MS = 80

interface ToolEntry {
  messageId: string
  title: string
  detail?: string
}

export interface ChatEventSink {
  onEvent: (event: AcpExecutionEvent) => void
  flush: () => void
  /** 单子任务时用它当「回答」：最后一段非空的 Agent 输出。 */
  finalizeOutput: () => { id: string; text: string } | undefined
}

export function createChatEventSink(input: {
  db: Db
  threadId: ChatThreadId
  agentName: string
}): ChatEventSink {
  const { db, threadId, agentName } = input
  const tools = new Map<string, ToolEntry>()
  let thoughtId: string | undefined
  let thoughtText = ''
  let outputId: string | undefined
  let outputText = ''
  /** 最后一段有内容的输出：工具调用之后再收尾时，回答仍指向它。 */
  let lastOutput: { id: string; text: string } | undefined
  let outputFinalized = false
  let timer: ReturnType<typeof setTimeout> | undefined

  const append = (stage: ChatProgressStage, text: string, detail?: string): string =>
    appendChatMessage(db, {
      threadId,
      role: 'assistant',
      kind: 'progress',
      content: text,
      agentName,
      stage,
      ...(detail === undefined ? {} : { detail }),
    }).id

  const flush = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    try {
      if (thoughtId !== undefined) {
        updateChatMessage(db, asChatMessageId(thoughtId), {
          content: thoughtText.slice(0, SEGMENT_CHARS),
        })
      }
      if (outputId !== undefined && !outputFinalized) {
        updateChatMessage(db, asChatMessageId(outputId), {
          content: outputText.slice(0, SEGMENT_CHARS),
        })
      }
    } catch {
      // 过程展示失败不能影响任务执行。
    }
  }

  const schedule = (): void => {
    if (timer !== undefined) return
    timer = setTimeout(flush, FLUSH_MS)
  }

  /**
   * 封段：把当前思考/输出落定，后续增量另起一条。
   *
   * 只在工具调用前调用——工具是「思考的一次落地」，段落边界就该在这里。
   */
  const sealSegment = (): void => {
    flush()
    if (outputText !== '') lastOutput = { id: outputId ?? '', text: outputText.trim() }
    thoughtId = undefined
    thoughtText = ''
    outputId = undefined
    outputText = ''
  }

  /**
   * 写一条工具行：**按 toolCallId 去重**。
   *
   * 实测（真实 transcript）：有的 Agent 会先把同一个 toolCallId 以
   * `title: 'Bash'`（in_progress）发一次，再发一次带 `Bash `wc -l …`` 的（pending）。
   * 旧实现每次都 append，于是同一个操作在界面上成了两行：一行没有命令的孤儿 + 一行有命令的。
   * 现在首次新建，后面一律就地更新。
   */
  const writeTool = (toolCallId: string, title: string, detail: string | undefined): void => {
    const entry = tools.get(toolCallId)
    if (entry === undefined) {
      const id = append('tool', title, detail)
      tools.set(toolCallId, {
        messageId: id,
        title,
        ...(detail === undefined ? {} : { detail }),
      })
      return
    }
    /* 裸工具名后到时会盖掉带命令的标题，所以取更长的那个。 */
    const merged = entry.title.length > title.length ? entry.title : title
    tools.set(toolCallId, {
      messageId: entry.messageId,
      title: merged,
      ...(detail === undefined ? {} : { detail }),
    })
    updateChatMessage(db, asChatMessageId(entry.messageId), {
      content: merged,
      ...(detail === undefined ? {} : { detail }),
    })
  }

  const handle = (event: AcpExecutionEvent): void => {
    switch (event.kind) {
      case 'tool.call': {
        sealSegment()
        const entry = tools.get(event.toolCallId)
        const title = event.title ?? entry?.title ?? toolLabel(event.raw)
        writeTool(
          event.toolCallId,
          title,
          withStatus(mergeToolDetail(entry?.detail, toolDetail(event.raw)), event.status),
        )
        break
      }
      case 'tool.call.update': {
        const entry = tools.get(event.toolCallId)
        if (entry === undefined) break
        const title = event.title ?? entry.title
        writeTool(
          event.toolCallId,
          title,
          withStatus(mergeToolDetail(entry.detail, toolDetail(event.raw)), event.status),
        )
        break
      }
      case 'message.delta': {
        if (event.role === 'thought') {
          if (thoughtId === undefined) {
            thoughtText = event.text
            thoughtId = append('thought', thoughtText.slice(0, SEGMENT_CHARS))
          } else {
            thoughtText += event.text
            schedule()
          }
        } else if (event.role === 'agent') {
          if (outputId === undefined) {
            outputText = event.text
            outputId = append('output', outputText.slice(0, SEGMENT_CHARS))
          } else {
            outputText += event.text
            schedule()
          }
        }
        break
      }
      case 'process.exit': {
        append(
          'failed',
          `ACP 进程退出（${event.reason}${event.code === null ? '' : ` · code ${event.code}`}）`,
        )
        break
      }
      case 'plan.updated': {
        const text = event.entries
          .map((entry) => entry.content)
          .join(' / ')
          .slice(0, 240)
        if (text !== '') append('planned', `计划：${text}`)
        break
      }
      default:
        break
    }
  }

  const onEvent = (event: AcpExecutionEvent): void => {
    try {
      handle(event)
    } catch {
      // 同上：事件折叠是旁路，不能拖垮 ACP。
    }
  }

  const finalizeOutput = (): { id: string; text: string } | undefined => {
    /* 先把当前段的增量落盘，否则读到的是上一个时间片的内容。 */
    flush()
    if (outputText !== '') lastOutput = { id: outputId ?? '', text: outputText.trim() }
    outputFinalized = true
    if (lastOutput === undefined || lastOutput.id === '' || lastOutput.text === '') return undefined
    return lastOutput
  }

  return { onEvent, flush, finalizeOutput }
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

/** 把 ACP 状态并进 detail：折叠行不再用 `content` 携带它。 */
function withStatus(detail: string | undefined, status: string | undefined): string | undefined {
  if (status === undefined || status === '') return detail
  if (detail === undefined) return JSON.stringify({ status })
  try {
    return JSON.stringify({ ...(JSON.parse(detail) as Record<string, unknown>), status })
  } catch {
    return detail
  }
}

function mergeToolDetail(
  previous: string | undefined,
  next: string | undefined,
): string | undefined {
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

function toolLabel(raw: unknown): string {
  const value = raw as { kind?: string; rawInput?: Record<string, unknown> } | undefined
  const input = value?.rawInput
  if (input !== undefined) {
    const command = input.command ?? input.cmd
    if (typeof command === 'string' && command.trim() !== '') {
      return `执行 ${command.split('\n')[0]?.slice(0, 80) ?? ''}`
    }
    const path = input.path ?? input.file_path ?? input.filePath
    if (typeof path === 'string' && path !== '') {
      const verb = value?.kind === 'edit' ? '编辑' : value?.kind === 'read' ? '读取' : '访问'
      return `${verb} ${path}`
    }
  }
  switch (value?.kind) {
    case 'execute':
      return '执行命令'
    case 'read':
      return '读取文件'
    case 'edit':
      return '编辑文件'
    case 'search':
      return '搜索'
    case 'fetch':
      return '抓取'
    default:
      return '工具调用'
  }
}
