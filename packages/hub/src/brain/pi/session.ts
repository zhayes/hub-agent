import { join } from 'node:path'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import type { TSchema } from 'typebox'
import { HubError } from '../../shared/errors'

export interface PiSession {
  prompt(text: string): Promise<void>
  /** 中止当前回合（用户点「停止」）。未在跑时应为无害。 */
  abort(): Promise<void>
  getLastAssistantText(): string | undefined
  /** 订阅 assistant 的 text/thinking 增量；返回取消函数。 */
  subscribe?(listener: (delta: { kind: 'text' | 'thinking'; text: string }) => void): () => void
  dispose(): void
}

export interface CreatePiSessionInput {
  cwd: string
  systemPrompt: string
  agentDir?: string
  tools?: ToolDefinition<TSchema, unknown>[]
  /** 本回合使用的模型；缺省交给 Pi 的全局默认。 */
  model?: { providerId: string; modelId: string }
  /** 本回合使用的思考档；缺省交给 Pi 的全局默认。 */
  thinkingLevel?: string
}

export interface PiSessionFactory {
  create(input: CreatePiSessionInput): Promise<PiSession>
}

/* ---------- Pi SDK 的最小结构类型（动态 import，避免启动即加载 SDK） ---------- */

interface CredentialLike {
  type: 'api_key' | 'oauth'
  [key: string]: unknown
}

interface CredentialStoreLike {
  read(providerId: string): Promise<CredentialLike | undefined>
  list(): Promise<readonly { providerId: string; type: CredentialLike['type'] }[]>
  modify(
    providerId: string,
    fn: (current: CredentialLike | undefined) => Promise<CredentialLike | undefined>,
  ): Promise<CredentialLike | undefined>
  delete(providerId: string): Promise<void>
}

interface ModelsStoreLike {
  read(providerId: string): Promise<unknown | undefined>
  write(providerId: string, entry: unknown): Promise<void>
  delete(providerId: string): Promise<void>
}

interface LookupRuntime {
  getModel(providerId: string, modelId: string): unknown
}

interface LookupSdk {
  ModelRuntime: {
    create(options: {
      modelsPath: string
      authPath: string
      allowModelNetwork: boolean
      credentials?: CredentialStoreLike
      modelsStore?: ModelsStoreLike
    }): Promise<LookupRuntime>
  }
}

function inMemoryCredentials(): CredentialStoreLike {
  const entries = new Map<string, CredentialLike>()
  return {
    async read(providerId) {
      return entries.get(providerId)
    },
    async list() {
      return [...entries].map(([providerId, credential]) => ({
        providerId,
        type: credential.type,
      }))
    },
    async modify(providerId, fn) {
      const next = await fn(entries.get(providerId))
      if (next !== undefined) entries.set(providerId, next)
      return next
    },
    async delete(providerId) {
      entries.delete(providerId)
    },
  }
}

function inMemoryModelsStore(): ModelsStoreLike {
  const entries = new Map<string, unknown>()
  return {
    async read(providerId) {
      return entries.get(providerId)
    },
    async write(providerId, entry) {
      entries.set(providerId, entry)
    },
    async delete(providerId) {
      entries.delete(providerId)
    },
  }
}

/** 只读模型目录用的运行时（内存凭据/缓存，不写 auth.json / models-store.json）。 */
const lookupRuntimes = new Map<string, Promise<LookupRuntime>>()

function lookupRuntime(agentDir: string): Promise<LookupRuntime> {
  const cached = lookupRuntimes.get(agentDir)
  if (cached !== undefined) return cached
  const created = import('@earendil-works/pi-coding-agent').then((sdk) =>
    (sdk as unknown as LookupSdk).ModelRuntime.create({
      modelsPath: join(agentDir, 'models.json'),
      authPath: join(agentDir, 'auth.json'),
      allowModelNetwork: false,
      credentials: inMemoryCredentials(),
      modelsStore: inMemoryModelsStore(),
    }),
  )
  created.catch(() => {
    if (lookupRuntimes.get(agentDir) === created) lookupRuntimes.delete(agentDir)
  })
  lookupRuntimes.set(agentDir, created)
  return created
}

async function resolveModel(
  agentDir: string,
  ref: { providerId: string; modelId: string },
): Promise<unknown> {
  const runtime = await lookupRuntime(agentDir)
  const model = runtime.getModel(ref.providerId, ref.modelId)
  if (model === undefined) {
    throw new HubError('CONFIG_INVALID', `模型不存在：${ref.providerId}/${ref.modelId}`, ref)
  }
  return model
}

/**
 * 生产实现：用 Pi 官方 TypeScript SDK 创建无工具的 in-memory session。
 * 动态 import 让单测/CLI 未配置 Pi 时不必加载整套 SDK。
 */
export function createPiSessionFactory(options: { agentDir?: string } = {}): PiSessionFactory {
  return {
    async create(input) {
      let sdk: typeof import('@earendil-works/pi-coding-agent')
      try {
        sdk = await import('@earendil-works/pi-coding-agent')
      } catch (error) {
        throw new HubError('BRAIN_UNAVAILABLE', '无法加载 Pi SDK', {
          reason: error instanceof Error ? error.message : String(error),
        })
      }

      const agentDir = input.agentDir ?? options.agentDir ?? sdk.getAgentDir()
      const loader = new sdk.DefaultResourceLoader({
        cwd: input.cwd,
        agentDir,
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
        systemPrompt: input.systemPrompt,
        appendSystemPrompt: [],
        appendSystemPromptOverride: () => [],
      })
      try {
        await loader.reload()
        const customTools = input.tools ?? []
        const model =
          input.model === undefined ? undefined : await resolveModel(agentDir, input.model)
        const sessionOptions: NonNullable<Parameters<typeof sdk.createAgentSession>[0]> = {
          cwd: input.cwd,
          agentDir,
          sessionManager: sdk.SessionManager.inMemory(),
          resourceLoader: loader,
          customTools,
          tools: customTools.map((tool) => tool.name),
        }
        if (model !== undefined) {
          sessionOptions.model = model as NonNullable<typeof sessionOptions.model>
        }
        if (input.thinkingLevel !== undefined) {
          sessionOptions.thinkingLevel = input.thinkingLevel as NonNullable<
            typeof sessionOptions.thinkingLevel
          >
        }
        const { session } = await sdk.createAgentSession(sessionOptions)
        return {
          prompt: (text) => session.prompt(text),
          abort: () => session.abort(),
          getLastAssistantText: () => session.getLastAssistantText(),
          subscribe: (listener) =>
            session.subscribe((event) => {
              if (event.type !== 'message_update') return
              const delta = event.assistantMessageEvent
              if (delta.type === 'text_delta') listener({ kind: 'text', text: delta.delta })
              else if (delta.type === 'thinking_delta') {
                listener({ kind: 'thinking', text: delta.delta })
              }
            }),
          dispose: () => session.dispose(),
        }
      } catch (error) {
        throw new HubError('BRAIN_UNAVAILABLE', 'Pi session 启动失败', {
          reason: error instanceof Error ? error.message : String(error),
        })
      }
    },
  }
}
