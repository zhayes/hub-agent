export interface TaskRow {
  id: string
  goalId: string
  title: string
  status: string
  createdAt: string
}

export interface AgentRow {
  id: string
  name: string
  status: string
  command: string
  networkMode: string
  capabilities?: unknown
  allowedWrite?: string[]
  catalogId?: string
  variantId?: string
  lastProbeAt?: string
  lastProbeError?: string
}

export interface ScanVariant {
  id: string
  label: string
  command: string
  source: string
  allowedWrite: string[]
  missingRequires: string[]
  adoptable: boolean
}

export interface ScannedAgent {
  catalogId: string
  label: string
  name: string
  notes?: string
  variants: ScanVariant[]
  chosenVariant?: string
  registered: boolean
  agentStatus?: string
}

export interface CatalogScan {
  version: number
  scannedAt: string
  agents: ScannedAgent[]
  problems: Array<{ entryId: string; message: string }>
}

export interface AuthMethodView {
  id: string
  name?: string
  description?: string | null
  type?: 'agent' | 'terminal'
}

export interface ProbeResultView {
  ok: boolean
  status: 'online' | 'needs_auth' | 'error'
  durationMs: number
  authMethods: AuthMethodView[]
  stderrTail: string[]
  protocolVersion?: number
  capabilities?: unknown
  error?: { code: string; message: string }
}

export interface ApprovalRow {
  id: string
  taskId: string
  executionId: string
  reason: string
  resource: string
  status: string
  riskLevel: string
  /** 领域动作名，如 `sandbox.relax`：决定标题怎么说。 */
  action?: string
  /** once = 仅本次；policy = 按策略长期生效 */
  decisionMode?: 'once' | 'policy'
  /** 过期时间（ISO）；`once` 审批有 TTL。 */
  expiresAt?: string
  createdAt?: string
  requestedBy?: string
}

export interface TaskView {
  task: { id: string; goalId: string; title: string; status: string; description: string }
  subtasks: Array<{
    id: string
    title: string
    status: string
    required: boolean
    /** 已分派的 Agent；未分派时缺省。后端一直有，只是这里以前没声明。 */
    assignedAgentId?: string
  }>
  executions: Array<{
    id: string
    status: string
    attempt: number
    /** 谁跑的这一次尝试。 */
    agentId?: string
    subtaskId?: string
    /** 失败归因：协议 / Agent 自身 / 资源 / 验收未过 / 预算用尽。 */
    failureCategory?: 'protocol' | 'agent' | 'resource' | 'verification' | 'budget'
    createdAt?: string
    startedAt?: string
    finishedAt?: string
    evidence?: {
      branch?: string
      commitSha?: string
      diffstat?: string
      changedFiles?: string[]
      transcriptRef?: string
      diff?: string
      diffTruncated?: boolean
      /** Agent 的最终回答（只读任务的产物就是这段文字；后端按 16k 截断并标记）。 */
      result?: string
      /** 跨机工作区的发送/回传摘要（ADR 0040）。 */
      workspace?: {
        files?: number
        bytes?: number
        platform?: string
        baseSha?: string
        dropped?: number
        redacted?: number
        destroyed?: boolean
        /** 失败原因码（跨机工作区粗分类）。 */
        failureCode?: string
        failureDetail?: string
      }
    }
  }>
  verifications: Array<{
    id: string
    executionId: string
    verdict: string
    createdAt?: string
    checks: Array<{
      checkId: string
      kind: string
      passed: boolean
      command?: string
      exitCode?: number
      outputRef?: string
    }>
  }>
  approvals: ApprovalRow[]
}

export interface Decision {
  id: string
  type: string
  rationale: string
  decidedAt: string
}

export function getToken(): string {
  const injected = (window as Window & { __HUBAGENT_TOKEN__?: string }).__HUBAGENT_TOKEN__
  return injected ?? localStorage.getItem('hubagent_token') ?? ''
}

