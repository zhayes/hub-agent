import { existsSync, readFileSync, statSync } from 'node:fs'
import { extname, join, normalize, resolve } from 'node:path'
import type { Context } from 'hono'
import { Hono } from 'hono'
import { adoptAgent, loginAgent, verifyAgent } from '../../agent/adopt'
import { scanAgents } from '../../agent/discovery/scan'
import {
  pickDirectory as nativePickDirectory,
  type PickDirectoryOutcome,
} from '../../agent/host/native-picker'
import {
  findAgentById,
  findAgentByName,
  getAgentModelOptions,
  listAgents,
  removeAgent,
  setAgentDefaultModel,
  setAgentStatus,
} from '../../agent/registry'
import {
  deleteProvider,
  listProviders,
  parseModelPatch,
  readModelConfig,
  writeModelConfig,
} from '../../brain/model-config/model-config'
import {
  createModelCatalog,
  type ModelCatalog,
  type ProviderModelsPreviewInput,
} from '../../brain/pi/model-catalog'
import type { ChatService } from '../../chat/run'
import { createThreadStream } from '../../chat/stream'
import { normalizeRunSettings, parseRunSettingsPatch } from '../../chat/types'
import type { JobNotifier } from '../../jobs/notify'
import {
  addJobBudget,
  createJob,
  getJob,
  isJobRunningForThread,
  latestJobOfThread,
  listJobs,
  updateJob,
} from '../../jobs/store'
import type { JobsRunner } from '../../jobs/tick'
import type { JobBudget, JobStatus } from '../../jobs/types'
import { isPermissionMode } from '../../policy/permission-mode'
import { getRun, listRunsByJob } from '../../runs/store'
import { readTranscriptPage } from '../../runs/transcript'
import type { SandboxProvider } from '../../sandbox/types'
import { HubError } from '../../shared/errors'
import { hubDir, resolvePiAgentDir } from '../../shared/paths'
import type { Db } from '../../storage/db'
import {
  listChatThreads,
  listChatThreadsChangedAfter,
  maxThreadChangeCursor,
} from '../../storage/queries/chat'
import { listAgentActivity } from '../../storage/queries/run-activity'
import { parseModelOptions } from '../../tools/model-options'
import { ensureProject } from '../../workspace/project'
import { type A2aHttpDeps, mountA2aRoutes } from './a2a'

export interface HttpAppOptions {
  db: Db
  token: string
  version?: string
  /** 构建后的 Web Console 目录；不传则不托管静态资源 */
  webDist?: string
  /** Chat 需要 provider；测试可注入 fake，未注入时端点 501 */
  chat?: ChatService
  /** 批处理 runner；缺省时 job 端点仍可建/改库，但不会自动 tick。 */
  jobs?: JobsRunner
  /** job 状态通知总线（SSE）。 */
  jobNotifier?: JobNotifier
  /** Pi profile 目录（models.json / settings.json）；缺省见 resolvePiAgentDir */
  modelDir?: string
  /** 测试注入的模型目录投影；缺省按 modelDir 创建真实实现 */
  modelCatalog?: ModelCatalog
  /** 接入/验证需要起进程；缺省时相关端点返回 501 */
  provider?: SandboxProvider
  /** 探测用的运行目录；缺省取 HUBAGENT_HOME */
  home?: string
  /**
   * 系统目录选择框；缺省用原生实现（macOS）。测试注入假实现以便不起 GUI。
   * 注意：它**不接受路径参数**，只能返回用户在系统框里选的目录。
   */
  pickDirectory?: (options?: { prompt?: string }) => Promise<PickDirectoryOutcome>
  /** A2A 跨机连接（未注入时不挂 /api/v1/a2a/*）。 */
  a2a?: A2aHttpDeps
}

