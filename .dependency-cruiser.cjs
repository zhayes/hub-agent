/**
 * 架构边界规则（ARCHITECTURE §3.1）。
 *
 * 这里只表达「谁不能依赖谁」。R7（禁止 barrel 文件）无法用依赖规则表达，
 * 由 test/arch/no-barrel.test.ts 直接断言文件是否存在。
 *
 * runs-first 后的分层：agent / runs / tools / policy / chat / storage / shared /
 * verify / workspace / sandbox / interfaces。
 */
/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: 'R2-brain-no-io',
      comment: 'brain 不得 import agent / storage / runs / tools / chat（只能拿注入的工具与配置）',
      severity: 'error',
      from: { path: '^packages/hub/src/brain/' },
      to: { path: '^packages/hub/src/(agent|storage|runs|tools|chat)/' },
    },
    {
      name: 'R5-http-readonly-storage',
      comment: 'interfaces/http 可只读查询，但不得 import 写入模块',
      severity: 'error',
      from: { path: '^packages/hub/src/interfaces/http/' },
      to: { path: '^packages/hub/src/storage/write' },
    },
    {
      name: 'R6-shared-is-leaf',
      comment: 'shared 不得 import 任何业务层',
      severity: 'error',
      from: { path: '^packages/hub/src/shared/' },
      to: {
        path: '^packages/hub/src/(agent|brain|runs|tools|policy|chat|jobs|storage|interfaces|verify|workspace|sandbox|seed)/',
      },
    },
    {
      name: 'R8-child-process-only-in-host-and-sandbox',
      comment: '只有 agent/host 与 sandbox 可以直接使用 node:child_process（所有子进程都经隔离层）',
      severity: 'error',
      from: { path: '^packages/hub/src/', pathNot: '^packages/hub/src/(agent/host|sandbox)/' },
      to: { path: '^(node:)?child_process$' },
    },
    {
      name: 'R9-agent-host-no-storage',
      comment: 'AgentHost 不得接触 storage（拒绝启动不写记录）',
      severity: 'error',
      from: { path: '^packages/hub/src/agent/host/' },
      to: { path: '^packages/hub/src/storage/' },
    },
    {
      name: 'R10-runs-no-upper',
      comment: 'runs 是执行事实层，不得 import tools / chat / interfaces（不反向依赖）',
      severity: 'error',
      from: { path: '^packages/hub/src/runs/' },
      to: { path: '^packages/hub/src/(tools|chat|interfaces|jobs)/' },
    },
    {
      name: 'R11-storage-no-upper',
      comment: 'storage 不得 import tools / interfaces / runs / agent',
      severity: 'error',
      from: { path: '^packages/hub/src/storage/' },
      to: { path: '^packages/hub/src/(tools|interfaces|runs|agent)/' },
    },
    {
      name: 'R12-tools-no-ui',
      comment: 'tools 不得 import chat / interfaces（聊天写入通过注入的门面）',
      severity: 'error',
      from: { path: '^packages/hub/src/tools/' },
      to: { path: '^packages/hub/src/(chat|interfaces)/' },
    },
    {
      name: 'R13-chat-no-interfaces',
      comment: 'chat 不得 import interfaces（HTTP/CLI 反过来依赖 chat）',
      severity: 'error',
      from: { path: '^packages/hub/src/chat/' },
      to: { path: '^packages/hub/src/interfaces/' },
    },
    {
      name: 'R14-a2a-no-upper',
      comment: 'a2a 是 wire 适配层：不得 import tools / chat / jobs / interfaces / brain',
      severity: 'error',
      from: { path: '^packages/hub/src/a2a/' },
      to: { path: '^packages/hub/src/(tools|chat|jobs|interfaces|brain)/' },
    },
    {
      name: 'R15-runs-no-a2a-transport',
      comment:
        'runs 只能引 a2a/state 这个无依赖纯映射；不得直接依赖出站客户端/入站监听（防止层间循环）',
      severity: 'error',
      from: { path: '^packages/hub/src/runs/' },
      to: {
        path: '^packages/hub/src/a2a/(client|server|transport|ingest|peers|connections|task-store|mtls|card|runtime|fingerprint)\\.ts$',
      },
    },
    {
      name: 'R16-tools-no-a2a',
      comment: 'tools 只通过 runs 的执行器接口工作，不直接引 a2a（跨机细节留在 a2a）',
      severity: 'error',
      from: { path: '^packages/hub/src/tools/' },
      to: { path: '^packages/hub/src/a2a/' },
    },
  ],
  options: {
    doNotFollow: { path: 'node_modules' },
    exclude: { path: 'node_modules|\\.test\\.ts$' },
    parser: 'swc',
    reporterOptions: {
      dot: { collapsePattern: 'node_modules/[^/]+' },
    },
  },
}
