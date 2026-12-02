import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { addAgent } from '../../src/agent/registry'
import type { ChatMessage } from '../../src/chat/types'
import type { RunExecutor, StartRunInput } from '../../src/runs/executor'
import { createRun } from '../../src/runs/ledger'
import { getRun } from '../../src/runs/store'
import type { SandboxProvider } from '../../src/sandbox/types'
import { type Db, openDatabase } from '../../src/storage/db'
import { migrate } from '../../src/storage/migrate'
import {
  appendChatMessage,
  createChatThread,
  finalizeChatMessage,
  listChatMessages,
  updateChatMessage,
} from '../../src/storage/queries/chat'
import { createAgentStartTool } from '../../src/tools/agent-start'
import type { ChatWriter, ToolContext } from '../../src/tools/types'

/**
 * 回归：`agent_start` 先落工具卡、后建 run。
 *
 * 卡片一旦带 `run_id` 就会触发外键 `chat_messages.run_id → runs.id`——
 * run 行还没建时直接 "FOREIGN KEY constraint failed"（真实会话
 * `01M8T7ZH1GBV7YDGJ3A2CRV6Q6` 就是卡在这一点，所有派活都失败）。
 *
 * 之前的测试用假 writer（`open: () => 'card'`），根本没碰库，所以漏了。
 * 这里用**真实的 appendChatMessage / updateChatMessage**，并让 executors 真的
 * `createRun`，把整条写库链路跑通。
 */

const dirs: string[] = []
const dbs: Db[] = []

afterEach(() => {
  while (dbs.length > 0) dbs.pop()?.close()
  while (dirs.length > 0) {
    const dir = dirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

const provider: SandboxProvider = {
  describe: () => ({ kind: 'srt', platform: process.platform, ready: true, detail: 'test' }),
  wrap: async () => {
    throw new Error('sandbox not used in fk regression tests')
  },
  dispose: async () => undefined,
}

/** 与 `chat/turn.ts` 里的 writer 同口径：真实写库。 */
function dbWriter(db: Db, threadId: string, turnSeq: number): ChatWriter {
  return {
    open: (message) =>
      appendChatMessage(db, {
        threadId,
        role: 'assistant',
        kind: message.kind,
        content: message.content,
        turnSeq,
        ...(message.runId === undefined ? {} : { runId: message.runId }),
        ...(message.agentName === undefined ? {} : { agentName: message.agentName }),
        ...(message.detail === undefined ? {} : { detail: message.detail }),
        ...(message.status === undefined
          ? {}
          : { status: message.status as ChatMessage['status'] }),
      }).id,
    update: (id, patch) => {
      updateChatMessage(db, id, {
        ...(patch.content === undefined ? {} : { content: patch.content }),
        ...(patch.detail === undefined ? {} : { detail: patch.detail }),
        ...(patch.status === undefined ? {} : { status: patch.status as ChatMessage['status'] }),
        ...(patch.runId === undefined ? {} : { runId: patch.runId }),
      })
    },
    finalize: (id, patch) => {
      finalizeChatMessage(db, id, {
        ...(patch?.content === undefined ? {} : { content: patch.content }),
        ...(patch?.detail === undefined ? {} : { detail: patch.detail }),
        ...(patch?.status === undefined ? {} : { status: patch.status as ChatMessage['status'] }),
      })
    },
  }
}

/** 只有 `executor.start` 才真正建 run——与 LocalRunExecutor 的时序一致。 */
function executor(db: Db): RunExecutor {
  return {
    isActive: () => false,
    start: async (input: StartRunInput) => {
      const runId = input.runId as string
      createRun(db, {
        id: runId,
        threadId: input.threadId,
        agentId: input.agent.id,
        cwd: input.cwd,
        permissionMode: input.permissionMode,
        idempotencyKey: input.idempotencyKey ?? `${input.threadId}:${runId}`,
      })
      return { runId, cwd: input.cwd }
    },
    wait: async (runId: string) => ({ runId, ok: true, status: 'succeeded' as const }),
    cancel: async () => true,
    cancelThread: async () => 0,
    setModel: async () => undefined,
    dispose: async () => undefined,
  }
}

function context(): { db: Db; ctx: ToolContext; threadId: string } {
  const cwd = mkdtempSync(join(tmpdir(), 'hub-fk-'))
  dirs.push(cwd)
  const db = openDatabase(':memory:') // foreign_keys = ON
  migrate(db)
  dbs.push(db)
  const agent = addAgent(db, { name: 'dsh', command: 'dsh-acp' })
  const thread = createChatThread(db, { title: 'fk', worktree: cwd })
  const ctx: ToolContext = {
    db,
    provider,
    executor: executor(db),
    threadId: thread.id,
    turnSeq: 1,
    worktree: cwd,
    permissionMode: 'workspace-write',
    allowedAgents: [agent.name],
    clientVersion: 'test',
    home: cwd,
    writer: dbWriter(db, thread.id, 1),
    askUser: async () => '',
  }
  return { db, ctx, threadId: thread.id }
}

function textOf(result: unknown): string {
  const content = (result as { content: Array<{ text: string }> }).content
  return content[0]?.text ?? ''
}

describe('agent_start 的写库时序（外键回归）', () => {
  it('卡片先于 run 落库时不违反 chat_messages.run_id 外键', async () => {
    const { ctx } = context()
    const tool = createAgentStartTool(ctx)
    const execute = tool.execute as unknown as (id: string, input: unknown) => Promise<unknown>

    const result = await execute('call', { agent: 'dsh', prompt: '回复 ok' })
    /* 让 `void wait().then(finalize)` 落地。 */
    await new Promise((resolve) => setTimeout(resolve, 0))

    const payload = JSON.parse(textOf(result)) as { ok?: boolean; runId?: string }
    expect(payload.ok).toBe(true)
    expect(payload.runId).toBeTypeOf('string')

    /* run 确实建了，卡片也补上了关联。 */
    expect(getRun(ctx.db, payload.runId as string)).toBeDefined()
    const card = listChatMessages(ctx.db, ctx.threadId).find((m) => m.kind === 'tool')
    expect(card?.runId).toBe(payload.runId)
  })
})