export function saveToken(token: string): void {
  localStorage.setItem('hubagent_token', token)
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const token = getToken()
  const response = await fetch(path, {
    ...init,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(init.headers ?? {}),
    },
  })
  if (!response.ok) {
    const text = await response.text().catch(() => '')
    /* 后端错误体是 {code,message}：直接把它展示给用户，别露出 `500: {"code":...}`。 */
    let message = text
    try {
      const parsed = JSON.parse(text) as { message?: unknown }
      if (typeof parsed.message === 'string' && parsed.message !== '') message = parsed.message
    } catch {
      // 非 JSON 错误体保持原文
    }
    throw new Error(message === '' ? `请求失败（HTTP ${response.status}）` : message)
  }
  /* A dev server answers unknown /api routes with index.html, which used to
     surface as `Unexpected token '<'`. Name the real problem instead. */
  const contentType = response.headers.get('content-type') ?? ''
  if (!contentType.includes('json')) {
    const preview = (await response.text().catch(() => '')).slice(0, 80)
    throw new Error(
      `${response.status}: expected JSON from ${path}, got ${contentType || 'no content-type'}${
        preview === '' ? '' : ` — ${preview}`
      }`,
    )
  }
  return (await response.json()) as T
}

export const api = {
  tasks: () => request<{ tasks: TaskRow[] }>('/api/v1/tasks'),
  task: (id: string) => request<TaskView & { ok: boolean }>(`/api/v1/tasks/${id}`),
  taskFile: (taskId: string, path: string) =>
    request<{
      ok: true
      file: { path: string; content: string; truncated: boolean; source: 'worktree' | 'project' }
    }>(`/api/v1/tasks/${taskId}/file?path=${encodeURIComponent(path)}`),
  decisions: (id: string) => request<{ decisions: Decision[] }>(`/api/v1/tasks/${id}/decisions`),
  agents: () => request<{ agents: AgentRow[] }>('/api/v1/agents'),
  presence: () => request<AgentPresenceResponse>('/api/v1/agents/presence'),
  scanAgents: () =>
    request<{ ok: boolean } & CatalogScan>('/api/v1/agents/scan', { method: 'POST' }),
  adoptAgent: (catalogId: string, variantId?: string) =>
    request<{ ok: boolean; agent: AgentRow; probe: ProbeResultView }>('/api/v1/agents/adopt', {
      method: 'POST',
      body: JSON.stringify(variantId === undefined ? { catalogId } : { catalogId, variantId }),
    }),
  verifyAgent: (name: string) =>
    request<{ ok: boolean; agent: AgentRow; probe: ProbeResultView }>(
      `/api/v1/agents/${encodeURIComponent(name)}/verify`,
      { method: 'POST' },
    ),
  loginAgent: (name: string, methodId: string) =>
    request<{ ok: boolean; result: { ok: boolean; error?: { message: string } } }>(
      `/api/v1/agents/${encodeURIComponent(name)}/authenticate`,
      { method: 'POST', body: JSON.stringify({ methodId }) },
    ),
  removeAgent: (name: string) =>
    request<{ ok: boolean }>(`/api/v1/agents/${encodeURIComponent(name)}`, { method: 'DELETE' }),
  setAgentStatus: (name: string, status: 'disabled' | 'discovered') =>
    request<{ ok: boolean; agent: AgentRow }>(`/api/v1/agents/${encodeURIComponent(name)}`, {
      method: 'PATCH',
      body: JSON.stringify({ status }),
    }),
  approvals: () => request<{ approvals: ApprovalRow[] }>('/api/v1/approvals'),
  approve: (id: string) => request(`/api/v1/approvals/${id}/approve`, { method: 'POST' }),
  reject: (id: string) => request(`/api/v1/approvals/${id}/reject`, { method: 'POST' }),
  /** 交付（PRD §6.12.4）：用户显式选一次交付方式。 */
  deliverTask: (id: string, mode: DeliveryMode) =>
    request<{ ok: true; delivery: DeliveryResult }>(`/api/v1/tasks/${id}/deliver`, {
      method: 'POST',
      body: JSON.stringify({ mode }),
    }),
}

