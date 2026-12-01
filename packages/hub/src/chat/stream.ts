/**
 * 会话 SSE：`message` / `message.update` / `status`。
 *
 * 客户端带 `seq` 游标重连即可续传；原地更新（流式/工具状态）用 `updated_at`
 * 水位线推送，避免每次重发整页。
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
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder()
  return new ReadableStream({
    start(controller) {
      let closed = false
      let lastStatus = ''
      let cursor = afterSeq
      let updateCursor = ''

      const send = (event: string, data: unknown, id?: number): void => {
        const frame = `${id === undefined ? '' : `id: ${id}\n`}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
        controller.enqueue(encoder.encode(frame))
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
        closed = true
        clearInterval(timer)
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
        if (thread.status !== 'active') close()
      }
      const timer = setInterval(tick, POLL_MS)
      tick()
    },
  })
}
