import { afterEach, describe, expect, it } from 'vitest'
import { createThreadStream } from '../../src/chat/stream'
import { createJob, isJobRunningForThread, updateJob } from '../../src/jobs/store'
import { type Db, openDatabase } from '../../src/storage/db'
import { migrate } from '../../src/storage/migrate'
import {
  appendChatMessage,
  createChatThread,
  updateChatThread,
} from '../../src/storage/queries/chat'
import { ensureProject } from '../../src/workspace/project'

const dbs: Db[] = []

afterEach(() => {
  while (dbs.length > 0) dbs.pop()?.close()
})

function database(): Db {
  const db = openDatabase(':memory:')
  migrate(db)
  dbs.push(db)
  return db
}

describe('会话 SSE', () => {
  it('客户端取消后定时器不再 enqueue（不会 ERR_INVALID_STATE 崩进程）', async () => {
    const db = database()
    const thread = createChatThread(db, { title: 't', worktree: '/tmp' })
    updateChatThread(db, thread.id, { status: 'active' })
    appendChatMessage(db, {
      threadId: thread.id,
      role: 'user',
      kind: 'text',
      content: 'hi',
      turnSeq: 1,
      finalize: true,
    })

    const reader = createThreadStream(db, thread.id, undefined).getReader()
    await reader.read()
    await reader.cancel()

    /* 跨过至少一个轮询周期：旧实现会在这里往已关闭的 controller 里 enqueue。 */
    await new Promise((resolve) => setTimeout(resolve, 500))
  })

  it('线程离开 active 时推 status 并关流', async () => {
    const db = database()
    const thread = createChatThread(db, { title: 't', worktree: '/tmp' })
    updateChatThread(db, thread.id, { status: 'active' })
    appendChatMessage(db, {
      threadId: thread.id,
      role: 'user',
      kind: 'text',
      content: 'hi',
      turnSeq: 1,
      finalize: true,
    })
    const reader = createThreadStream(db, thread.id, undefined).getReader()

    /* 线程结束（completed）后，下一 tick 推 status 并 close。 */
    updateChatThread(db, thread.id, { status: 'completed' })

    let buffer = ''
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      buffer += new TextDecoder().decode(chunk.value)
      if (buffer.includes('"status":"completed"') || buffer.includes('completed')) break
    }
    expect(buffer).toContain('completed')
  })

  it('后台 job 还在跑时，回合收尾也不关流；job 停下才关', async () => {
    const db = database()
    const thread = createChatThread(db, { title: 't', worktree: '/tmp' })
    /* tick 之间 thread 会被写成 completed（runTurn 收尾），但 job 还在推它。 */
    const project = ensureProject(db, '/tmp')
    const job = createJob(db, { prompt: 'long task', projectId: project.id, threadId: thread.id })
    updateChatThread(db, thread.id, { status: 'completed' })

    const reader = createThreadStream(db, thread.id, undefined, () =>
      isJobRunningForThread(db, thread.id),
    ).getReader()

    /* 先收到 status（说明流开着），且不是 done。 */
    const first = await reader.read()
    expect(first.done).toBe(false)
    expect(new TextDecoder().decode(first.value)).toContain('completed')

    /* 再过一个轮询周期：旧实现这里已经 close 了。 */
    const stillOpen = await Promise.race([
      reader.read().then(() => false),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(true), 600)),
    ])
    expect(stillOpen).toBe(true)

    /* job 结束：下一次 tick 关流。 */
    updateJob(db, job.id, { status: 'done' })
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
    }
  })
})