export interface ModelConfigView {
  agentDir: string
  providerId?: string
  providerName?: string
  modelId?: string
  modelName?: string
  baseUrl?: string
  api?: string
  apiKeySet: boolean
  apiKeyKind: 'literal' | 'env' | 'command' | 'none'
  /** 只给字面量 key 的后 4 位 */
  apiKeyHint?: string
  contextWindow?: number
  maxTokens?: number
  thinkingLevel?: string
}

export interface ProviderSummary {
  providerId: string
  name?: string
  modelId?: string
  modelIds: string[]
  api?: string
  baseUrl?: string
  apiKeySet: boolean
  apiKeyKind: 'literal' | 'env' | 'command' | 'none'
  apiKeyHint?: string
  contextWindow?: number
  maxTokens?: number
  thinkingLevel?: string
  isDefault: boolean
}

export interface ModelConfigPatch {
  providerId: string
  modelId: string
  providerName?: string
  baseUrl?: string
  api?: string
  /** 不传则保留旧 key；传空字符串则删除 */
  apiKey?: string
  contextWindow?: number | null
  maxTokens?: number | null
  thinkingLevel?: string | null
  makeDefault?: boolean
}

export interface ModelSettings {
  model: ModelConfigView
  providers: ProviderSummary[]
}

export const settingsApi = {
  model: () => request<ModelSettings & { ok: boolean }>('/api/v1/settings/model'),
  saveModel: (patch: ModelConfigPatch) =>
    request<ModelSettings & { ok: boolean }>('/api/v1/settings/model', {
      method: 'PUT',
      body: JSON.stringify(patch),
    }),
  deleteProvider: (providerId: string) =>
    request<ModelSettings & { ok: boolean }>(
      `/api/v1/settings/model/providers/${encodeURIComponent(providerId)}`,
      { method: 'DELETE' },
    ),
}

export interface ChatThread {
  id: string
  title: string
  goalId?: string
  taskId?: string
  status: string
  /** 会话工作区（daemon 上的绝对路径）；缺失表示不可执行。 */
  worktree?: string
  permissionMode: PermissionMode
  /** 运行设置：验收命令 / 可用 Agent / 预算（ADR 0029 §2.4）。 */
  runSettings?: ChatRunSettings
  archivedAt?: string
  createdAt: string
  updatedAt: string
}

/** 与后端 `domain/chat.ts` 的 ChatRunSettings 同构（ADR 0038：只剩派单范围）。 */
export interface ChatRunSettings {
  /** 允许参与运行的 Agent 名称；空 = 全部。 */
  agents: string[]
}

export const DEFAULT_RUN_SETTINGS: ChatRunSettings = {
  agents: [],
}

/** 交付方式（PRD §6.12.4）。同一次运行可以选一次。 */
export type DeliveryMode = 'branch-only' | 'patch-export'

export interface DeliveryResult {
  mode: DeliveryMode
  branch?: string
  commitSha?: string
  patchRef?: string
  files: number
  added: number
  removed: number
}

/** 会话权限档；语义与后端 `PERMISSION_MODES` 一致。 */
export type PermissionMode = 'read-only' | 'workspace-write' | 'full'

export interface ChatThreadSummary extends ChatThread {
  messageCount: number
  lastMessage?: string
}

export interface ChatMessage {
  id: string
  threadId: string
  /** 工具卡/文本所属的那次派活。 */
  runId?: string
  seq: number
  turnSeq: number
  role: 'user' | 'assistant' | 'system'
  kind: 'text' | 'thought' | 'tool' | 'notice' | 'error' | 'ask_user'
  content: string
  agentName?: string
  /** tool 行：pending | running | ok | error。 */
  status?: 'pending' | 'running' | 'ok' | 'error'
  /** 结构化明细（工具入参/结果、ask_user options）。 */
  detail?: string
  /** null = 还在流；非 null = 已定稿。 */
  finalizedAt?: string
  updatedAt?: string
  createdAt: string
}

