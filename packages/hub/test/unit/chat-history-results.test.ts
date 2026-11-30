import { describe, expect, it } from 'vitest'
import type { DomainEvent } from '../../src/domain/events'
import {
  asAgentId,
  asExecutionId,
  asGoalId,
  asSubtaskId,
  asTaskId,
  asTimestamp,
} from '../../src/domain/ids'
import { applyEvent, type DomainState, emptyState } from '../../src/domain/machine'
import {
  buildHistoryResults,
  HISTORY_MANIFEST_CHARS,
  HISTORY_PREVIEW_CHARS,
  HISTORY_RESULT_LIMIT,
  threadHistoryTaskIds,
} from '../../src/runtime/chat/history-results'
import { openDatabase } from '../../src/storage/db'
import { migrate } from '../../src/storage/migrate'
import { appendChatMessage, createChatThread } from '../../src/storage/queries/chat'

const AGENTS = new Map([['a1', 'dsh']])

function at(day: number, hour = 0): ReturnType<typeof asTimestamp> {
  return asTimestamp(
    `2026-01-${String(day).padStart(2, '0')}T${String(hour).padStart(2, '0')}:00:00.000Z`,
  )
}

/** 一条「跑成功、带最终回答」的子任务，从 goal 一直建到 execution succeeded。 */
function completedRun(options: {
  goalId: string
  taskId: string
  subtaskId: string
  executionId: string
  title: string
  result: string
  when: ReturnType<typeof asTimestamp>
}): DomainEvent[] {
  const goalId = asGoalId(options.goalId)
  const taskId = asTaskId(options.taskId)
  const subtaskId = asSubtaskId(options.subtaskId)
  const executionId = asExecutionId(options.executionId)
  return [
    {
      type: 'goal.created',
      goal: {
        id: goalId,
        userId: 'local',
        title: options.title,
        intent: options.title,
        status: 'active',
        createdAt: options.when,
        updatedAt: options.when,
      },
    },
    {
      type: 'task.created',
      task: {
        id: taskId,
        goalId,
        title: options.title,
        description: options.title,
        status: 'ready',
        priority: 0,
        acceptanceCriteria: [],
        createdAt: options.when,
        updatedAt: options.when,
      },
    },
    {
      type: 'subtask.created',
      subtask: {
        id: subtaskId,
        taskId,
        title: options.title,
        description: options.title,
        status: 'ready',
        required: true,
        dependencies: [],
        requiredCapabilities: [],
        assignedAgentId: asAgentId('a1'),
        priority: 0,
        maxAttempts: 1,
        createdAt: options.when,
        updatedAt: options.when,
      },
    },
    {
      type: 'execution.created',
      execution: {
        id: executionId,
        taskId,
        subtaskId,
        agentId: asAgentId('a1'),
        sessionId: `sess-${options.executionId}` as never,
        status: 'created',
        attempt: 1,
        createdAt: options.when,
      },
    },
    { type: 'execution.status', executionId, to: 'starting', at: options.when },
    { type: 'execution.status', executionId, to: 'running', at: options.when },
    {
      type: 'execution.evidence',
      executionId,
      /* `hasEvidence` 要求有可核验字段（commit/diffstat/transcript/changedFiles），
         单独的 result 不算证据——夹具按真实执行补一个 transcriptRef。 */
      evidence: {
        result: options.result,
        transcriptRef: `transcript-${options.executionId}.jsonl`,
      },
    },
    { type: 'execution.status', executionId, to: 'succeeded', at: options.when },
  ]
}

function fold(events: readonly DomainEvent[]): DomainState {
  return events.reduce<DomainState>((state, event) => {
    const outcome = applyEvent(state, event)
    if (!outcome.ok) throw new Error(`${outcome.error.code}: ${outcome.error.message}`)
    return outcome.state
  }, emptyState)
}

