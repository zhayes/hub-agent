import type { SessionUpdate } from '@agentclientprotocol/sdk'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AcpExecutionEvent } from '../../src/agent/acp/event'
import { createAgentFolding } from '../../src/tools/fold'
import type { ChatWriter } from '../../src/tools/types'

interface Row {
  id: string
  runId?: string
  kind: string
  content: string
  finalized: boolean
}

function recorder(): { writer: ChatWriter; rows: Row[] } {
  const rows: Row[] = []
  let seq = 0
  const writer: ChatWriter = {
    open: (input) => {
      const id = `m${++seq}`
      rows.push({
        id,
        kind: input.kind,
        content: input.content,
        finalized: false,
        ...(input.runId === undefined ? {} : { runId: input.runId }),
      })
      return id
    },
    update: (id, patch) => {
      const row = rows.find((item) => item.id === id)
      if (row !== undefined && patch.content !== undefined) row.content = patch.content
    },
    finalize: (id, patch) => {
      const row = rows.find((item) => item.id === id)
      if (row === undefined) return
      if (patch?.content !== undefined) row.content = patch.content
      row.finalized = true
    },
  }
  return { writer, rows }
}

function raw(value: Record<string, unknown>): SessionUpdate {
  return value as unknown as SessionUpdate
}

const heartbeat: AcpExecutionEvent = {
  kind: 'session.info',
  raw: raw({ sessionUpdate: 'session_info_update' }),
}

describe('Agent 折叠：只剩心跳时的停滞提示', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('心跳不重置等待，90s 后给一条可见提示', () => {
    vi.useFakeTimers()
    const { writer, rows } = recorder()
    const folding = createAgentFolding({ writer, runId: 'run-1', agentName: 'codex' })

    /* 每 15s 一次心跳，共 90s：正是 codex 卡在重试时的真实形态。 */
    for (let i = 0; i < 6; i += 1) {
      folding.onEvent(heartbeat)
      vi.advanceTimersByTime(15_000)
    }

    expect(rows).toHaveLength(1)
    expect(rows[0]?.kind).toBe('notice')
    expect(rows[0]?.content).toContain('没有实质进展')
    expect(rows[0]?.finalized).toBe(false)
    folding.dispose()
  })

  it('没有心跳也不产出多余行；命令清单不建行', () => {
    vi.useFakeTimers()
    const { writer, rows } = recorder()
    const folding = createAgentFolding({ writer, runId: 'run-1', agentName: 'codex' })

    folding.onEvent({
      kind: 'session.commands',
      count: 6,
      raw: raw({ sessionUpdate: 'available_commands_update', availableCommands: [] }),
    })
    vi.advanceTimersByTime(15_000)
    expect(rows).toHaveLength(0)
    folding.dispose()
  })

  it('恢复实质进展后提示收口（不继续涨时间）', () => {
    vi.useFakeTimers()
    const { writer, rows } = recorder()
    const folding = createAgentFolding({ writer, runId: 'run-1', agentName: 'codex' })

    for (let i = 0; i < 8; i += 1) {
      folding.onEvent(heartbeat)
      vi.advanceTimersByTime(15_000)
    }
    const notice = rows.find((row) => row.kind === 'notice')
    expect(notice?.finalized).toBe(false)

    folding.onEvent({
      kind: 'tool.call',
      toolCallId: 'c-1',
      title: 'Read promo/index.html',
      raw: raw({ sessionUpdate: 'tool_call', toolCallId: 'c-1', title: 'Read promo/index.html' }),
    })

    expect(notice?.finalized).toBe(true)
    const noticesAfter = rows.filter((row) => row.kind === 'notice')
    expect(noticesAfter).toHaveLength(1)

    /* 之后再静默也不会新建第二条：时间从这次实质进展重新算。 */
    vi.advanceTimersByTime(60_000)
    expect(rows.filter((row) => row.kind === 'notice')).toHaveLength(1)
    folding.dispose()
  })
})
