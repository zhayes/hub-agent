/**
 * 会话 SSE：`message` / `message.update` / `status`。
 *
 * 帧格式（契约，改任一边必须同步）：
 *   - `message`：data 是**消息本体**（`id:` 为该消息的 `seq`，可做 Last-Event-ID 续传）；
 *   - `message.update`：data 也是消息本体（同一行被就地更新后重发）；
 *   - `status`：data 是 `{ status }`。
 *
 * 历史坑：前端曾按 `{ message }` 解 `message` 帧，导致新建消息全部被当坏帧丢掉
 * （用户刚发的那条不会出现，因为它在就地更新里永远不出现）。e2e mock 当时也按错形状写，
 * 所以测试是绿的、线上是坏的。
 *
 * 客户端带 `seq` 游标重连即可续传；原地更新（流式/工具状态）用 `updated_at`
 * 水位线推送，避免每次重发整页。
 *
 * 生命周期：客户端断开时浏览器会 `cancel()` 这个流；必须同步清掉轮询定时器，
 * 否则下一次 tick 会往已关闭的 controller 里 `enqueue`（`ERR_INVALID_STATE`），
 * 直接把 daemon 打崩。`send` 也做兜底：不把“对端已走”变成进程级异常。
 *
 * 关流条件：线程不再是 `active` **且** 没有还在跑的 job。
 * 后台 job 的回合每 tick 都会收尾（`runTurn` 写 `completed`），但 run 的思考/工具是在
 * 两次 tick 之间落库的：只看线程状态会在这个空窗里把流关掉，看着会话的人就丢了后续消息。
 */
import type { Db } from '../storage/db'
import {
  getChatThread,
  listChatMessagesAfter,
  listChatMessagesUpdatedAfter,
  maxChatUpdatedAt,
} from '../storage/queries/chat'

const POLL_MS = 400
const BATCH = 100

export function createThreadStream(
  db: Db,
  threadId: string,
  afterSeq: number | undefined,
  /** 这条会话仍被后台 job 推动时为真。 */
  jobRunning?: () => boolean,
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder()
  let shutdown: (() => void) | undefined
  return new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false
      let lastStatus = ''
      let cursor = afterSeq
      let updateCursor = ''
      let timer: ReturnType<typeof setInterval> | undefined

      const stop = (): void => {
        if (closed) return
        closed = true
        if (timer !== undefined) clearInterval(timer)
        timer = undefined
      }
      const send = (event: string, data: unknown, id?: number): void => {
        if (closed) return
        const frame = `${id === undefined ? '' : `id: ${id}\n`}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
        try {
          controller.enqueue(encoder.encode(frame))
        } catch {
          /* 对端已断开 / 流已关闭：静默收尾，绝不让定时器把进程打崩。 */
          stop()
        }
      }
      const flushBacklog = (): void => {
        for (;;) {
          const batch = listChatMessagesAfter(db, threadId, cursor, BATCH)
          for (const entry of batch) {
            send('message', entry.message, entry.seq)
            cursor = entry.seq
            const stamp = entry.message.updatedAt
            if (stamp > updateCursor) updateCursor = stamp
          }
          if (batch.length < BATCH) return
        }
      }
      const close = (): void => {
        if (closed) return
        stop()
        try {
          controller.close()
        } catch {
          // already closed
        }
      }
      const tick = (): void => {
        if (closed) return
        if (updateCursor === '') updateCursor = maxChatUpdatedAt(db, threadId) ?? ''
        flushBacklog()
        if (updateCursor !== '') {
          for (const message of listChatMessagesUpdatedAfter(db, threadId, updateCursor, BATCH)) {
            const stamp = message.updatedAt
            if (stamp > updateCursor) updateCursor = stamp
            send('message.update', message)
          }
        }
        const thread = getChatThread(db, threadId)
        if (thread === undefined) {
          close()
          return
        }
        if (thread.status !== lastStatus) {
          lastStatus = thread.status
          send('status', { status: thread.status })
        }
        if (thread.status !== 'active' && !(jobRunning?.() ?? false)) close()
      }

      timer = setInterval(tick, POLL_MS)
      shutdown = stop
      tick()
    },
    cancel() {
      /* 客户端断开（EventSource.close / 页面卸载 / reader.cancel）。 */
      shutdown?.()
    },
  })
}
