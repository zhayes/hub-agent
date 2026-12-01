export type Locale = 'en-US' | 'zh-CN'

const en = {
  appName: 'HubAgent',
  daemonOfflineTitle: 'Daemon not connected',
  daemonOfflineHint: 'Run pnpm ha web, then reload this page.',
  primaryNavigation: 'Primary navigation',
  navChat: 'Chat',
  navTasks: 'Tasks',
  navAgents: 'Agents',
  navSettings: 'Settings',
  chat: 'Chat',
  tasks: 'Tasks',
  agents: 'Agents',
  approvals: 'Approvals',
  settings: 'Settings',
  refresh: 'Refresh',
  live: 'Live',
  offline: 'Offline',
  connected: 'Connected',
  reconnecting: 'Reconnecting',
  needsYou: 'Needs your approval',
  threads: 'Threads',
  queue: 'Queue',
  you: 'You',
  save: 'Save',
  noAgents: 'No agents registered.',
  agentScope: 'Dispatch to',
  agentScopeAllowAll: 'Allow all agents',
  noApprovals: 'No pending approvals.',
  subtasks: 'Subtasks',
  executions: 'Executions & evidence',
  verification: 'Verification',
  decisions: 'Decisions',
  approve: 'Approve',
  reject: 'Reject',
  network: 'Network',
  command: 'Command',
  palettePlaceholder: 'Type a command…',
  paletteEmpty: 'No matching command.',
  paletteMore: 'More',
  copy: 'Copy',
  capabilities: 'Capabilities',
  attempt: 'Attempt {count}',
  noEvidence: 'No evidence yet.',
  taskOutput: 'output',
  taskId: 'Task ID',
  agent: 'Agent',
  status: 'Status',
  theme: 'Theme',
  language: 'Language',
  themeSystem: 'System',
  themeLight: 'Light',
  themeDark: 'Dark',
  languageEnglish: 'English',
  languageChinese: '中文',
  newThreadInWorkspace: 'New chat here',
  noThreads: 'No conversations yet.',
  noWorkspaceLabel: 'No workspace',
  newWorkspace: 'Create workspace',
  workspaces: 'Workspaces',
  agentStage: 'Dispatch floor',
  stageNow: 'Now',
  stageEmptyRuns: 'Nothing landed in the last 40 minutes.',
  stageUnavailable: 'Activity feed unavailable.',
  searchWorkspaces: 'Search workspaces…',
  clearSearch: 'Clear search',
  toggleSidebar: 'Sidebar',
  workspace: 'Workspace',
  permissionReadOnly: 'View only',
  permissionWorkspaceWrite: 'Edit in workspace',
  permissionFull: 'Full access',
  answer: 'Answer',
  submit: 'Submit',
  send: 'Send',
  answered: 'Answered',
  chatSteps: 'steps',
  chatRetry: 'Retry',
  chatTurnRunning: 'Running',
  chatStop: 'Stop',
  chatTurnDone: 'Done',
  chatTurnFailed: 'Failed',
  chatTurnWaiting: 'Waiting for you',
  chatTurnElapsed: '{duration}',
  expandAnswer: 'Expand answer',
  collapseAnswer: 'Collapse answer',
  /* --- 注意力（指示器 / 浮层队列）与 dock（v9 终稿） --- */
  allowOnce: 'Allow once',
  expired: 'expired',
  threadNeedYou: '{count} need you',
  durationSeconds: '{seconds}s',
  durationMinutes: '{minutes}m {seconds}s',
  durationHours: '{hours}h {minutes}m',
  never: 'never',
  threadActions: 'Thread actions',
  rename: 'Rename',
  archive: 'Archive',
  delete: 'Delete',
  deleteThreadTitle: 'Delete thread',
  deleteThreadBody: 'Deletes this thread and its messages. This cannot be undone.',
  threadRenamed: 'Renamed',
  threadArchived: 'Archived',
  threadDeleted: 'Deleted',
  messages: 'Messages',
  statusRunning: 'running',
  statusWaiting: 'waiting',
  statusPaused: 'paused',
  statusCompleted: 'completed',
  statusFailed: 'failed',
  statusReady: 'ready',
  statusQueued: 'queued',
  statusDraft: 'draft',
  statusPending: 'pending',
  statusIdle: 'idle',
  statusOffline: 'offline',
  statusActive: 'active',
  statusPass: 'passed',
  statusFail: 'not passed',
  statusBlocked: 'blocked',
  statusWaitingOnYou: 'waiting on you',
  statusWaitingInput: 'waiting for input',
  statusCancelled: 'cancelled',
  unknown: 'unknown',
  errorPrefix: 'Error',
  openTask: 'Open task',
  loading: 'Loading…',
  hide: 'Hide',
  show: 'Show',
  settingsTitle: 'Settings',
  settingsBack: 'Leave settings',
  settingsAppearance: 'Appearance',
  settingsLanguage: 'Language',
  settingsSaved: 'Saved.',
  settingsModel: 'Model',
  settingsGeneral: 'General',
  settingsAgents: 'Agent access',
  modelAddProvider: 'Add provider',
  modelEdit: 'Edit',
  modelConfigure: 'Configure',
  modelDelete: 'Delete',
  modelCustom: 'Custom',
  modelDefault: 'Default',
  modelName: 'Name',
  modelProvider: 'Provider ID',
  modelModelId: 'Model ID',
  modelBaseUrl: 'Base URL',
  modelApi: 'API',
  modelApiKey: 'API Key',
  modelApiKeySet: 'Key stored',
  modelApiKeyUnset: 'No key yet',
  modelClearKey: 'Clear key',
  showSecret: 'Show key',
  hideSecret: 'Hide key',
  modelContextWindow: 'Context window',
  modelMaxTokens: 'Max tokens',
  modelThinking: 'Thinking',
  modelThinkingDefault: 'Model default',
  modelPreset: 'Preset',
  modelRequired: 'Fill in the required fields.',
  modelSaveFailed: 'Could not save the settings.',
  modelDeleteTitle: 'Delete provider',
  modelDeleteBody: 'The key and model settings for {name} are removed.',
  modelDeleteFailed: 'Could not delete the provider.',
  cancel: 'Cancel',
  close: 'Close',
  evidence: 'Evidence',
  plan: 'Plan',
  execution: 'Execution',
  result: 'Result',
  approval: 'Approval',
  commandExit: 'exit {code}',
  registry: 'Connect',
  registryScan: 'Scan',
  registryScanning: 'Scanning…',
  registryNeverScanned: 'Not scanned yet',
  registryScannedAt: 'Scanned {time}',
  registryEmpty: 'No connectable agents found on this machine.',
  registryEmptyHint: 'Only the built-in catalog is checked. Nothing is installed automatically.',
  registryCliHint: 'Harnesses outside the catalog are registered with the CLI:',
  registryCliAdd: 'hubagent agent add --name <name> --cmd "<command>"',
  registryAdopt: 'Connect',
  registryAdopting: 'Connecting…',
  registryVerify: 'Verify',
  registryVerifying: 'Verifying…',
  registryLogin: 'Sign in',
  registryLoggingIn: 'Signing in…',
  registryRemove: 'Remove',
  registryDisable: 'Disable',
  registryEnable: 'Enable',
  registryDetail: 'Agent details',
  registryCommand: 'Command',
  registrySource: 'Detected at',
  registryAllowedWrite: 'Writable paths',
  registryLastProbe: 'Last check',
  registryMissingRequires: 'Missing: {items}',
  registryNotAdoptable: 'Not connectable',
  registryProblems: 'Catalog problems',
  registryConfirmRemove: 'Remove {name}? Task history is kept.',
  registryAdoptedOnline: '{name} is connected.',
  registryAdoptedAuth: '{name} needs sign-in before it can run tasks.',
  registryAdoptedError: '{name} is saved but could not connect.',
  registryLoginDone: 'Signed in — verifying…',
  registryError: 'Action failed',
  registryCatalogVersion: 'Catalog v{version}',
  statusOnline: 'Online',
  statusDiscovered: 'Not checked',
  statusNeedsAuth: 'Needs sign-in',
  statusAgentError: 'Connection failed',
  statusMissing: 'Not found',
  statusDisabled: 'Disabled',
  duration: '{value}',

  settingsConnections: 'Connections',
  jobsTitle: 'Background jobs',
  chatSend: 'Send',
  chatWorking: 'Working…',
  chatNewTitle: 'New conversation',
  chatPickWorkspace: 'Choose a folder',
  chatPickWorkspaceFirst: 'Choose a workspace folder before sending.',
  chatPickWorkspaceHint: 'Choose a workspace folder to start',
  chatComposerPlaceholder: 'Describe the task…',
  chatAnswered: 'Answered',
  chatTypeAnswer: 'Type an answer and press Enter',
} as const

