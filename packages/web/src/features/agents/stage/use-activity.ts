import { createSignal, onSettled } from 'solid-js'
import { type AgentActivityResponse, api } from '../../../shared/api'

/**
 * 调度台数据订阅：轮询 `GET /api/v1/agents/activity`。
 *
 * 控制台没有可用的全局事件流（`/api/v1/events/stream` 已不存在），所以这里不做
 * 本地状态推断，只按固定节奏重读服务端事实；页面隐藏时停表，回到前台立刻补一次。
 */

export type ActivityConnection = 'live' | 'offline'

export interface ActivityStore {
  data: () => AgentActivityResponse | undefined
  error: () => string
  connection: () => ActivityConnection
  refresh: () => void
}

const POLL_MS = 5_000

export function createActivityStore(): ActivityStore {
  const [data, setData] = createSignal<AgentActivityResponse>()
  const [error, setError] = createSignal('')
  const [connection, setConnection] = createSignal<ActivityConnection>('offline')

  let timer: number | undefined
  let disposed = false
  let inFlight = false

  const load = async (): Promise<void> => {
    if (disposed || inFlight) return
    inFlight = true
    try {
      const result = await api.activity()
      if (disposed) return
      setData(result)
      setError('')
      setConnection('live')
    } catch (cause) {
      if (disposed) return
      setError(cause instanceof Error ? cause.message : String(cause))
      setConnection('offline')
    } finally {
      inFlight = false
    }
  }

  const stop = (): void => {
    if (timer !== undefined) {
      window.clearInterval(timer)
      timer = undefined
    }
  }

  const start = (): void => {
    stop()
    void load()
    timer = window.setInterval(() => void load(), POLL_MS)
  }

  onSettled(() => {
    const onVisibility = (): void => {
      if (document.hidden) stop()
      else start()
    }
    document.addEventListener('visibilitychange', onVisibility)
    start()

    return () => {
      disposed = true
      stop()
      document.removeEventListener('visibilitychange', onVisibility)
    }
  })

  return { data, error, connection, refresh: () => void load() }
}
