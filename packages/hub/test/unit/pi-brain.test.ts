import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import type { TSchema } from 'typebox'
import { describe, expect, it } from 'vitest'
import { createBrainFromEnv } from '../../src/brain/create-brain'
import { PiBrain } from '../../src/brain/pi/pi-brain'
import type { CreatePiSessionInput, PiSession, PiSessionFactory } from '../../src/brain/pi/session'
import type { BrainTurnInput } from '../../src/brain/types'

function tool(name: string): ToolDefinition<TSchema, unknown> {
  return {
    name,
    label: name,
    description: name,
    parameters: {} as TSchema,
    execute: async () => ({ content: [], details: {} }),
  }
}

function turn(): BrainTurnInput {
  return {
    systemPrompt: '你是 HubAgent',
    userPrompt: '把任务派给 dsh',
    tools: [tool('agent_start'), tool('agent_wait')],
    cwd: '/tmp/work',
  }
}

async function waitFor(check: () => boolean, timeoutMs = 1_000): Promise<void> {
  const started = Date.now()
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitFor 超时')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

class FakeFactory implements PiSessionFactory {
  inputs: CreatePiSessionInput[] = []
  prompts: string[] = []
  disposed = 0
  aborts = 0
  hang = false
  text = '好的，已派活'
  fail: Error | undefined
  deltas: Array<{ kind: 'text' | 'thinking'; text: string }> = []

  async create(input: CreatePiSessionInput): Promise<PiSession> {
    this.inputs.push(input)
    let listener: ((delta: { kind: 'text' | 'thinking'; text: string }) => void) | undefined
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    return {
      prompt: async (value) => {
        this.prompts.push(value)
        for (const delta of this.deltas) listener?.(delta)
        if (this.hang) {
          await gate
          throw new Error('aborted')
        }
        if (this.fail !== undefined) throw this.fail
      },
      getLastAssistantText: () => this.text,
      abort: async () => {
        this.aborts += 1
        release?.()
      },
      subscribe: (next) => {
        listener = next
        return () => {
          listener = undefined
        }
      },
      dispose: () => {
        this.disposed += 1
      },
    }
  }
}

describe('PiBrain：带真工具跑一轮', () => {
  it('把 systemPrompt / 工具 / cwd 交给 session，返回最终文本并 dispose', async () => {
    const factory = new FakeFactory()
    const brain = new PiBrain({ factory })
    const result = await brain.run(turn())

    expect(result.text).toBe('好的，已派活')
    expect(factory.inputs[0]?.cwd).toBe('/tmp/work')
    expect(factory.inputs[0]?.systemPrompt).toContain('HubAgent')
    expect(factory.inputs[0]?.tools?.map((item) => item.name)).toEqual([
      'agent_start',
      'agent_wait',
    ])
    expect(factory.prompts[0]).toContain('把任务派给 dsh')
    expect(factory.disposed).toBe(1)
  })

  it('把 text/thinking 增量转给 sink，并在结束时退订', async () => {
    const factory = new FakeFactory()
    factory.deltas = [
      { kind: 'thinking', text: '想一下' },
      { kind: 'text', text: '你' },
      { kind: 'text', text: '好' },
    ]
    const received: string[] = []
    await new PiBrain({ factory }).run(turn(), (delta) =>
      received.push(`${delta.kind}:${delta.text}`),
    )
    expect(received).toEqual(['thinking:想一下', 'text:你', 'text:好'])
    expect(factory.disposed).toBe(1)
  })

  it('session.prompt 失败 → BRAIN_UNAVAILABLE，仍 dispose', async () => {
    const factory = new FakeFactory()
    factory.fail = new Error('provider down')
    await expect(new PiBrain({ factory }).run(turn())).rejects.toMatchObject({
      code: 'BRAIN_UNAVAILABLE',
    })
    expect(factory.disposed).toBe(1)
  })

  it('signal 取消 → 调 session.abort，回合中止并 dispose', async () => {
    const factory = new FakeFactory()
    factory.hang = true
    const controller = new AbortController()
    const running = new PiBrain({ factory }).run({ ...turn(), signal: controller.signal })

    await waitFor(() => factory.prompts.length === 1)
    controller.abort()

    await expect(running).rejects.toMatchObject({ code: 'BRAIN_UNAVAILABLE' })
    expect(factory.aborts).toBe(1)
    expect(factory.disposed).toBe(1)
  })
})

describe('createBrainFromEnv', () => {
  it('默认 PiBrain；非 pi 模式直接报错', () => {
    expect(createBrainFromEnv({}).constructor.name).toBe('PiBrain')
    expect(() => createBrainFromEnv({ HUBAGENT_BRAIN_MODE: 'scripted' })).toThrowError(/pi/)
  })
})
