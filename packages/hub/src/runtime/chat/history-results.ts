import { measureResult } from '../../brain/result-text'
import type { BrainHistory, HistoryResultRow } from '../../brain/types'
import type { ChatThreadId } from '../../domain/ids'
import type { DomainState } from '../../domain/machine'
import type { Db } from '../../storage/db'
import { listChatThreadTaskIds } from '../../storage/queries/chat'

/** 目录最多几条（ADR 0037）。 */
export const HISTORY_RESULT_LIMIT = 8
/** 每条只给多少字，够模型认出是哪份即可。 */
export const HISTORY_PREVIEW_CHARS = 300
/** 整块目录的字符预算；超出就整条省略，不截半句。 */
export const HISTORY_MANIFEST_CHARS = 3_000

/**
 * 本会话此前跑过的 task id：最近在前，并上会话当前挂着的 task。
 *
 * 只拿 id 不解内容——内容在 `buildHistoryResults` 里按需生成。
 */
export function threadHistoryTaskIds(
  db: Db,
  threadId: ChatThreadId,
  options: { currentTaskId?: string; limit?: number } = {},
): string[] {
  const limit = options.limit ?? HISTORY_RESULT_LIMIT
  const ids = listChatThreadTaskIds(db, threadId, limit)
  const current = options.currentTaskId
  if (current === undefined || current === '' || ids.includes(current)) return ids
  return [current, ...ids].slice(0, limit)
}

export interface HistoryResults {
  /** 进 prompt 的目录。 */
  manifest: BrainHistory
  /** 只给元工具的全文（subtaskId → 完整回答）。 */
  results: Map<string, string>
}

/**
 * 从会话历史里挑出“值得给 Brain 当目录”的已完成执行。
 *
 * 规则（ADR 0037）：
 *   - 只要 `succeeded` 且 `result` 非空的执行；
 *   - 排除当前 goal 的任务（它已经在快照的 tasks 里，不需要二次搬运）；
 *   - 最近在前；最多 8 条，目录总字符 ≤3k，超出的整条省略；
 *   - 全文只给**进了目录的那些**，保证工具读到的和模型看到的一致。
 */
export function buildHistoryResults(
  state: DomainState,
  options: {
    taskIds: readonly string[]
    excludeGoalId?: string
    agentNames: ReadonlyMap<string, string>
  },
): HistoryResults {
  const wanted = new Set(options.taskIds)
  if (wanted.size === 0) return { manifest: { results: [] }, results: new Map() }

  const executions = Object.values(state.executions)
    .filter((execution) => wanted.has(String(execution.taskId)))
    .filter((execution) => {
      if (options.excludeGoalId === undefined) return true
      return state.tasks[execution.taskId]?.goalId !== options.excludeGoalId
    })
    .filter((execution) => execution.status === 'succeeded')
    .filter((execution) => (execution.evidence?.result ?? '').trim() !== '')
    .sort((a, b) => {
      const left = a.startedAt ?? a.createdAt
      const right = b.startedAt ?? b.createdAt
      return right.localeCompare(left) || b.id.localeCompare(a.id)
    })

  const manifest: HistoryResultRow[] = []
  const results = new Map<string, string>()
  let budget = HISTORY_MANIFEST_CHARS

  for (const execution of executions) {
    if (manifest.length >= HISTORY_RESULT_LIMIT) break
    const raw = execution.evidence?.result ?? ''
    const measured = measureResult(raw)
    const subtask = state.subtasks[execution.subtaskId]
    const agentName = options.agentNames.get(String(execution.agentId)) ?? 'agent'
    const preview = measured.text.slice(0, HISTORY_PREVIEW_CHARS)
    const title = subtask?.title ?? agentName
    /* 目录项本身的成本：标题 + agent + 预览 + 固定开销。超预算就整条不收。 */
    const cost = title.length + agentName.length + preview.length + 24
    if (cost > budget) break
    budget -= cost
    manifest.push({
      subtaskId: String(execution.subtaskId),
      taskId: String(execution.taskId),
      title,
      agentName,
      chars: measured.chars,
      preview,
    })
    results.set(String(execution.subtaskId), measured.text)
  }

  return { manifest: { results: manifest }, results }
}
