import { createRouter, type RouteDefinition } from '@solidjs/router'
import { DevUiView } from '../dev/DevUiView'
import { AgentsRoute } from '../routes/AgentsRoute'
import { ChatRoute } from '../routes/ChatRoute'
import { JobsRoute } from '../routes/JobsRoute'
import { NotFoundRoute } from '../routes/NotFoundRoute'
import { RegistryRoute } from '../routes/RegistryRoute'
import { SettingsRoute } from '../routes/SettingsRoute'
import { AppLayout } from './AppLayout'

/**
 * 路由拓扑（runs-first）。
 *
 * tasks / approvals 是任务状态机的产物，已随 Step 1 删除；运行详情由会话里的
 * 工具卡与 `/api/v1/runs/:id` 承载，不再有独立任务页。
 */
const routes: RouteDefinition[] = [
  {
    path: '/',
    component: AppLayout,
    children: [
      { path: '/', component: ChatRoute },
      { path: '/chat', component: ChatRoute },
      { path: '/chat/:id', component: ChatRoute },
      { path: '/jobs', component: JobsRoute },
      { path: '/agents', component: AgentsRoute },
      { path: '/registry', component: RegistryRoute },
      { path: '/settings', component: SettingsRoute },
      { path: '/settings/:section', component: SettingsRoute },
      { path: '*404', component: NotFoundRoute },
    ],
  },
]

// Dev-only gallery. The compile-time flag keeps it out of the production graph.
if (import.meta.env.DEV) {
  routes.unshift({ path: '/dev/ui', component: DevUiView })
}

export const Router = createRouter({ routes })