export type MessageKey = keyof typeof en
export type Translator = (
  key: MessageKey,
  params?: Readonly<Record<string, string | number>>,
) => string

const zh: Record<MessageKey, string> = {
  appName: 'HubAgent',
  daemonOfflineTitle: '未连接本地守护进程',
  daemonOfflineHint: '先运行 pnpm ha web，再刷新本页。',
  primaryNavigation: '主导航',
  navChat: '对话',
  navTasks: '任务',
  navAgents: 'Agent',
  navSettings: '设置',
  chat: '对话',
  tasks: '任务',
  agents: 'Agent',
  approvals: '审批',
  settings: '设置',
  refresh: '刷新',
  live: '实时',
  offline: '离线',
  connected: '已连接',
  reconnecting: '重连中',
  needsYou: '需要你审批',
  threads: '对话',
  queue: '队列',
  you: '你',
  save: '保存',
  noAgents: '暂无已注册 Agent。',
  agentScope: '可派给',
  agentScopeAllowAll: '允许全部',
  noApprovals: '暂无待审批项。',
  subtasks: '子任务',
  executions: '执行与证据',
  verification: '验收',
  decisions: '决策',
  approve: '批准',
  reject: '拒绝',
  network: '网络',
  command: '命令',
  palettePlaceholder: '输入命令',
  paletteEmpty: '无结果',
  paletteMore: '更多',
  copy: '复制',
  capabilities: '能力',
  attempt: '第 {count} 次',
  noEvidence: '暂无证据。',
  taskOutput: '输出',
  taskId: '任务 ID',
  agent: 'Agent',
  status: '状态',
  theme: '主题',
  language: '语言',
  themeSystem: '跟随系统',
  themeLight: '浅色',
  themeDark: '深色',
  languageEnglish: 'English',
  languageChinese: '中文',
  newThreadInWorkspace: '在此工作区新建对话',
  noThreads: '暂无会话。',
  noWorkspaceLabel: '未指定工作区',
  newWorkspace: '创建工作区',
  workspaces: '工作区',
  agentStage: '调度台',
  stageNow: '现在',
  stageEmptyRuns: '最近 40 分钟没有任务',
  stageUnavailable: '调度台数据不可用',
  searchWorkspaces: '搜索工作区…',
  clearSearch: '清空搜索',
  toggleSidebar: '侧栏',
  workspace: '工作区',
  permissionReadOnly: '仅可查看',
  permissionWorkspaceWrite: '工作区内修改',
  permissionFull: '完全权限',
  answer: '回答',
  submit: '提交',
  send: '发送',
  answered: '已回答',
  chatSteps: '步',
  chatRetry: '重试',
  chatTurnRunning: '执行中',
  chatStop: '停止',
  chatTurnDone: '已完成',
  chatTurnFailed: '失败',
  chatTurnWaiting: '等待你处理',
  chatTurnElapsed: '用时 {duration}',
  expandAnswer: '展开回答',
  collapseAnswer: '收起回答',
  /* --- 注意力（指示器 / 浮层队列）与 dock（v9 终稿） --- */
  allowOnce: '允许一次',
  expired: '已过期',
  threadNeedYou: '{count} 项等你处理',
  durationSeconds: '{seconds} 秒',
  durationMinutes: '{minutes} 分 {seconds} 秒',
  durationHours: '{hours} 小时 {minutes} 分',
  never: '从未',
  threadActions: '会话操作',
  rename: '重命名',
  archive: '归档',
  delete: '删除',
  deleteThreadTitle: '删除会话',
  deleteThreadBody: '会删除该会话及其消息，无法恢复。',
  threadRenamed: '已重命名',
  threadArchived: '已归档',
  threadDeleted: '已删除',
  messages: '消息',
  statusRunning: '运行中',
  statusWaiting: '等待中',
  statusPaused: '已暂停',
  statusCompleted: '已完成',
  statusFailed: '失败',
  statusReady: '待执行',
  statusQueued: '排队中',
  statusDraft: '草稿',
  statusPending: '待处理',
  statusIdle: '空闲',
  statusOffline: '离线',
  statusActive: '进行中',
  statusPass: '已通过',
  statusFail: '未通过',
  statusBlocked: '受阻',
  statusWaitingOnYou: '待你审批',
  statusWaitingInput: '等待输入',
  statusCancelled: '已取消',
  unknown: '未知',
  errorPrefix: '错误',
  openTask: '打开任务',
  loading: '加载中…',
  hide: '收起',
  show: '展开',
  settingsTitle: '设置',
  settingsBack: '退出设置',
  settingsAppearance: '外观',
  settingsLanguage: '语言',
  settingsSaved: '已保存。',
  settingsModel: '模型',
  settingsGeneral: '通用',
  settingsAgents: 'Agent 接入',
  modelAddProvider: '添加模型提供商',
  modelEdit: '编辑',
  modelConfigure: '配置',
  modelDelete: '删除',
  modelCustom: '自定义',
  modelDefault: '默认',
  modelName: '名称',
  modelProvider: '标识',
  modelModelId: 'Model ID',
  modelBaseUrl: 'Base URL',
  modelApi: 'API',
  modelApiKey: 'API Key',
  modelApiKeySet: '已配置',
  modelApiKeyUnset: '未配置',
  modelClearKey: '清除密钥',
  showSecret: '显示密钥',
  hideSecret: '隐藏密钥',
  modelContextWindow: '上下文',
  modelMaxTokens: '最大 Tokens',
  modelThinking: '思考',
  modelThinkingDefault: '模型默认',
  modelPreset: '预设',
  modelRequired: '请填写必填项。',
  modelSaveFailed: '保存失败',
  modelDeleteTitle: '删除提供商',
  modelDeleteBody: '将移除 {name} 的密钥与模型配置。',
  modelDeleteFailed: '删除失败',
  cancel: '取消',
  close: '关闭',
  evidence: '证据',
  plan: '计划',
  execution: '执行',
  result: '结果',
  approval: '审批',
  commandExit: '退出码 {code}',
  registry: '接入',
  registryScan: '扫描',
  registryScanning: '扫描中…',
  registryNeverScanned: '还没有扫描过',
  registryScannedAt: '扫描于 {time}',
  registryEmpty: '本机没有检测到可接入的 Agent。',
  registryEmptyHint: '只检查内置目录里的 Agent，不会自动安装任何东西。',
  registryCliHint: '目录之外的 harness 用 CLI 注册：',
  registryCliAdd: 'hubagent agent add --name <name> --cmd "<command>"',
  registryAdopt: '接入',
  registryAdopting: '接入中…',
  registryVerify: '验证',
  registryVerifying: '验证中…',
  registryLogin: '登录',
  registryLoggingIn: '登录中…',
  registryRemove: '移除',
  registryDisable: '停用',
  registryEnable: '启用',
  registryDetail: 'Agent 详情',
  registryCommand: '启动命令',
  registrySource: '检测位置',
  registryAllowedWrite: '可写路径',
  registryLastProbe: '上次验证',
  registryMissingRequires: '缺少：{items}',
  registryNotAdoptable: '不可接入',
  registryProblems: '目录问题',
  registryConfirmRemove: '移除 {name}？历史任务记录会保留。',
  registryAdoptedOnline: '{name} 已接入。',
  registryAdoptedAuth: '{name} 需要先登录才能执行任务。',
  registryAdoptedError: '{name} 已保存，但连不上。',
  registryLoginDone: '已登录，正在验证…',
  registryError: '操作失败',
  registryCatalogVersion: '目录 v{version}',
  statusOnline: '在线',
  statusDiscovered: '未验证',
  statusNeedsAuth: '需要登录',
  statusAgentError: '连接失败',
  statusMissing: '未检测到',
  statusDisabled: '已停用',
  duration: '{value}',

  settingsConnections: '跨机连接',
  jobsTitle: '后台任务',
  chatSend: '发送',
  chatWorking: '处理中…',
  chatNewTitle: '新对话',
  chatPickWorkspace: '选择文件夹',
  chatPickWorkspaceFirst: '发送前请先选择一个工作区文件夹。',
  chatPickWorkspaceHint: '先选择一个工作区文件夹',
  chatComposerPlaceholder: '描述任务…',
  chatAnswered: '已回答',
  chatTypeAnswer: '输入回答并发送',
}