describe('buildHistoryResults', () => {
  it('只收会话历史里的成功执行，排除当前 goal，并按时间倒序', () => {
    const state = fold([
      ...completedRun({
        goalId: 'g-old',
        taskId: 't-old',
        subtaskId: 's-old',
        executionId: 'e-old',
        title: '旧的评审',
        result: 'old answer',
        when: at(1),
      }),
      ...completedRun({
        goalId: 'g-new',
        taskId: 't-new',
        subtaskId: 's-new',
        executionId: 'e-new',
        title: '新的评审',
        result: 'new answer',
        when: at(3),
      }),
      ...completedRun({
        goalId: 'g-current',
        taskId: 't-current',
        subtaskId: 's-current',
        executionId: 'e-current',
        title: '本轮任务',
        result: 'current answer',
        when: at(4),
      }),
    ])

    const history = buildHistoryResults(state, {
      taskIds: ['t-old', 't-new', 't-current'],
      excludeGoalId: 'g-current',
      agentNames: AGENTS,
    })

    expect(history.manifest.results.map((row) => row.subtaskId)).toEqual(['s-new', 's-old'])
    expect(history.manifest.results[0]).toMatchObject({
      title: '新的评审',
      agentName: 'dsh',
      chars: 'new answer'.length,
      preview: 'new answer',
    })
    /* 全文只给进了目录的那些，工具读不到未列出的条目。 */
    expect([...history.results.keys()]).toEqual(['s-new', 's-old'])
    expect(history.results.has('s-current')).toBe(false)
  })

  it('预览截到 300 字，chars 用截断标记里的真实字数', () => {
    const long = `${'y'.repeat(16_000)}\n…（已截断，原文共 ${48_000} 字）`
    const state = fold(
      completedRun({
        goalId: 'g0',
        taskId: 't0',
        subtaskId: 's0',
        executionId: 'e0',
        title: '长文',
        result: long,
        when: at(2),
      }),
    )

    const history = buildHistoryResults(state, { taskIds: ['t0'], agentNames: AGENTS })
    const row = history.manifest.results[0]
    expect(row?.preview).toHaveLength(HISTORY_PREVIEW_CHARS)
    expect(row?.chars).toBe(48_000)
  })

  it('目录有预算：超出就整条省略，不截半句', () => {
    /* 标题可以很长（真实子任务标题就是一句话），8 条 × 300 预览 + 长标题会超过 3k。 */
    const longTitle =
      '一份很长的子任务标题，用来把目录预算打满：compare the architecture reviews of dsh and workbuddy, list differences'
    const events: DomainEvent[] = []
    for (let index = 0; index < HISTORY_RESULT_LIMIT + 3; index += 1) {
      events.push(
        ...completedRun({
          goalId: `g${index}`,
          taskId: `t${index}`,
          subtaskId: `s${index}`,
          executionId: `e${index}`,
          title: `${longTitle}${index}`,
          /* 每条都顶满预览，几条就把 3k 预算吃光。 */
          result: `${'z'.repeat(HISTORY_PREVIEW_CHARS)}-${index}`,
          when: at(2, index),
        }),
      )
    }
    const state = fold(events)
    const history = buildHistoryResults(state, {
      taskIds: Array.from({ length: HISTORY_RESULT_LIMIT + 3 }, (_, index) => `t${index}`),
      agentNames: AGENTS,
    })

    expect(history.manifest.results.length).toBeLessThan(HISTORY_RESULT_LIMIT)
    expect(history.manifest.results.length).toBe(history.results.size)
    const chars = history.manifest.results.reduce(
      (total, row) => total + row.title.length + row.agentName.length + row.preview.length + 24,
      0,
    )
    expect(chars).toBeLessThanOrEqual(HISTORY_MANIFEST_CHARS)
  })

  it('没有历史任务时返回空目录', () => {
    const history = buildHistoryResults(emptyState, { taskIds: [], agentNames: AGENTS })
    expect(history.manifest.results).toEqual([])
    expect(history.results.size).toBe(0)
  })
})

describe('threadHistoryTaskIds', () => {
  it('去重、限长，并把会话当前 task 并到最前', () => {
    const db = openDatabase(':memory:')
    migrate(db)
    const thread = createChatThread(db, { title: 't', worktree: '/repo' })
    for (const taskId of ['t1', 't2', 't1']) {
      appendChatMessage(db, {
        threadId: thread.id,
        role: 'assistant',
        kind: 'task',
        content: `Task created: ${taskId}`,
        taskId,
      })
    }
    /* 没有 taskId 的消息不该凭空造出一个 id。 */
    appendChatMessage(db, { threadId: thread.id, role: 'user', kind: 'text', content: 'hi' })

    const ids = threadHistoryTaskIds(db, thread.id)
    expect(new Set(ids)).toEqual(new Set(['t1', 't2']))
    expect(ids).toHaveLength(2)

    const withCurrent = threadHistoryTaskIds(db, thread.id, { currentTaskId: 't9' })
    expect(withCurrent[0]).toBe('t9')
    expect(withCurrent).toHaveLength(3)

    const capped = threadHistoryTaskIds(db, thread.id, { limit: 1 })
    expect(capped).toHaveLength(1)
  })
})