export function createHttpApp(options: HttpAppOptions): Hono {
  const app = new Hono()
  const { db, token } = options
  const modelDir = options.modelDir ?? resolvePiAgentDir()
  const modelCatalog = options.modelCatalog ?? createModelCatalog(modelDir)

  app.use('/api/v1/*', async (context, next) => {
    const header = context.req.header('authorization') ?? ''
    const queryToken = context.req.query('token')
    if (header !== `Bearer ${token}` && queryToken !== token) {
      return context.json({ code: 'UNAUTHORIZED', message: 'invalid bearer token' }, 401)
    }
    await next()
  })

  if (options.a2a !== undefined) mountA2aRoutes(app, options.a2a)

  app.get('/api/v1/health', (context) =>
    context.json({ ok: true, version: options.version ?? '0.0.0' }),
  )

  /* 模型设置就是 Pi profile 的 models.json / settings.json；永远不回传明文 key。 */
  app.get('/api/v1/settings/model', async (context) => {
    try {
      return context.json({
        ok: true,
        model: readModelConfig(modelDir),
        providers: listProviders(modelDir),
        catalog: await modelCatalog.list(),
      })
    } catch (error) {
      return errorResponse(context, error)
    }
  })

  app.get('/api/v1/settings/model/catalog/:providerId/models', async (context) => {
    try {
      const q = context.req.query('q')
      const offset = queryCount(context.req.query('offset'))
      const limit = queryCount(context.req.query('limit'))
      const result = await modelCatalog.listModels(context.req.param('providerId'), {
        ...(q === undefined ? {} : { q }),
        ...(offset === undefined ? {} : { offset }),
        ...(limit === undefined ? {} : { limit }),
        refresh: context.req.query('refresh') === '1',
      })
      return context.json({ ok: true, ...result })
    } catch (error) {
      return errorResponse(context, error)
    }
  })

  app.post('/api/v1/settings/model/catalog/:providerId/models', async (context) => {
    const body = await context.req.json<unknown>().catch((): unknown => undefined)
    try {
      const result = await modelCatalog.preview(
        context.req.param('providerId'),
        parsePreviewInput(body),
      )
      return context.json({ ok: true, ...result })
    } catch (error) {
      return errorResponse(context, error)
    }
  })

  app.put('/api/v1/settings/model', async (context) => {
    const body = await context.req.json<unknown>().catch((): unknown => undefined)
    try {
      const patch = parseModelPatch(body)
      const catalog = await modelCatalog.snapshot(patch.providerId)
      const model = writeModelConfig(modelDir, patch, catalog)
      modelCatalog.invalidate()
      return context.json({ ok: true, model, providers: listProviders(modelDir) })
    } catch (error) {
      return errorResponse(context, error)
    }
  })

  app.delete('/api/v1/settings/model/providers/:providerId', (context) => {
    try {
      const providers = deleteProvider(modelDir, context.req.param('providerId'))
      modelCatalog.invalidate()
      return context.json({ ok: true, model: readModelConfig(modelDir), providers })
    } catch (error) {
      return errorResponse(context, error)
    }
  })

  /* composer 用：已配置 provider 及其全部模型（含思考档）；不拉网络、不回传 key。 */
  app.get('/api/v1/models/available', async (context) => {
    try {
      return context.json({ ok: true, providers: await modelCatalog.available() })
    } catch (error) {
      return errorResponse(context, error)
    }
  })

  /* ---------- 会话 ---------- */

  app.post('/api/v1/chat/threads', async (context) => {
    if (options.chat === undefined) return context.json({ code: 'NOT_IMPLEMENTED' }, 501)
    const body = await context.req
      .json<{
        title?: string
        worktree?: string
        permissionMode?: string
        runSettings?: unknown
      }>()
      .catch(
        (): {
          title?: string
          worktree?: string
          permissionMode?: string
          runSettings?: unknown
        } => ({}),
      )
    /* 产品规则：新建对话必须选工作区。不选就不给它一个“默认到 cwd”的机会。 */
    if (body.worktree === undefined || body.worktree.trim() === '') {
      return context.json(
        { code: 'INVALID_INPUT', message: '新建对话必须选择工作区（worktree）' },
        400,
      )
    }
    try {
      const thread = options.chat.createThread({
        ...(body.title === undefined ? {} : { title: body.title }),
        ...(body.worktree === undefined ? {} : { worktree: body.worktree }),
        ...(isPermissionMode(body.permissionMode) ? { permissionMode: body.permissionMode } : {}),
        ...(body.runSettings === undefined
          ? {}
          : { runSettings: normalizeRunSettings(body.runSettings) }),
      })
      return context.json({ ok: true, thread }, 201)
    } catch (error) {
      return context.json(
        {
          code: 'THREAD_REJECTED',
          message: error instanceof Error ? error.message : String(error),
        },
        400,
      )
    }
  })

  app.post('/api/v1/fs/pick-directory', async (context) => {
    const picker =
      options.pickDirectory ??
      ((pickerOptions?: { prompt?: string }) => nativePickDirectory(pickerOptions))
    const outcome = await picker({ prompt: '选择这个对话的工作区' })
    switch (outcome.kind) {
      case 'picked':
        return context.json({ ok: true, path: outcome.path })
      case 'cancelled':
        return context.json({ ok: true, cancelled: true })
      case 'busy':
        return context.json({ code: 'PICKER_BUSY', message: '已有一个选择框在等待用户操作' }, 409)
      case 'unsupported':
        return context.json(
          { code: 'UNSUPPORTED_PLATFORM', message: '当前平台没有系统目录选择框，请手动填写路径' },
          501,
        )
    }
  })

  app.get('/api/v1/chat/threads', (context) => {
    if (options.chat === undefined) return context.json({ code: 'NOT_IMPLEMENTED' }, 501)
    const limit = Number.parseInt(context.req.query('limit') ?? '50', 10)
    return context.json({
      ok: true,
      threads: options.chat.listThreads(Number.isFinite(limit) ? limit : 50),
    })
  })

  app.get('/api/v1/chat/threads/:id', (context) => {
    if (options.chat === undefined) return context.json({ code: 'NOT_IMPLEMENTED' }, 501)
    const limit = Number.parseInt(context.req.query('limit') ?? '100', 10)
    const before = context.req.query('before')
    const beforeSeq = Number.parseInt(context.req.query('beforeSeq') ?? '', 10)
    const value = options.chat.getThread(context.req.param('id'), {
      ...(Number.isFinite(limit) ? { limit } : {}),
      ...(before === undefined ? {} : { before }),
      ...(Number.isFinite(beforeSeq) ? { beforeSeq } : {}),
    })
    return value === undefined
      ? context.json({ code: 'NOT_FOUND', message: 'thread not found' }, 404)
      : context.json({ ok: true, ...value })
  })

  app.patch('/api/v1/chat/threads/:id', async (context) => {
    if (options.chat === undefined) return context.json({ code: 'NOT_IMPLEMENTED' }, 501)
    const body = await context.req
      .json<{
        title?: unknown
        archived?: unknown
        permissionMode?: unknown
        worktree?: unknown
        runSettings?: unknown
      }>()
      .catch(
        (): {
          title?: unknown
          archived?: unknown
          permissionMode?: unknown
          worktree?: unknown
          runSettings?: unknown
        } => ({}),
      )
    try {
      let thread = options.chat.getThread(context.req.param('id'))?.thread
      if (thread === undefined) {
        return context.json({ code: 'NOT_FOUND', message: 'thread not found' }, 404)
      }
      if (typeof body.title === 'string') {
        thread = options.chat.renameThread(context.req.param('id'), body.title)
      }
      if (body.archived === true) {
        thread = options.chat.archiveThread(context.req.param('id'))
      }
      if (isPermissionMode(body.permissionMode)) {
        thread = options.chat.setPermissionMode(context.req.param('id'), body.permissionMode)
      }
      if (typeof body.worktree === 'string' && body.worktree.trim() !== '') {
        thread = options.chat.setWorkspace(context.req.param('id'), body.worktree)
      }
      if (body.runSettings !== undefined) {
        thread = options.chat.setRunSettings(
          context.req.param('id'),
          parseRunSettingsPatch(body.runSettings),
        )
      }
      return context.json({ ok: true, thread })
    } catch (error) {
      return context.json(
        { code: 'CHAT_REJECTED', message: error instanceof Error ? error.message : String(error) },
        409,
      )
    }
  })

  app.delete('/api/v1/chat/threads/:id', (context) => {
    if (options.chat === undefined) return context.json({ code: 'NOT_IMPLEMENTED' }, 501)
    try {
      options.chat.deleteThread(context.req.param('id'))
      return context.json({ ok: true })
    } catch (error) {
      return context.json(
        { code: 'CHAT_REJECTED', message: error instanceof Error ? error.message : String(error) },
        409,
      )
    }
  })

  app.post('/api/v1/chat/threads/:id/cancel', (context) => {
    if (options.chat === undefined) return context.json({ code: 'NOT_IMPLEMENTED' }, 501)
    const id = context.req.param('id')
    try {
      /* 后台 job 推动的回合不在 ChatService 的控制器里，要先让 JobsRunner 中止它。 */
      const cancelledJob = options.jobs?.cancelThread(id) ?? false
      const cancelledTurn = options.chat.cancel(id)
      return context.json({ ok: true, cancelled: cancelledTurn || cancelledJob })
    } catch (error) {
      return context.json(
        { code: 'CHAT_REJECTED', message: error instanceof Error ? error.message : String(error) },
        409,
      )
    }
  })

  /* 消息增量推送：客户端带 seq 游标重连即可续传。 */
  app.get('/api/v1/chat/threads/:id/stream', (context) => {
    const threadId = context.req.param('id')
    if (options.chat?.getThread(threadId) === undefined) {
      return context.json({ code: 'NOT_FOUND', message: 'thread not found' }, 404)
    }
    const raw = context.req.header('last-event-id') ?? context.req.query('after') ?? ''
    const parsed = Number.parseInt(raw, 10)
    const cursor = Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined
    /* 回合收尾但 job 还在跑：把流留住， agent 的后续输出（两次 tick 之间落库）才看得到。 */
    const stream = createThreadStream(db, threadId, cursor, () =>
      isJobRunningForThread(db, threadId),
    )
    return new Response(stream, {
      headers: {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      },
    })
  })

  app.post('/api/v1/chat/threads/:id/messages', async (context) => {
    if (options.chat === undefined) return context.json({ code: 'NOT_IMPLEMENTED' }, 501)
    const body = await context.req.json<{ text?: string }>().catch((): { text?: string } => ({}))
    if (typeof body.text !== 'string' || body.text.trim().length === 0) {
      return context.json({ code: 'INVALID_INPUT', message: 'text is required' }, 400)
    }
    try {
      const thread = await options.chat.postMessage(context.req.param('id'), { text: body.text })
      /* 卡住的 job：用户在这个会话里说一句话就当「继续」——机制不必让人学。 */
      const blocked = latestJobOfThread(db, thread.id)
      if (blocked !== undefined && blocked.status === 'blocked') {
        const resumed = updateJob(db, blocked.id, { status: 'queued', blockedReason: null })
        if (resumed !== undefined) options.jobNotifier?.emit(resumed)
      }
      return context.json(
        { ok: true, thread, messages: options.chat.getThread(thread.id)?.messages ?? [] },
        202,
      )
    } catch (error) {
      return context.json(
        { code: 'CHAT_REJECTED', message: error instanceof Error ? error.message : String(error) },
        409,
      )
    }
  })

  app.post('/api/v1/chat/threads/:id/resume', async (context) => {
    if (options.chat === undefined) return context.json({ code: 'NOT_IMPLEMENTED' }, 501)
    try {
      const thread = await options.chat.resume(context.req.param('id'))
      return context.json(
        { ok: true, thread, messages: options.chat.getThread(thread.id)?.messages ?? [] },
        202,
      )
    } catch (error) {
      return context.json(
        { code: 'CHAT_REJECTED', message: error instanceof Error ? error.message : String(error) },
        409,
      )
    }
  })

  /* 回答 ask_user 提出的问题（问题以消息 id 标识）。 */
  app.post('/api/v1/chat/threads/:id/answers', async (context) => {
    if (options.chat === undefined) return context.json({ code: 'NOT_IMPLEMENTED' }, 501)
    const body = await context.req
      .json<{ messageId?: string; answer?: string }>()
      .catch((): { messageId?: string; answer?: string } => ({}))
    if (
      typeof body.messageId !== 'string' ||
      typeof body.answer !== 'string' ||
      body.answer.trim() === ''
    ) {
      return context.json({ code: 'INVALID_INPUT', message: 'messageId 与 answer 必填' }, 400)
    }
    try {
      const thread = options.chat.answer(context.req.param('id'), body.messageId, body.answer)
      return context.json(
        { ok: true, thread, messages: options.chat.getThread(thread.id)?.messages ?? [] },
        202,
      )
    } catch (error) {
      return context.json(
        { code: 'CHAT_REJECTED', message: error instanceof Error ? error.message : String(error) },
        409,
      )
    }
  })

  /* ---------- runs（执行事实） ---------- */

  app.get('/api/v1/runs/:id', (context) => {
    const run = getRun(db, context.req.param('id'))
    return run === undefined
      ? context.json({ code: 'NOT_FOUND', message: 'run not found' }, 404)
      : context.json({ ok: true, run })
  })

  app.get('/api/v1/runs/:id/transcript', (context) => {
    const run = getRun(db, context.req.param('id'))
    if (run === undefined) {
      return context.json({ code: 'NOT_FOUND', message: 'run not found' }, 404)
    }
    const offset = Number.parseInt(context.req.query('offset') ?? '0', 10)
    const limit = Number.parseInt(context.req.query('limit') ?? '50', 10)
    const page =
      run.transcriptRef === undefined
        ? { entries: [], total: 0, nextOffset: null }
        : readTranscriptPage(
            run.transcriptRef,
            Number.isFinite(offset) && offset >= 0 ? offset : 0,
            Number.isFinite(limit) && limit > 0 ? limit : 50,
          )
    return context.json({ ok: true, ...page })
  })

  /* ---------- agents ---------- */

  app.get('/api/v1/agents/:name/models', (context) => {
    const agent = findAgentByName(db, context.req.param('name'))
    if (agent === undefined) {
      return context.json({ code: 'NOT_FOUND', message: 'agent not found' }, 404)
    }
    const catalog = parseModelOptions(getAgentModelOptions(db, agent.id) ?? [])
    return context.json({ ok: true, ...catalog })
  })

  /*
   * 默认模型：派活时 Brain 未显式指定模型就回落到它。
   * 只接受该 agent 在 `session/new` 里广播过的组合，避免存进一个必然失败的值。
   */
  app.put('/api/v1/agents/:name/model', async (context) => {
    const agent = findAgentByName(db, context.req.param('name'))
    if (agent === undefined) {
      return context.json({ code: 'NOT_FOUND', message: 'agent not found' }, 404)
    }
    const body = await context.req.json<unknown>().catch((): unknown => undefined)
    if (typeof body !== 'object' || body === null) {
      return context.json({ code: 'CONFIG_INVALID', message: '需要 JSON 请求体' }, 400)
    }
    const record = body as {
      reset?: unknown
      provider?: unknown
      model?: unknown
      effort?: unknown
    }
    if (record.reset === true) {
      setAgentDefaultModel(db, agent.id, undefined)
      return context.json({ ok: true, agent: findAgentByName(db, agent.name) })
    }
    if (
      typeof record.provider !== 'string' ||
      record.provider.length === 0 ||
      typeof record.model !== 'string' ||
      record.model.length === 0
    ) {
      return context.json(
        { code: 'CONFIG_INVALID', message: '需要 provider 与 model，或 reset: true' },
        400,
      )
    }
    const catalog = parseModelOptions(getAgentModelOptions(db, agent.id) ?? [])
    const provider = catalog.providers.find((item) => item.id === record.provider)
    if (provider?.models.some((item) => item.model === record.model) !== true) {
      return context.json(
        {
          code: 'CONFIG_INVALID',
          message: `agent 未广播模型 ${record.provider}/${record.model}；先验证一次再设置`,
        },
        400,
      )
    }
    if (
      record.effort !== undefined &&
      (typeof record.effort !== 'string' ||
        !catalog.efforts.some((item) => item.value === record.effort))
    ) {
      return context.json({ code: 'CONFIG_INVALID', message: '该 agent 未广播这个推理档位' }, 400)
    }
    setAgentDefaultModel(db, agent.id, {
      provider: record.provider,
      model: record.model,
      ...(typeof record.effort === 'string' ? { reasoningEffort: record.effort } : {}),
    })
    return context.json({ ok: true, agent: findAgentByName(db, agent.name) })
  })

  app.post('/api/v1/agents/adopt', async (context) => {
    if (options.provider === undefined) {
      return context.json({ code: 'SANDBOX_UNAVAILABLE', message: '接入需要沙箱 provider' }, 501)
    }
    const body = await context.req.json<unknown>().catch((): unknown => undefined)
    if (typeof body !== 'object' || body === null) {
      return context.json({ code: 'CONFIG_INVALID', message: '需要 JSON 请求体' }, 400)
    }
    const record = body as { catalogId?: unknown; variantId?: unknown }
    if (typeof record.catalogId !== 'string' || record.catalogId.length === 0) {
      return context.json({ code: 'CONFIG_INVALID', message: '缺少 catalogId' }, 400)
    }
    try {
      const result = await adoptAgent({
        db,
        provider: options.provider,
        home: options.home ?? hubDir(),
        catalogId: record.catalogId,
        ...(typeof record.variantId === 'string' ? { variantId: record.variantId } : {}),
      })
      return context.json({ ok: result.probe.ok, agent: result.agent, probe: result.probe })
    } catch (error) {
      return errorResponse(context, error)
    }
  })

  app.post('/api/v1/agents/:name/authenticate', async (context) => {
    if (options.provider === undefined) {
      return context.json({ code: 'SANDBOX_UNAVAILABLE', message: '登录需要沙箱 provider' }, 501)
    }
    const body = await context.req.json<unknown>().catch((): unknown => undefined)
    const methodId =
      typeof body === 'object' &&
      body !== null &&
      typeof (body as { methodId?: unknown }).methodId === 'string'
        ? (body as { methodId: string }).methodId
        : undefined
    if (methodId === undefined || methodId.length === 0) {
      return context.json({ code: 'CONFIG_INVALID', message: '缺少 methodId' }, 400)
    }
    try {
      const result = await loginAgent({
        db,
        provider: options.provider,
        home: options.home ?? hubDir(),
        name: context.req.param('name'),
        methodId,
      })
      return context.json({ ok: result.ok, result })
    } catch (error) {
      return errorResponse(context, error)
    }
  })

  app.post('/api/v1/agents/:name/verify', async (context) => {
    if (options.provider === undefined) {
      return context.json({ code: 'SANDBOX_UNAVAILABLE', message: '验证需要沙箱 provider' }, 501)
    }
    try {
      const result = await verifyAgent({
        db,
        provider: options.provider,
        home: options.home ?? hubDir(),
        name: context.req.param('name'),
      })
      return context.json({ ok: result.probe.ok, agent: result.agent, probe: result.probe })
    } catch (error) {
      return errorResponse(context, error)
    }
  })

  app.get('/api/v1/agents', (context) => context.json({ ok: true, agents: listAgents(db) }))

  app.post('/api/v1/agents/scan', (context) => {
    try {
      return context.json({ ok: true, ...scanAgents(db) })
    } catch (error) {
      return errorResponse(context, error)
    }
  })

  /* 调度台读模型：注册的 Agent + 最近两小时与仍在跑的 run（只读）。 */
  app.get('/api/v1/agents/activity', (context) =>
    context.json({ ok: true, ...listAgentActivity(db) }),
  )

  app.delete('/api/v1/agents/:name', (context) => {
    const name = context.req.param('name')
    if (!removeAgent(db, name)) {
      return context.json({ code: 'NOT_FOUND', message: `没有名为 ${name} 的 Agent` }, 404)
    }
    return context.json({ ok: true })
  })

  app.patch('/api/v1/agents/:name', async (context) => {
    const name = context.req.param('name')
    const body = await context.req.json<unknown>().catch((): unknown => undefined)
    const status =
      typeof body === 'object' &&
      body !== null &&
      typeof (body as { status?: unknown }).status === 'string'
        ? (body as { status: string }).status
        : undefined
    if (status === undefined || !['disabled', 'discovered'].includes(status)) {
      return context.json(
        { code: 'CONFIG_INVALID', message: 'status 只支持 disabled / discovered' },
        400,
      )
    }
    const agent = setAgentStatus(db, name, status)
    if (agent === undefined) {
      return context.json({ code: 'NOT_FOUND', message: `没有名为 ${name} 的 Agent` }, 404)
    }
    return context.json({ ok: true, agent })
  })

  /*
   * 旧的证据入口：3D 办公室抽屉还在用它取一次 task 快照。
   * runs-first 下没有 task 实体，永久 404；等办公室去留定了再一并删。
   */
  app.get('/api/v1/tasks/:id', (context) =>
    context.json({ code: 'NOT_FOUND', message: 'task not found' }, 404),
  )

  /* ---------- jobs（批处理） ---------- */

  app.post('/api/v1/jobs', async (context) => {
    if (options.chat === undefined) return context.json({ code: 'NOT_IMPLEMENTED' }, 501)
    const body = await context.req
      .json<{
        prompt?: string
        worktree?: string
        threadId?: string
        budget?: unknown
        requireVerify?: boolean
      }>()
      .catch(
        (): {
          prompt?: string
          worktree?: string
          threadId?: string
          budget?: unknown
          requireVerify?: boolean
        } => ({}),
      )
    if (typeof body.prompt !== 'string' || body.prompt.trim() === '') {
      return context.json({ code: 'INVALID_INPUT', message: 'prompt 必填' }, 400)
    }
    try {
      let thread =
        body.threadId === undefined ? undefined : options.chat.getThread(body.threadId)?.thread
      if (body.threadId !== undefined && thread === undefined) {
        return context.json({ code: 'NOT_FOUND', message: 'thread not found' }, 404)
      }
      if (thread === undefined) {
        if (typeof body.worktree !== 'string' || body.worktree.trim() === '') {
          return context.json(
            { code: 'INVALID_INPUT', message: '建 job 需要 worktree 或 threadId' },
            400,
          )
        }
        thread = options.chat.createThread({
          worktree: body.worktree,
          title: body.prompt.slice(0, 72),
        })
      }
      if (thread.worktree === undefined) {
        return context.json({ code: 'INVALID_INPUT', message: 'thread 没有工作区' }, 400)
      }
      const project = ensureProject(db, thread.worktree)
      const job = createJob(db, {
        prompt: body.prompt.trim(),
        projectId: project.id,
        threadId: thread.id,
        ...(body.budget === undefined ? {} : { budget: normalizeBudgetInput(body.budget) }),
        ...(body.requireVerify === undefined ? {} : { requireVerify: body.requireVerify }),
      })
      options.jobNotifier?.emit(job)
      return context.json({ ok: true, job, thread }, 201)
    } catch (error) {
      return errorResponse(context, error)
    }
  })

  app.get('/api/v1/jobs', (context) => {
    const limit = Number.parseInt(context.req.query('limit') ?? '100', 10)
    const statusParam = context.req.query('status')
    return context.json({
      ok: true,
      jobs: listJobs(db, {
        limit: Number.isFinite(limit) ? limit : 100,
        ...(statusParam === undefined
          ? {}
          : { status: statusParam.split(',').filter((item) => item !== '') as JobStatus[] }),
      }),
    })
  })

  /*
   * 控制台的事件流（历史路径叫 jobs/stream）：`snapshot` + `job` + `thread`。
   *
   * `thread` 是会话摘要的增量（侧栏用）。它能走流就不该让客户端轮询
   * `GET /chat/threads`：一个连接、一个事件类型就够。
   * 服务端按 `chat_threads.updated_at` 水位推（400ms 一次索引查询），与
   * `chat/stream.ts` 推消息同一套做法——不依赖每个写库点都记得发通知。
   */
  app.get('/api/v1/jobs/stream', (context) => {
    const notifier = options.jobNotifier
    const encoder = new TextEncoder()
    const stream = new ReadableStream({
      start(controller) {
        let closed = false
        const send = (event: string, data: unknown): void => {
          if (closed) return
          controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`))
        }
        send('snapshot', {
          jobs: listJobs(db, { limit: 100 }),
          threads: listChatThreads(db, 100),
        })
        /* 基线取快照之后的水位：快照里已有的不重发。 */
        let cursor = maxThreadChangeCursor(db)
        const unsubscribe = notifier?.subscribe((event) => send('job', event.job))
        const threadTimer = setInterval(() => {
          if (closed) return
          try {
            const changed = listChatThreadsChangedAfter(db, cursor, 100)
            for (const summary of changed) {
              cursor = { updatedAt: summary.updatedAt, id: summary.id }
              send('thread', summary)
            }
          } catch {
            /* 读库失败不能打断流：下一 tick 再试（游标没推进，不会丢） */
          }
        }, 400)
        threadTimer.unref?.()
        const heartbeat = setInterval(() => {
          if (!closed) controller.enqueue(encoder.encode(': ping\n\n'))
        }, 15_000)
        heartbeat.unref?.()
        const close = (): void => {
          if (closed) return
          closed = true
          clearInterval(threadTimer)
          clearInterval(heartbeat)
          unsubscribe?.()
          try {
            controller.close()
          } catch {
            // already closed
          }
        }
        context.req.raw.signal.addEventListener('abort', close, { once: true })
      },
    })
    return new Response(stream, {
      headers: {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      },
    })
  })

  app.get('/api/v1/jobs/:id', (context) => {
    const job = getJob(db, context.req.param('id'))
    return job === undefined
      ? context.json({ code: 'NOT_FOUND', message: 'job not found' }, 404)
      : context.json({ ok: true, job })
  })

  app.get('/api/v1/jobs/:id/runs', (context) => {
    const job = getJob(db, context.req.param('id'))
    if (job === undefined) {
      return context.json({ code: 'NOT_FOUND', message: 'job not found' }, 404)
    }
    return context.json({
      ok: true,
      runs: listRunsByJob(db, job.id).map((run) => {
        const agent = findAgentById(db, run.agentId)
        return { ...run, ...(agent === undefined ? {} : { agentName: agent.name }) }
      }),
    })
  })

  for (const [action, status] of [
    ['pause', 'paused'],
    ['resume', 'queued'],
    ['cancel', 'canceled'],
  ] as const) {
    app.post(`/api/v1/jobs/:id/${action}`, (context) => {
      const job = getJob(db, context.req.param('id'))
      if (job === undefined) {
        return context.json({ code: 'NOT_FOUND', message: 'job not found' }, 404)
      }
      if (status === 'canceled') {
        options.jobs?.cancelThread(job.threadId)
        void options.chat?.cancel(job.threadId)
      }
      const updated = updateJob(db, job.id, {
        status: status as JobStatus,
        ...(status === 'queued' ? { blockedReason: null } : {}),
      })
      if (updated !== undefined) options.jobNotifier?.emit(updated)
      return context.json({ ok: true, job: updated })
    })
  }

  app.post('/api/v1/jobs/:id/budget', async (context) => {
    const body = await context.req
      .json<{ maxRuns?: number; maxWallClockSec?: number; maxParallel?: number }>()
      .catch((): { maxRuns?: number; maxWallClockSec?: number; maxParallel?: number } => ({}))
    const job = getJob(db, context.req.param('id'))
    if (job === undefined) {
      return context.json({ code: 'NOT_FOUND', message: 'job not found' }, 404)
    }
    const updated = addJobBudget(db, job.id, normalizeBudgetInput(body))
    /* 阻塞态下一加预算就恢复排队。 */
    const resumed =
      updated !== undefined && updated.status === 'blocked'
        ? updateJob(db, job.id, { status: 'queued', blockedReason: null })
        : updated
    if (resumed !== undefined) options.jobNotifier?.emit(resumed)
    return context.json({ ok: true, job: resumed })
  })

  if (options.webDist !== undefined) {
    const root = resolve(options.webDist)
    app.get('/*', (context) => {
      const requestPath = normalize(decodeURIComponent(context.req.path))
      if (requestPath.startsWith('/api/')) {
        return context.json({ code: 'NOT_FOUND', message: 'not found' }, 404)
      }
      const file = resolve(join(root, requestPath === '/' ? 'index.html' : requestPath))
      if (!file.startsWith(root)) return context.text('forbidden', 403)
      const index = join(root, 'index.html')
      if (!existsSync(index)) return context.text('web console not built', 404)
      const target = existsSync(file) && statSync(file).isFile() ? file : index
      const body = readFileSync(target)
      if (target.endsWith('.html')) {
        const html = body
          .toString('utf8')
          .replace(
            '</head>',
            `<script>window.__HUBAGENT_TOKEN__ = ${JSON.stringify(token)}</script></head>`,
          )
        return context.body(html, 200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
        })
      }
      return context.body(body, 200, {
        'content-type': contentType(target),
        'cache-control': 'no-cache',
      })
    })
  }

  return app
}

const ERROR_STATUS: Record<string, number> = {
  CONFIG_INVALID: 400,
  NOT_FOUND: 404,
}

function queryCount(value: string | undefined): number | undefined {
  if (value === undefined || value === '') return undefined
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

function parsePreviewInput(value: unknown): ProviderModelsPreviewInput {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  const raw = value as Record<string, unknown>
  const input: ProviderModelsPreviewInput = {}
  if (typeof raw.apiKey === 'string' && raw.apiKey !== '') input.apiKey = raw.apiKey
  if (typeof raw.baseUrl === 'string' && raw.baseUrl !== '') input.baseUrl = raw.baseUrl
  if (typeof raw.api === 'string' && raw.api !== '') input.api = raw.api
  if (typeof raw.q === 'string') input.q = raw.q
  if (typeof raw.offset === 'number') input.offset = raw.offset
  if (typeof raw.limit === 'number') input.limit = raw.limit
  return input
}

function errorResponse(context: Context, error: unknown): Response {
  if (error instanceof HubError) {
    return context.json(
      { code: error.code, message: error.message },
      (ERROR_STATUS[error.code] ?? 500) as 400,
    )
  }
  return context.json(
    { code: 'UNEXPECTED', message: error instanceof Error ? error.message : String(error) },
    500,
  )
}

function contentType(path: string): string {
  switch (extname(path).toLowerCase()) {
    case '.js':
      return 'text/javascript; charset=utf-8'
    case '.css':
      return 'text/css; charset=utf-8'
    case '.json':
      return 'application/json; charset=utf-8'
    case '.svg':
      return 'image/svg+xml'
    case '.png':
      return 'image/png'
    case '.woff2':
      return 'font/woff2'
    case '.woff':
      return 'font/woff'
    case '.html':
      return 'text/html; charset=utf-8'
    default:
      return 'application/octet-stream'
  }
}

function normalizeBudgetInput(value: unknown): Partial<JobBudget> {
  if (value === null || typeof value !== 'object') return {}
  const record = value as Record<string, unknown>
  const num = (key: string): number | undefined => {
    const raw = record[key]
    return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : undefined
  }
  const maxRuns = num('maxRuns')
  const maxWallClockSec = num('maxWallClockSec')
  const maxParallel = num('maxParallel')
  return {
    ...(maxRuns === undefined ? {} : { maxRuns }),
    ...(maxWallClockSec === undefined ? {} : { maxWallClockSec }),
    ...(maxParallel === undefined ? {} : { maxParallel }),
  }
}