/** `ChatMessage.detail` 解析后的形状；所有字段都可选，消费方按需取。 */
export interface ChatMessageDetail {
  /** 工具行 */
  command?: string
  path?: string
  output?: string
  /** 工具行：搜索/匹配模式（glob 之类）。 */
  pattern?: string
  /** 工具行的 ACP 状态（`in_progress` / `completed`…）；旧数据没有，改看 content 尾部。 */
  status?: string
  kind?: string
  /** 步骤行：并行分轨的唯一稳定依据 */
  subtaskId?: string
  /** 步骤行：失败时直接定位证据 */
  executionId?: string
  /** 步骤行：跨机派单的目标标签（这类行没有 agentName） */
  peer?: string
  /** 步骤行：仅 completed / failed */
  verdict?: string
  /** 步骤行：仅 planned，列表里是已落库的子任务 */
  plan?: { id: string; title: string }[]
}

export interface ChatThreadDetail {
  thread: ChatThread
  messages: ChatMessage[]
  /** 服务端多取一条判定：是否还有更早的消息。老 daemon 没有这个字段，当 false。 */
  hasMore?: boolean
}

export interface ClarificationView {
  id: string
  goalId: string
  kind: 'clarify' | 'decide'
  question: string
  options: string[]
  status: 'pending' | 'answered' | 'expired'
  answer?: string
}