const dictionaries: Record<Locale, Record<MessageKey, string>> = {
  'en-US': en,
  'zh-CN': zh,
}

export function isLocale(value: unknown): value is Locale {
  return value === 'en-US' || value === 'zh-CN'
}

export function detectLocale(languages: readonly string[] = []): Locale {
  for (const language of languages) {
    if (language.toLowerCase().startsWith('zh')) return 'zh-CN'
    if (language.toLowerCase().startsWith('en')) return 'en-US'
  }
  return 'en-US'
}

export function translate(
  locale: Locale,
  key: MessageKey,
  params: Readonly<Record<string, string | number>> = {},
): string {
  const template = dictionaries[locale][key] ?? dictionaries['en-US'][key] ?? key
  return template.replace(/\{([^}]+)\}/g, (_, name: string) => String(params[name] ?? `{${name}}`))
}

export function statusKey(status: string): MessageKey {
  switch (status) {
    case 'running':
      return 'statusRunning'
    case 'waiting_approval':
      return 'statusWaitingOnYou'
    case 'waiting_input':
      return 'statusWaitingInput'
    case 'waiting':
      return 'statusWaiting'
    case 'paused':
      return 'statusPaused'
    case 'completed':
    case 'succeeded':
      return 'statusCompleted'
    case 'failed':
    case 'error':
      return 'statusFailed'
    case 'ready':
      return 'statusReady'
    case 'queued':
      return 'statusQueued'
    case 'draft':
      return 'statusDraft'
    case 'pending':
      return 'statusPending'
    case 'idle':
      return 'statusIdle'
    case 'offline':
      return 'statusOffline'
    case 'active':
      return 'statusActive'
    case 'pass':
    case 'passed':
    case 'verified':
      return 'statusPass'
    case 'fail':
      return 'statusFail'
    case 'blocked':
      return 'statusBlocked'
    case 'cancelled':
    case 'canceled':
      return 'statusCancelled'
    default:
      return 'unknown'
  }
}

