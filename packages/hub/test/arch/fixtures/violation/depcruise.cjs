/**
 * 有意违规的 fixture：runs 反向依赖 tools（真实规则里的 R10）。
 * 只用于证明依赖规则真的会让检查失败，不参与构建。
 */
/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: 'R10-runs-no-upper',
      severity: 'error',
      from: { path: '^src/runs/' },
      to: { path: '^src/tools/' },
    },
  ],
  options: {
    doNotFollow: { path: 'node_modules' },
  },
}