export const chatApi = {
  threads: () => request<{ threads: ChatThreadSummary[] }>('/api/v1/chat/threads'),
  /** 新建会话**必须**带工作区（产品规则）。 */
  create: (input: {
    worktree: string
    title?: string
    permissionMode?: PermissionMode
    /** 建线程时就带上派单范围：新会话第一条消息就按它执行。 */
    runSettings?: ChatRunSettings
  }) =>
    request<{ thread: ChatThread }>('/api/v1/chat/threads', {
      method: 'POST',
      body: JSON.stringify({
        worktree: input.worktree,
        ...(input.title === undefined ? {} : { title: input.title }),
        ...(input.permissionMode === undefined ? {} : { permissionMode: input.permissionMode }),
        ...(input.runSettings === undefined ? {} : { runSettings: input.runSettings }),
      }),
    }),
  /** 弹系统目录选择框（daemon 侧）；不收路径参数。 */
  pickDirectory: () =>
    request<{ ok: boolean; path?: string; cancelled?: boolean }>('/api/v1/fs/pick-directory', {
      method: 'POST',
      body: '{}',
    }),
  setPermission: (id: string, permissionMode: PermissionMode) =>
    request<{ thread: ChatThread }>(`/api/v1/chat/threads/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ permissionMode }),
    }),
  setWorkspace: (id: string, worktree: string) =>
    request<{ thread: ChatThread }>(`/api/v1/chat/threads/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ worktree }),
    }),
  setRunSettings: (id: string, runSettings: ChatRunSettings) =>
    request<{ thread: ChatThread }>(`/api/v1/chat/threads/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ runSettings }),
    }),
  /** 中断当前运行：服务端取消 ACP 会话并把状态收敛到 canceled。 */
  cancel: (id: string) =>
    request<{ ok: boolean; cancelled: boolean }>(`/api/v1/chat/threads/${id}/cancel`, {
      method: 'POST',
      body: '{}',
    }),
  thread: (id: string, options: { limit?: number; before?: string } = {}) => {
    const params = new URLSearchParams()
    if (options.limit !== undefined) params.set('limit', String(options.limit))
    if (options.before !== undefined) params.set('before', options.before)
    const query = params.toString()
    return request<ChatThreadDetail & { ok: boolean }>(
      `/api/v1/chat/threads/${id}${query === '' ? '' : `?${query}`}`,
    )
  },
  answer: (id: string, messageId: string, answer: string) =>
    request<{ thread: ChatThread; messages: ChatMessage[] }>(`/api/v1/chat/threads/${id}/answers`, {
      method: 'POST',
      body: JSON.stringify({ messageId, answer }),
    }),
  resume: (id: string) =>
    request<{ thread: ChatThread; messages: ChatMessage[] }>(`/api/v1/chat/threads/${id}/resume`, {
      method: 'POST',
      body: '{}',
    }),
  rename: (id: string, title: string) =>
    request<{ thread: ChatThread }>(`/api/v1/chat/threads/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ title }),
    }),
  archive: (id: string) =>
    request<{ thread: ChatThread }>(`/api/v1/chat/threads/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ archived: true }),
    }),
  remove: (id: string) =>
    request<{ ok: boolean }>(`/api/v1/chat/threads/${id}`, { method: 'DELETE' }),
  post: (id: string, text: string) =>
    request<{ thread: ChatThread; messages: ChatMessage[] }>(
      `/api/v1/chat/threads/${id}/messages`,
      {
        method: 'POST',
        body: JSON.stringify({ text }),
      },
    ),
  /** 把当前会话转成后台 job（thread → job）。 */
  handoff: (id: string, input: { prompt?: string; budget?: Partial<JobBudget> } = {}) =>
    request<{ ok: true; job: JobRow }>(`/api/v1/chat/threads/${id}/handoff`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),
}

/* --- Agent presence (PLAN-AGENT-OFFICE §3.1) ------------------------------- */

export type PresenceState =
  | 'discovered'
  | 'starting'
  | 'initializing'
  | 'online'
  | 'busy'
  | 'degraded'
  | 'offline'
  | 'error'
  | 'disabled'

export interface AgentActivity {
  executionId: string
  executionStatus: string
  taskId: string
  taskTitle: string
  subtaskId: string
  subtaskTitle: string
  step?: number
  steps?: number
  attempt: number
  startedAt?: string
  waitingOn: 'permission' | 'input' | null
}

export interface AgentApprovalSummary {
  id: string
  resource: string
  riskLevel: string
  requestedAt: string
}

export interface AgentLastEvent {
  type: string
  at: string
}

export interface AgentPresence {
  id: string
  name: string
  status: string
  presence: PresenceState
  lastSeenAt?: string
  networkMode: string
  allowedWrite: string[]
  allowedDomains: string[]
  capabilities: string[]
  activity?: AgentActivity
  parallelCount: number
  pendingApprovals: AgentApprovalSummary[]
  lastEvent?: AgentLastEvent
}

export interface AgentPresenceResponse {
  ok: boolean
  asOf: string
  agents: AgentPresence[]
}

/* --- Cross-machine connections (PLAN-A2A-CONNECTIONS §5.3) ------------------ */

export type A2aRemoteStatus =
  | 'unknown'
  | 'ok'
  | 'auth_required'
  | 'untrusted'
  | 'version'
  | 'unreachable'
  | 'disabled'

/** 与后端 `A2aRemoteView` 同构；**没有 token 字段**。 */
export interface A2aRemote {
  id: string
  displayName: string
  url: string
  source: 'ui' | 'config'
  enabled: boolean
  /** 出站工作区模式：`snapshot` 时把我的工作区随任务发过去（ADR 0040）。 */
  workspaceMode: 'repo' | 'snapshot'
  trustMode: 'system' | 'pinned'
  certFingerprint: string
  status: A2aRemoteStatus
  lastCheckedAt?: string
  lastOkAt?: string
  lastError?: string
  cardName?: string
  cardVersion?: string
}

export interface A2aProbeTls {
  systemTrusted: boolean
  fingerprint: string
  subject: string
  issuer: string
  validTo?: string
  chainPem?: string
}

export interface A2aProbeCard {
  name: string
  description?: string
  version?: string
  streaming: boolean
  protocolVersion: string
  protocolBinding: string
  skillCount: number
}

export interface A2aProbeResult {
  ok: boolean
  address: string
  url: string
  tls?: A2aProbeTls
  card?: A2aProbeCard
  error?: { code: string; message: string }
}

export interface A2aCertificate {
  subject?: string
  validTo?: string
  fingerprint: string
}

export interface A2aListenerStatus {
  running: boolean
  enabled: boolean
  url?: string
  host?: string
  port?: number
  tls: { configured: boolean; requireClientCert: boolean; certificate?: A2aCertificate }
  authorizedPeers: number
  lastError?: string
}

export interface A2aPeer {
  id: string
  displayName: string
  status: 'trusted' | 'revoked'
  createdAt: string
  revokedAt?: string
  certFingerprint?: string
  lastSeenAt?: string
}

export interface A2aInboundSettings {
  agentName: string
  repoRoot: string
  commands: string[]
  workspaceMode: 'repo' | 'snapshot'
  /** 保留字段：入站 agent 的网络不额外限制（ADR 0040 §6），控制台不再编辑。 */
  networkMode: 'deny' | 'allowlist' | 'agent-managed'
  allowedDomains: string[]
  secretsMode: 'deny' | 'allow'
  maxWorkspaceBytes: number
}

/** 控制台实际可编辑的子集；server 对缺省字段保留旧值。 */
export interface A2aInboundSettingsUpdate {
  agentName: string
  repoRoot: string
  commands: string[]
  workspaceMode: 'repo' | 'snapshot'
  maxWorkspaceBytes: number
}

export interface A2aCheckResult {
  ok: boolean
  status: A2aRemoteStatus
  error?: { code: string; message: string }
  durationMs: number
}

export const a2aApi = {
  status: () => request<{ ok: boolean; status: A2aListenerStatus }>('/api/v1/a2a/status'),
  startListener: () =>
    request<{ ok: boolean; status: A2aListenerStatus }>('/api/v1/a2a/listener/start', {
      method: 'POST',
    }),
  stopListener: () =>
    request<{ ok: boolean; status: A2aListenerStatus }>('/api/v1/a2a/listener/stop', {
      method: 'POST',
    }),
  remotes: () => request<{ ok: boolean; remotes: A2aRemote[] }>('/api/v1/a2a/remotes'),
  probe: (address: string) =>
    request<{ ok: boolean; probe: A2aProbeResult }>('/api/v1/a2a/remotes/probe', {
      method: 'POST',
      body: JSON.stringify({ address }),
    }),
  addRemote: (input: {
    displayName?: string
    address: string
    token: string
    fingerprint?: string
    workspaceMode?: 'repo' | 'snapshot'
  }) =>
    request<{ ok: boolean; remote: A2aRemote }>('/api/v1/a2a/remotes', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  patchRemote: (
    id: string,
    patch: { displayName?: string; enabled?: boolean; workspaceMode?: 'repo' | 'snapshot' },
  ) =>
    request<{ ok: boolean; remote: A2aRemote }>(`/api/v1/a2a/remotes/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  removeRemote: (id: string) =>
    request<{ ok: boolean; remotes: A2aRemote[] }>(`/api/v1/a2a/remotes/${id}`, {
      method: 'DELETE',
    }),
  checkRemote: (id: string) =>
    request<{ ok: boolean; result: A2aCheckResult; remotes: A2aRemote[] }>(
      `/api/v1/a2a/remotes/${id}/check`,
      { method: 'POST' },
    ),
  peers: () => request<{ ok: boolean; peers: A2aPeer[] }>('/api/v1/a2a/peers'),
  createPeer: (displayName: string) =>
    request<{ ok: boolean; peer: A2aPeer; token: string }>('/api/v1/a2a/peers', {
      method: 'POST',
      body: JSON.stringify({ displayName }),
    }),
  revokePeer: (id: string) =>
    request<{ ok: boolean; peers: A2aPeer[] }>(`/api/v1/a2a/peers/${id}`, {
      method: 'DELETE',
    }),
  inboundSettings: () =>
    request<{ ok: boolean; settings: A2aInboundSettings }>('/api/v1/a2a/inbound-settings'),
  saveInboundSettings: (input: A2aInboundSettingsUpdate) =>
    request<{ ok: boolean; settings: A2aInboundSettings }>('/api/v1/a2a/inbound-settings', {
      method: 'PUT',
      body: JSON.stringify(input),
    }),
}

