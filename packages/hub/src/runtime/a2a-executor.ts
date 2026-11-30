import { type Message, Role, type Task, TaskState } from '@a2a-js/sdk'
import {
  AgentEvent,
  type AgentExecutor,
  type ExecutionEventBus,
  type RequestContext,
} from '@a2a-js/sdk/server'
import { newId } from '../shared/id'
import { type InboundWorkspaceRequest, REPO_WORKSPACE_REQUEST } from './a2a-workspace-admission'

export type InboundOutcome =
  | { state: 'completed'; summary?: string; artifacts?: readonly InboundArtifact[] }
  | { state: 'failed'; error: string }
  | { state: 'input_required'; question: string }

/**
 * 入站任务产出的交付物（PRD §7.7）。
 *
 * 只支持内联文本（patch 内容）；文件型/外链型等真正需要传输的形态另开一步。
 */
export interface InboundArtifact {
  artifactId: string
  /** `patch` = 可应用的 diff；`analysis` = 只读结论。 */
  form: 'patch' | 'analysis'
  mediaType?: string
  name?: string
  content: string
  /** 随 artifact 传递的证据元数据（如快照销毁时间）；不含密钥。 */
  metadata?: Readonly<Record<string, unknown>>
}

export interface InboundTaskRunner {
  /**
   * 执行一次入站任务。实现方（组合根注入）负责建本地 Goal/Task 并等待结果，
   * 这里只关心“对外该报什么状态”。失败不得抛出，按 `failed` 返回。
   */
  run(input: {
    taskId: string
    contextId: string
    objective: string
    peerId: string
    /** 请求方声明的工作区形态；缺省按旧行为（接收方自己的仓库）。 */
    workspace?: InboundWorkspaceRequest
    /** 请求方随消息发来的工作区快照（raw part）；缺省表示没带。 */
    workspaceBundle?: Buffer
  }): Promise<InboundOutcome>
  /** 取消；SDK 的 cancel 只给 taskId，所以要连 contextId 一起取回。 */
  cancel(taskId: string): Promise<{ contextId: string }>
}

/**
 * A2A 入站执行器：把 SDK 的 `AgentExecutor` 接到本地 Runtime。
 *
 * 协议要求（必须遵守，否则 SDK 会拒绝这条流）：
 * - 首帧必须是 `task` 或 `message`，不能直接发 `statusUpdate`；
 * - 终态之后不再发事件；
 * - `input_required` / `auth_required` 是可续状态，不视为结束。
 */
export function createA2aExecutor(runner: InboundTaskRunner): AgentExecutor {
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

      /* 首帧：任务快照。缺了这帧 SDK 会拒绍整条流。 */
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
          workspace: workspaceRequestOf(context),
          ...workspaceBundleOf(context),
        })
      } catch (error) {
        outcome = { state: 'failed', error: error instanceof Error ? error.message : String(error) }
      }

      const state =
        outcome.state === 'completed'
          ? TaskState.TASK_STATE_COMPLETED
          : outcome.state === 'failed'
            ? TaskState.TASK_STATE_FAILED
            : TaskState.TASK_STATE_INPUT_REQUIRED

      const text =
        outcome.state === 'completed'
          ? outcome.summary
          : outcome.state === 'failed'
            ? outcome.error
            : outcome.question

      /* 交付物必须在终态之前发布：TaskStore 按 artifactId 合并，终态后再发就晚了。 */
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
                /* 契约声明：让接收方知道该怎么验收，而不靠猜内容。 */
                metadata: { form: artifact.form, ...(artifact.metadata ?? {}) },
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

/**
 * 取消息里的工作区快照：只认 `content.$case='raw'` 且 part.metadata.kind='workspace' 的段。
 * 多段时按顺序拼接；没有则返回空对象（旧请求）。
 */
function workspaceBundleOf(context: RequestContext): { workspaceBundle?: Buffer } {
  const chunks: Buffer[] = []
  for (const part of context.userMessage.parts ?? []) {
    const content = part.content
    if (content?.$case !== 'raw') continue
    const kind = (part.metadata as Record<string, unknown> | undefined)?.['kind']
    if (kind !== 'workspace') continue
    const value = content.value
    chunks.push(Buffer.isBuffer(value) ? value : Buffer.from(value))
  }
  if (chunks.length === 0) return {}
  return { workspaceBundle: Buffer.concat(chunks) }
}

/**
 * 从消息 metadata 读请求方声明的工作区形态。
 *
 * 没声明 → 旧行为（`repo`）；声明了但字段不可信时**偏向快照**：
 * 未知模式当成 `snapshot` 会在仓库模式下被准入闸门拒绝，而不会误跑在对端的仓库里。
 */
function workspaceRequestOf(context: RequestContext): InboundWorkspaceRequest {
  const raw = context.userMessage.metadata?.['workspace']
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return REPO_WORKSPACE_REQUEST
  }
  const value = raw as Record<string, unknown>
  const platform = stringField(value, 'platform')
  const ref = stringField(value, 'ref')
  const sha256 = stringField(value, 'sha256')
  const bytes = numberField(value, 'bytes')
  const files = integerField(value, 'files')
  return {
    mode: value['mode'] === 'repo' ? 'repo' : 'snapshot',
    secrets: value['secrets'] === 'included' ? 'included' : 'none',
    ...(platform === undefined ? {} : { platform }),
    ...(ref === undefined ? {} : { ref }),
    ...(sha256 === undefined ? {} : { sha256 }),
    ...(bytes === undefined ? {} : { bytes }),
    ...(files === undefined ? {} : { files }),
  }
}

function stringField(value: Record<string, unknown>, key: string): string | undefined {
  const raw = value[key]
  return typeof raw === 'string' && raw !== '' ? raw : undefined
}

function numberField(value: Record<string, unknown>, key: string): number | undefined {
  const raw = value[key]
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? raw : undefined
}

function integerField(value: Record<string, unknown>, key: string): number | undefined {
  const raw = value[key]
  return typeof raw === 'number' && Number.isInteger(raw) && raw >= 0 ? raw : undefined
}

/** 从入站消息里取目标文本；多段时按行拼接，忽略非文本段（文件在 A3 再处理）。 */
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
