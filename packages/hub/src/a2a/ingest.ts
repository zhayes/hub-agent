/**
 * 入站：对端发来的 A2A Task → 本机一条 `run(executor='local', origin=inbound)`。
 *
 * 设计取舍（docs/REFACTOR-RUNS.md Step 6）：
 *   - 不再建 Goal/Task 状态机，入站任务就是**一条普通 run**（挂在一个自动创建的会话上）；
 *   - `input-required` 只在「本机没法自动继续、需要人」时上报（凭据/沙箱被拒），
 *     同时通知用户——这就是「人不在时 input-required → 本机 blocked + 通知」；
 *   - 取消 = 取消那条 run。
 */
import { type Message, Role, type Task, TaskState } from '@a2a-js/sdk'
import {
  AgentEvent,
  type AgentExecutor,
  type ExecutionEventBus,
  type RequestContext,
} from '@a2a-js/sdk/server'
import { type AgentRecord, listAgents } from '../agent/registry'
import type { PermissionMode } from '../policy/permission-mode'
import type { RunExecutor } from '../runs/executor'
import { HubError } from '../shared/errors'
import { newId } from '../shared/id'
import type { Db } from '../storage/db'
import { runStatusToWire } from './state'
import { setTaskRun } from './task-store'

export interface InboundArtifact {
  artifactId: string
  /** `patch` = 可应用的 diff；`analysis` = 只读结论。 */
  form: 'patch' | 'analysis'
  mediaType?: string
  name?: string
  content: string
}

export type InboundOutcome =
  | { state: 'completed'; summary?: string; artifacts?: readonly InboundArtifact[] }
  | { state: 'failed'; error: string }
  | { state: 'input_required'; question: string }

export interface InboundTaskRunner {
  run(input: {
    taskId: string
    contextId: string
    objective: string
    peerId: string
  }): Promise<InboundOutcome>
  cancel(taskId: string): Promise<{ contextId: string }>
}

export interface IngestDeps {
  db: Db
  /** 入站只用本地执行器（远端转派由 Pi 决定，不在入站路径里做二次转发）。 */
  executor: RunExecutor
  /** 接收方的仓库目录；没有就拒绝（fail-closed）。 */
  cwd: () => string | undefined
  /** 入站使用的 agent 名；缺省取第一个本地可用 agent。 */
  agentName?: () => string | undefined
  permissionMode?: PermissionMode
  /** 建会话承载入站 run（组合根用 chat 实现，避免 a2a → chat 依赖）。 */
  openThread: (input: { title: string; worktree: string }) => { id: string }
  maxConcurrency?: number
  /** 需要人工介入时通知（UI 通知/日志）。 */
  onNeedsHuman?: (info: { peerId: string; taskId: string; runId: string; reason: string }) => void
}

/** 本地无法自动继续、必须人来的错误码。 */
const NEEDS_HUMAN_CODES = new Set(['provider_auth', 'sandbox_denied'])

const DEFAULT_MAX_CONCURRENCY = 2

interface ActiveEntry {
  contextId: string
  runId?: string
}

export function createInboundRunner(deps: IngestDeps): InboundTaskRunner {
  const active = new Map<string, ActiveEntry>()
  const maxConcurrency = deps.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY

  const pickAgent = (): AgentRecord | undefined => {
    const wanted = deps.agentName?.()
    const local = listAgents(deps.db).filter((agent) => agent.status !== 'remote')
    if (wanted !== undefined && wanted !== '') {
      return local.find((agent) => agent.name === wanted)
    }
    return local[0]
  }

  return {
    async run({ taskId, contextId, objective, peerId }) {
      if (active.size >= maxConcurrency) {
        return { state: 'failed', error: 'A2A_BUSY: 接收方正在处理其他委托，请稍后再试' }
      }
      const cwd = deps.cwd()
      if (cwd === undefined || cwd === '') {
        return {
          state: 'failed',
          error:
            'WORKSPACE_NOT_CONFIGURED: 接收方还没有设置仓库目录（config.toml 的 a2a.inboundRepoRoot）',
        }
      }
      const agent = pickAgent()
      if (agent === undefined) {
        return { state: 'failed', error: 'NO_AGENT_AVAILABLE: 接收方没有可用的本地 agent' }
      }

      const entry: ActiveEntry = { contextId }
      active.set(taskId, entry)
      try {
        const thread = deps.openThread({ title: `A2A · ${peerId}`.slice(0, 120), worktree: cwd })
        const runId = newId()
        entry.runId = runId
        try {
          await deps.executor.start({
            threadId: thread.id,
            agent,
            prompt: objective,
            cwd,
            permissionMode: deps.permissionMode ?? 'workspace-write',
            runId,
            label: `A2A: ${objective.split('\n')[0]?.slice(0, 100) ?? taskId}`,
          })
        } catch (error) {
          return { state: 'failed', error: failureMessage(error) }
        }
        setTaskRun(deps.db, taskId, runId, peerId)

        const result = await deps.executor.wait(runId)
        if (result.status === 'succeeded') {
          return {
            state: 'completed',
            ...(result.resultText === undefined ? {} : { summary: result.resultText }),
          }
        }
        if (result.status === 'canceled' || result.status === 'interrupted') {
          return { state: 'failed', error: '接收方取消了任务' }
        }
        const error = result.error
        if (error !== undefined && NEEDS_HUMAN_CODES.has(error.code)) {
          deps.onNeedsHuman?.({
            peerId,
            taskId,
            runId,
            reason: error.hint ?? error.message,
          })
          return {
            state: 'input_required',
            question: `${error.hint ?? error.message}（本机 run ${runId}）`,
          }
        }
        return { state: 'failed', error: error?.message ?? `本机 run ${runId} 失败` }
      } finally {
        active.delete(taskId)
      }
    },

    async cancel(taskId) {
      const entry = active.get(taskId)
      if (entry?.runId !== undefined) await deps.executor.cancel(entry.runId, 'a2a cancel')
      return { contextId: entry?.contextId ?? '' }
    },
  }
}

