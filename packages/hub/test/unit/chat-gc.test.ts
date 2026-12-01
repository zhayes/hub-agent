import { afterEach, describe, expect, it } from 'vitest'
import { asChatThreadId } from '../../src/domain/ids'
import { type Db, openDatabase } from '../../src/storage/db'
import { migrate } from '../../src/storage/migrate'
import {
  appendChatMessage,
  countChatProgressBefore,
  createChatThread,
  listChatMessages,
  pruneChatProgress,
} from '../../src/storage/queries/chat'

/**
 * 过程行回收：是谁的能删、谁的一行都不能动。
 *
 * 完整过程在 `~/.hubagent/transcripts/`（`evidence.transcriptRef`），
 * 对话面只留摘要，所以工具 / 思考 / 输出可以按时间淘汰；
 * 结论、授权、澄清、用户消息是记录本身，删了就真没了。
 */

const dbs: Db[] = []

afterEach(() => {
  for (const db of dbs.splice(0)) db.close()
})

const OLD = '2020-01-01T00:00:00.000Z'
const CUTOFF = '2021-01-01T00:00:00.000Z'

function setup() {
  const db = openDatabase(':memory:')
  migrate(db)
  dbs.push(db)
  const thread = createChatThread(db, { title: 'gc' })
  const threadId = asChatThreadId(thread.id)
  const add = (
    stage: string | undefined,
    input: { kind?: 'progress' | 'text' | 'approval' | 'result'; content?: string } = {},
  ): void => {
    appendChatMessage(db, {
      threadId,
      role: 'assistant',
      kind: input.kind ?? 'progress',
      content: input.content ?? 'x',
      ...(stage === undefined ? {} : { stage: stage as never }),
    })
  }
  return { db, threadId, add }
}

describe('pruneChatProgress', () => {
  it('只删 tool / thought / output，跳过回合骨架与结论', () => {
    const { db, threadId, add } = setup()
    add('tool')
    add('thought')
    add('output')
    add('completed')
    add('failed')
    add('planned')
    add(undefined, { kind: 'text', content: '结论' })
    add(undefined, { kind: 'approval', content: '等待授权' })
    db.prepare('UPDATE chat_messages SET created_at = ?').run(OLD)

    expect(countChatProgressBefore(db, CUTOFF)).toBe(3)
    expect(pruneChatProgress(db, { before: CUTOFF })).toBe(3)

    const left = listChatMessages(db, threadId)
    expect(left.map((message) => message.stage ?? message.kind)).toEqual([
      'completed',
      'failed',
      'planned',
      'text',
      'approval',
    ])
  })

  it('不碰截止时间之后的行', () => {
    const { db, threadId, add } = setup()
    add('tool')
    db.prepare('UPDATE chat_messages SET created_at = ?').run(OLD)
    add('tool')

    expect(pruneChatProgress(db, { before: CUTOFF })).toBe(1)
    expect(listChatMessages(db, threadId)).toHaveLength(1)
  })

  it('给了 threadId 就只清那个会话', () => {
    const { db, threadId, add } = setup()
    const other = createChatThread(db, { title: 'other' })
    const otherId = asChatThreadId(other.id)
    appendChatMessage(db, {
      threadId: otherId,
      role: 'assistant',
      kind: 'progress',
      content: '其他会话的工具行',
      stage: 'tool',
    })
    add('tool')
    db.prepare('UPDATE chat_messages SET created_at = ?').run(OLD)

    expect(pruneChatProgress(db, { before: CUTOFF, threadId })).toBe(1)
    expect(listChatMessages(db, threadId)).toHaveLength(0)
    expect(listChatMessages(db, otherId)).toHaveLength(1)
  })

  it('dry-run 的计数与实际删除一致', () => {
    const { db, add } = setup()
    add('tool')
    add('thought')
    db.prepare('UPDATE chat_messages SET created_at = ?').run(OLD)

    const counted = countChatProgressBefore(db, CUTOFF)
    expect(counted).toBe(2)
    expect(pruneChatProgress(db, { before: CUTOFF })).toBe(counted)
  })
})