/* --- Jobs (批处理) --------------------------------------------------------- */

export type JobStatus = 'queued' | 'running' | 'paused' | 'blocked' | 'done' | 'canceled'

export interface JobBudget {
  maxRuns: number
  maxWallClockSec: number
  maxParallel: number
}

/** 后台任务的任务清单项：Pi 用 `update_plan` 申报，UI 画成进度清单。 */
export interface PlanItem {
  id: string
  title: string
}

export interface JobRow {
  id: string
  prompt: string
  projectId: string
  threadId: string
  status: JobStatus
  blockedReason?: string
  budget: JobBudget
  requireVerify: boolean
  /** 任务清单（空数组 = Pi 还没申报，UI 退化为只列 runs）。 */
  plan?: PlanItem[]
  deadlineAt?: string
  createdAt: string
  startedAt?: string
  endedAt?: string
  lastTickAt?: string
  tickOwner?: string
}

export interface RunRow {
  id: string
  threadId: string
  jobId?: string
  stepSeq: number
  agentId: string
  /** 加入任务清单后才有：人类可读的任务标题与归属项。 */
  label?: string
  planItem?: string
  /** 服务端 join 的 agent 名（任务条行尾显示）。 */
  agentName?: string
  /** 本次改动文件（任务条显示「N 个文件」）。 */
  changedFiles?: string[]
  verifyVerdict?: string
  status: string
  stopReason?: string
  errorCode?: string
  errorMessage?: string
  resultText?: string
  modelProvider?: string
  modelId?: string
  startedAt: string
  endedAt?: string
}

