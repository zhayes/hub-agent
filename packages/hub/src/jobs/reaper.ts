/**
 * 启动恢复（reaper）：
 *   1. 遗留 `starting`/`running` 的 run → `interrupted`（终态），并释放租约；
 *   2. 遗留「流中」消息定稿（文本补时间戳、工具置 error）；
 *   3. 清空 jobs 的 tick 占位（上个进程已死）。
 *
 * `jobs.status='running'` 保留，下次 tick 继续（幂等键保证不重复副作用）。
 */
import { markInterrupted } from '../runs/ledger'
import type { Db } from '../storage/db'
import { sweepUnfinalizedMessages } from '../storage/queries/chat'

export interface RecoveryReport {
  interruptedRuns: number
  sweptMessages: number
  releasedClaims: number
  /** 启动时把残留 `active` 会话收敛为 completed（进程内的回合并未存活）。 */
  resetThreads: number
}

export function recoverJobs(db: Db, now: string = new Date().toISOString()): RecoveryReport {
  const interrupted = markInterrupted(db, now)
  const swept = sweepUnfinalizedMessages(db, now)
  const claims = db.prepare('UPDATE jobs SET tick_owner = NULL WHERE tick_owner IS NOT NULL').run()
  /* 上个进程里正在跑的回合已经不存在：不能把会话留在 active（否则刷新后一直 loading）。 */
  const threads = db
    .prepare("UPDATE chat_threads SET status = 'completed', updated_at = ? WHERE status = 'active'")
    .run(now)
  return {
    interruptedRuns: interrupted.length,
    sweptMessages: swept,
    releasedClaims: Number(claims.changes),
    resetThreads: Number(threads.changes),
  }
}