/**
 * Agent 注册表的状态（`online` / `needs_auth` / `error` / `missing` / `disabled` / 其它）。
 *
 * 它与任务状态**不是一套值域**：例如 `error` 在任务里是「失败」，在 Agent 里是「连不上」。
 * 所以不能拿 `statusKey` 兵分二路，而是在这里收口，注册页与会话里的「可派给」共用。
 */
export function agentStatusKey(status: string): MessageKey {
  if (status === 'online') return 'statusOnline'
  if (status === 'needs_auth') return 'statusNeedsAuth'
  if (status === 'error') return 'statusAgentError'
  if (status === 'missing') return 'statusMissing'
  if (status === 'disabled') return 'statusDisabled'
  /* 没验证过（discovered 等）就是「未验证」，不要显示成「未知」。 */
  return 'statusDiscovered'
}

export function formatDateTime(locale: Locale, iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return new Intl.DateTimeFormat(locale, {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(date)
}

export function formatRelativeTime(locale: Locale, iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  const deltaSeconds = Math.round((date.getTime() - Date.now()) / 1000)
  const formatter = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' })
  const abs = Math.abs(deltaSeconds)
  if (abs < 60) return formatter.format(deltaSeconds, 'second')
  if (abs < 3600) return formatter.format(Math.round(deltaSeconds / 60), 'minute')
  if (abs < 86_400) return formatter.format(Math.round(deltaSeconds / 3600), 'hour')
  return formatter.format(Math.round(deltaSeconds / 86_400), 'day')
}

export const messageKeys = Object.keys(en) as MessageKey[]