/**
 * SDK `AgentExecutor` 适配：把 runner 的结果翻成 A2A 事件流。
 *
 * 协议要求：首帧必须是 task/status，终态后不再发事件；
 * `input-required` 是可续状态，不视为结束。
 */
export function createA2aAgentExecutor(runner: InboundTaskRunner): AgentExecutor {
  return {
    async execute(context: RequestContext, bus: ExecutionEventBus): Promise<void> {
      const now = (): string => new Date().toISOString()
      const taskId = context.taskId
      const contextId = context.contextId
      const peerId = context.context.user?.userName ?? 'unknown'

      const task: Task = context.task ?? {
        id: taskId,
        contextId,
        status: { state: TaskState.TASK_STATE_SUBMITTED, message: undefined, timestamp: now() },
        artifacts: [],
        history: [],
        metadata: {},
      }

      bus.publish(AgentEvent.task(task))
      bus.publish(
        AgentEvent.statusUpdate({
          taskId,
          contextId,
          status: { state: TaskState.TASK_STATE_WORKING, message: undefined, timestamp: now() },
          metadata: {},
        }),
      )

      let outcome: InboundOutcome
      try {
        outcome = await runner.run({
          taskId,
          contextId,
          objective: objectiveOf(context),
          peerId,
        })
      } catch (error) {
        outcome = { state: 'failed', error: failureMessage(error) }
      }

      const wire = runStatusToWire(
        outcome.state === 'completed'
          ? 'succeeded'
          : outcome.state === 'failed'
            ? 'failed'
            : 'running',
        { needsHuman: outcome.state === 'input_required' },
      )
      const state =
        wire === 'completed'
          ? TaskState.TASK_STATE_COMPLETED
          : wire === 'failed'
            ? TaskState.TASK_STATE_FAILED
            : TaskState.TASK_STATE_INPUT_REQUIRED

      const text =
        outcome.state === 'completed'
          ? outcome.summary
          : outcome.state === 'failed'
            ? outcome.error
            : outcome.question

      if (outcome.state === 'completed') {
        for (const artifact of outcome.artifacts ?? []) {
          bus.publish(
            AgentEvent.artifactUpdate({
              taskId,
              contextId,
              artifact: {
                artifactId: artifact.artifactId,
                name: artifact.name ?? `${artifact.artifactId}.txt`,
                description: artifact.form === 'patch' ? '可应用的 diff' : '只读结论',
                parts: [
                  {
                    content: { $case: 'text', value: artifact.content },
                    metadata: undefined,
                    filename: artifact.name ?? `${artifact.artifactId}.txt`,
                    mediaType: artifact.mediaType ?? 'text/plain',
                  },
                ],
                metadata: { form: artifact.form },
                extensions: [],
              },
              append: false,
              lastChunk: true,
              metadata: {},
            }),
          )
        }
      }

      bus.publish(
        AgentEvent.statusUpdate({
          taskId,
          contextId,
          status: {
            state,
            timestamp: now(),
            message: text === undefined ? undefined : agentMessage(text, contextId, taskId),
          },
          metadata: {},
        }),
      )
    },

    async cancelTask(taskId: string, bus: ExecutionEventBus): Promise<void> {
      const { contextId } = await runner.cancel(taskId)
      bus.publish(
        AgentEvent.statusUpdate({
          taskId,
          contextId,
          status: {
            state: TaskState.TASK_STATE_CANCELED,
            timestamp: new Date().toISOString(),
            message: agentMessage('已按请求取消', contextId, taskId),
          },
          metadata: {},
        }),
      )
    },
  }
}

/** 从入站消息里取目标文本；多段按行拼接，忽略非文本段。 */
function objectiveOf(context: RequestContext): string {
  const parts = context.userMessage.parts ?? []
  const texts = parts
    .map((part) => (part.content?.$case === 'text' ? part.content.value : undefined))
    .filter((text): text is string => text !== undefined && text !== '')
  return texts.length > 0 ? texts.join('\n') : '(空请求)'
}

function agentMessage(text: string, contextId: string, taskId: string): Message {
  return {
    messageId: newId(),
    role: Role.ROLE_AGENT,
    parts: [
      {
        content: { $case: 'text', value: text },
        metadata: undefined,
        filename: '',
        mediaType: 'text/plain',
      },
    ],
    contextId,
    taskId,
    extensions: [],
    referenceTaskIds: [],
    metadata: {},
  }
}

function failureMessage(error: unknown): string {
  if (error instanceof HubError) return error.message
  return error instanceof Error ? error.message : String(error)
}
