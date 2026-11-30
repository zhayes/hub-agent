/**
 * 设置页的「返回」落点。
 *
 * 设置现在是**真路由**（ADR 0039），浏览器后退天然可用；这里只记一个兜底目标，
 * 供「深链直接进入设置」时使用——那时没有站内历史可退，不能让后退把用户带出应用。
 *
 * 不记 `/settings/*` 与 `/registry`：前者会把返回变成原地打转，后者是一跳别名
 * （`/registry` → `/settings/agents`），记下来就成了环。
 */
let returnPath = '/chat'

export function rememberSettingsReturnPath(path: string): void {
  if (path.startsWith('/settings') || path === '/registry') return
  returnPath = path
}

export function settingsReturnPath(): string {
  return returnPath
}