export const jobsApi = {
  list: (status?: string) =>
    request<{ jobs: JobRow[] }>(
      `/api/v1/jobs${status === undefined || status === '' ? '' : `?status=${encodeURIComponent(status)}`}`,
    ),
  get: (id: string) => request<{ job: JobRow }>(`/api/v1/jobs/${id}`),
  runs: (id: string) => request<{ runs: RunRow[] }>(`/api/v1/jobs/${id}/runs`),
  create: (input: {
    prompt: string
    worktree?: string
    threadId?: string
    budget?: Partial<JobBudget>
    requireVerify?: boolean
  }) =>
    request<{ job: JobRow; thread?: ChatThread }>('/api/v1/jobs', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  pause: (id: string) =>
    request<{ job: JobRow }>(`/api/v1/jobs/${id}/pause`, { method: 'POST', body: '{}' }),
  resume: (id: string) =>
    request<{ job: JobRow }>(`/api/v1/jobs/${id}/resume`, { method: 'POST', body: '{}' }),
  cancel: (id: string) =>
    request<{ job: JobRow }>(`/api/v1/jobs/${id}/cancel`, { method: 'POST', body: '{}' }),
  budget: (id: string, delta: Partial<JobBudget>) =>
    request<{ job: JobRow }>(`/api/v1/jobs/${id}/budget`, {
      method: 'POST',
      body: JSON.stringify(delta),
    }),
}

export const runsApi = {
  get: (id: string) => request<{ run: RunRow }>(`/api/v1/runs/${id}`),
  transcript: (id: string, offset = 0, limit = 50) =>
    request<{ entries: unknown[]; total: number; nextOffset: number | null }>(
      `/api/v1/runs/${id}/transcript?offset=${offset}&limit=${limit}`,
    ),
}
