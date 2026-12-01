/**
 * 批处理通知总线（进程内）。
 *
 * 只负责把 job 状态变化推给订阅者（HTTP `/api/v1/jobs/stream`）。
 * 徽标/未读数由前端在 Step 5 接；这里不持久化事件（job 表本身就是事实）。
 */
import type { JobRecord } from './types'

export interface JobEvent {
  type: 'job.update'
  job: JobRecord
}

export interface JobNotifier {
  emit(job: JobRecord): void
  subscribe(listener: (event: JobEvent) => void): () => void
}

export function createJobNotifier(): JobNotifier {
  const listeners = new Set<(event: JobEvent) => void>()
  return {
    emit(job) {
      for (const listener of [...listeners]) {
        try {
          listener({ type: 'job.update', job })
        } catch {
          // 单个订阅者出错不影响其它订阅者
        }
      }
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}
