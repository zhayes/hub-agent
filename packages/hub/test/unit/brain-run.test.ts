import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { ScriptedBrain } from '../../src/brain/scripted-brain'
import type {
  BrainAction,
  BrainInput,
  DecisionRationale,
  OrchestratorBrain,
} from '../../src/brain/types'
import { addAgent, listAgents, resolveAgent } from '../../src/runtime/agent-registry'
import { type RunProgressStep, runGoalWithBrain } from '../../src/runtime/brain-run'
import type {
  SandboxDescription,
  SandboxedCommand,
  SandboxProvider,
  SandboxSpec,
} from '../../src/sandbox/types'
import { type Db, openDatabase } from '../../src/storage/db'
import { migrate } from '../../src/storage/migrate'

const mockAgent = fileURLToPath(new URL('../fixtures/acp/mock-agent.mjs', import.meta.url))
const dirs: string[] = []
const dbs: Db[] = []

afterEach(() => {
  while (dbs.length > 0) dbs.pop()?.close()
  while (dirs.length > 0) {
    const dir = dirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'hubagent-brain-run-'))
  dirs.push(dir)
  execFileSync('git', ['init', '-q'], { cwd: dir })
  writeFileSync(join(dir, 'README.md'), '# repo\n', 'utf8')
  execFileSync('git', ['add', 'README.md'], { cwd: dir })
  execFileSync(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@local', 'commit', '-qm', 'init'],
    { cwd: dir },
  )
  return dir
}

function database(): Db {
  const db = openDatabase(':memory:')
  migrate(db)
  dbs.push(db)
  addAgent(db, { name: 'mock', command: 'mock-acp' })
  return db
}

class MockProvider implements SandboxProvider {
  env: NodeJS.ProcessEnv

  constructor(env: NodeJS.ProcessEnv = { ...process.env, MOCK_ACP_DELAY_MS: '0' }) {
    this.env = env
  }

  describe(): SandboxDescription {
    return { kind: 'srt', platform: process.platform, ready: true, detail: 'test' }
  }

  async wrap(command: string, _spec: SandboxSpec): Promise<SandboxedCommand> {
    if (command === 'mock-acp') {
      return {
        argv: [process.execPath, mockAgent],
        env: this.env,
      }
    }
    return { argv: ['/bin/bash', '-c', command], env: this.env }
  }

  async dispose(): Promise<void> {}
}

describe('runGoalWithBrain', () => {
  it('Goal → 拆计划 → 委派 → 验收 → accept/finish，产出 DecisionRecord', async () => {
    const db = database()
    const dir = repo()
    const result = await runGoalWithBrain({
      db,
      brain: new ScriptedBrain(),
      provider: new MockProvider(),
      agent: resolveAgent(db, 'mock'),
      objective: '写 mock-output.txt 并验收',
      worktree: dir,
      checks: [
        { kind: 'command', cmd: 'true', timeoutMs: 5_000, expect: { exitCode: 0 } },
        { kind: 'diffScope', allowedPaths: ['.'] },
      ],
    })

    expect(result.ok).toBe(true)
    expect(result.verdict).toBe('pass')
    expect(result.decisions).toHaveLength(3)
    expect(result.decisions.map((item) => item.type)).toEqual([
      'decompose',
      'select_agent',
      'accept_result',
    ])
    expect(result.decisions[0]?.rationale.length).toBeGreaterThan(0)

    const task = db
      .prepare('SELECT status, goal_id FROM tasks WHERE id = ?')
      .get(result.taskId) as {
      status: string
      goal_id: string
    }
    expect(task.status).toBe('completed')
    expect(task.goal_id).toBe(result.goalId)

    /* 执行必须真的走了 Dispatcher：意图落库、带 target、并已收尾。 */
    const dispatches = db
      .prepare('SELECT status, target, subtask_id FROM dispatch_queue')
      .all() as Array<{ status: string; target: string; subtask_id: string }>
    expect(dispatches).toHaveLength(1)
    expect(dispatches[0]?.status).toBe('done')
    expect(dispatches[0]?.target).toBe('local-acp')
    expect(dispatches[0]?.subtask_id).toBe(result.subtaskId)
  })
})

describe('runGoalWithBrain：M8 自动重试', () => {
  it('首次 refusal 且无 diff -> 同 Agent 重试后成功', async () => {
    const db = database()
    const dir = repo()
    const marker = mkdtempSync(join(tmpdir(), 'hubagent-retry-')) + '/failed-once'
    const provider = new MockProvider()
    provider.env = {
      ...process.env,
      MOCK_ACP_DELAY_MS: '0',
      MOCK_ACP_FAIL_FIRST_FILE: marker,
    }
    const result = await runGoalWithBrain({
      db,
      provider,
      brain: new ScriptedBrain(),
      agent: resolveAgent(db, 'mock'),
      objective: '第一次失败，第二次成功',
      worktree: dir,
      checks: [
        { kind: 'command', cmd: 'true', timeoutMs: 5_000, expect: { exitCode: 0 } },
        { kind: 'diffScope', allowedPaths: ['.'] },
      ],
    })
    expect(result.ok).toBe(true)
    expect(result.verdict).toBe('pass')
    const executions = db
      .prepare('SELECT status, attempt FROM executions ORDER BY attempt ASC')
      .all() as Array<{ status: string; attempt: number }>
    expect(executions.map((item) => item.status)).toEqual(['failed', 'succeeded'])
    expect(executions.map((item) => item.attempt)).toEqual([1, 2])
  })

  it('持续失败 -> 只重试一次，最终 Task/Goal failed', async () => {
    const db = database()
    const dir = repo()
    const provider = new MockProvider()
    provider.env = { ...process.env, MOCK_ACP_DELAY_MS: '0', MOCK_ACP_ALWAYS_FAIL: '1' }
    const result = await runGoalWithBrain({
      db,
      provider,
      brain: new ScriptedBrain(),
      agent: resolveAgent(db, 'mock'),
      objective: '持续失败',
      worktree: dir,
      checks: [{ kind: 'diffScope', allowedPaths: ['.'] }],
    })
    expect(result.ok).toBe(false)
    const executions = db.prepare('SELECT COUNT(*) AS n FROM executions').get() as { n: number }
    expect(executions.n).toBe(6)
    expect(
      (db.prepare('SELECT status FROM tasks WHERE id = ?').get(result.taskId) as { status: string })
        .status,
    ).toBe('failed')
    expect(
      (db.prepare('SELECT status FROM goals WHERE id = ?').get(result.goalId) as { status: string })
        .status,
    ).toBe('failed')
  })
})

class TwoTaskBrain implements OrchestratorBrain {
  async step(input: BrainInput): Promise<BrainAction[]> {
    const subtasks = input.tasks.flatMap((task) => task.subtasks)
    if (subtasks.length === 0) {
      return [
        {
          type: 'revise_plan',
          subtasks: [
            { title: 'first', description: 'first', requiredCapabilities: [] },
            { title: 'second', description: 'second', requiredCapabilities: [] },
          ],
          reason: 'two subtasks',
        },
      ]
    }
    return [
      ...subtasks
        .filter((subtask) => subtask.status === 'succeeded')
        .map(
          (subtask): BrainAction => ({
            type: 'accept',
            subtaskId: subtask.id,
            rationale: 'done',
          }),
        ),
      { type: 'finish', summary: 'done' },
    ]
  }

  async explain(input: BrainInput): Promise<DecisionRationale[]> {
    return [{ type: 'decompose', rationale: input.tasks.length === 0 ? 'two subtasks' : 'done' }]
  }
}

describe('runGoalWithBrain：多子任务', () => {
  it('执行 revise_plan 的全部子任务，而不是只跑第一个', async () => {
    const db = database()
    const dir = repo()
    const result = await runGoalWithBrain({
      db,
      provider: new MockProvider(),
      brain: new TwoTaskBrain(),
      agent: resolveAgent(db, 'mock'),
      objective: 'two subtasks',
      worktree: dir,
      checks: [
        { kind: 'command', cmd: 'true', timeoutMs: 5_000, expect: { exitCode: 0 } },
        { kind: 'diffScope', allowedPaths: ['.'] },
      ],
    })

    expect(result.ok).toBe(true)
    expect(result.executions).toHaveLength(2)
    const subtasks = db
      .prepare('SELECT status FROM subtasks WHERE task_id = ? ORDER BY id')
      .all(result.taskId) as Array<{ status: string }>
    expect(subtasks.map((item) => item.status)).toEqual(['succeeded', 'succeeded'])
  })
})

describe('runGoalWithBrain：并行调度', () => {
  it('Brain 声明 readOnly 的独立子任务同时派发', async () => {
    const { db, result, steps } = await runTwoSubtasks(true)

    expect(result.ok).toBe(true)
    expect(result.executions).toHaveLength(2)
    const dispatching = indicesOf(steps, 'dispatching')
    const completed = indicesOf(steps, 'completed')
    expect(dispatching).toHaveLength(2)
    /* 两个子任务都在第一个完成之前就派出去了：这是并行的直接证据。 */
    expect(Math.max(...dispatching)).toBeLessThan(Math.min(...completed))

    const payloads = db
      .prepare("SELECT payload FROM dispatch_queue WHERE target = 'local-acp'")
      .all() as Array<{ payload: string }>
    expect(payloads).toHaveLength(2)
    for (const item of payloads) {
      expect(JSON.parse(item.payload)).toMatchObject({ permissionMode: 'read-only' })
    }
  })

  it('写子任务独占工作区：前一个完成前不派下一个', async () => {
    const { result, steps } = await runTwoSubtasks(false)

    expect(result.ok).toBe(true)
    expect(result.executions).toHaveLength(2)
    const dispatching = indicesOf(steps, 'dispatching')
    const completed = indicesOf(steps, 'completed')
    expect(dispatching).toHaveLength(2)
    /* 同一 worktree 并发写会互相覆盖：第二个只能在第一个完成后开始。 */
    expect(completed[0]).toBeLessThan(dispatching[1] ?? 0)
  })

  it('中断：在跑的子任务落 canceled，不当成失败也不重试', async () => {
    const db = database()
    const dir = repo()
    const controller = new AbortController()
    const provider = new MockProvider({ ...process.env, MOCK_ACP_DELAY_MS: '2000' })
    const running = runGoalWithBrain({
      db,
      provider,
      brain: new ScriptedBrain(),
      agent: resolveAgent(db, 'mock'),
      objective: 'slow',
      worktree: dir,
      signal: controller.signal,
      checks: [{ kind: 'diffScope', allowedPaths: ['.'] }],
    })
    setTimeout(() => controller.abort(), 300)
    const result = await running

    expect(result.stopReason).toBe('canceled')
    const subtask = db.prepare('SELECT status FROM subtasks').get() as { status: string }
    expect(subtask.status).toBe('canceled')
    const executions = db.prepare('SELECT status FROM executions').all() as Array<{
      status: string
    }>
    expect(executions).toHaveLength(1)
    expect(executions[0]?.status).toBe('canceled')
    const task = db.prepare('SELECT status FROM tasks').get() as { status: string }
    expect(task.status).toBe('canceled')
  })

  it('dependsOn 让只读子任务也按顺序等', async () => {
    const db = database()
    const dir = repo()
    addAgent(db, { name: 'mock2', command: 'mock-acp' })
    const agents = listAgents(db)
    const steps: RunProgressStep[] = []
    const result = await runGoalWithBrain({
      db,
      provider: new MockProvider(),
      brain: new DependPlanBrain(agents.map((agent) => String(agent.id))),
      agent: resolveAgent(db, 'mock'),
      availableAgents: agents,
      objective: 'dependent subtasks',
      worktree: dir,
      maxParallelSubtasks: 2,
      onProgress: (step) => steps.push(step),
      checks: [{ kind: 'diffScope', allowedPaths: ['.'] }],
    })

    expect(result.ok).toBe(true)
    const firstCompleted = steps.findIndex((step) => step.stage === 'completed')
    const secondDispatch = steps.findIndex(
      (step, index) => step.stage === 'dispatching' && index > firstCompleted,
    )
    expect(firstCompleted).toBeGreaterThanOrEqual(0)
    expect(secondDispatch).toBeGreaterThan(firstCompleted)
  })
})

function indicesOf(steps: readonly RunProgressStep[], stage: string): number[] {
  return steps.flatMap((step, index) => (step.stage === stage ? [index] : []))
}

class ParallelPlanBrain implements OrchestratorBrain {
  private readonly readOnly: boolean
  private readonly agentIds: readonly string[]

  constructor(readOnly: boolean, agentIds: readonly string[]) {
    this.readOnly = readOnly
    this.agentIds = agentIds
  }

  async step(input: BrainInput): Promise<BrainAction[]> {
    const subtasks = input.tasks.flatMap((task) => task.subtasks)
    if (subtasks.length === 0) {
      return [
        {
          type: 'revise_plan',
          subtasks: [
            {
              title: 'review a',
              description: 'review a',
              requiredCapabilities: [],
              readOnly: this.readOnly,
            },
            {
              title: 'review b',
              description: 'review b',
              requiredCapabilities: [],
              readOnly: this.readOnly,
            },
          ],
          reason: 'two independent subtasks',
        },
      ]
    }
    const pending = subtasks.filter((subtask) => subtask.status === 'ready')
    if (pending.length > 0) {
      /* 同一回合里把所有可并行的子任务都派出去——Brain 就是这么表达“同时做”。 */
      return pending.map(
        (subtask, index): BrainAction => ({
          type: 'delegate',
          request: {
            subtaskId: subtask.id,
            objective: subtask.description,
            agentId: this.agentIds[index % this.agentIds.length],
          },
        }),
      )
    }
    return [
      ...subtasks
        .filter((subtask) => subtask.status === 'succeeded')
        .map(
          (subtask): BrainAction => ({
            type: 'accept',
            subtaskId: subtask.id,
            rationale: 'done',
          }),
        ),
      { type: 'finish', summary: 'done' },
    ]
  }

  async explain(input: BrainInput): Promise<DecisionRationale[]> {
    return [{ type: 'decompose', rationale: input.tasks.length === 0 ? 'two subtasks' : 'done' }]
  }
}

class DependPlanBrain implements OrchestratorBrain {
  private readonly agentIds: readonly string[]

  constructor(agentIds: readonly string[]) {
    this.agentIds = agentIds
  }

  async step(input: BrainInput): Promise<BrainAction[]> {
    const subtasks = input.tasks.flatMap((task) => task.subtasks)
    if (subtasks.length === 0) {
      return [
        {
          type: 'revise_plan',
          subtasks: [
            { title: 'first', description: 'first', requiredCapabilities: [], readOnly: true },
            {
              title: 'second',
              description: 'second',
              requiredCapabilities: [],
              readOnly: true,
              dependsOn: ['first'],
            },
          ],
          reason: 'second depends on first',
        },
      ]
    }
    const pending = subtasks.filter((subtask) => subtask.status === 'ready')
    if (pending.length > 0) {
      return pending.map(
        (subtask, index): BrainAction => ({
          type: 'delegate',
          request: {
            subtaskId: subtask.id,
            objective: subtask.description,
            agentId: this.agentIds[index % this.agentIds.length],
          },
        }),
      )
    }
    return [
      ...subtasks
        .filter((subtask) => subtask.status === 'succeeded')
        .map(
          (subtask): BrainAction => ({
            type: 'accept',
            subtaskId: subtask.id,
            rationale: 'done',
          }),
        ),
      { type: 'finish', summary: 'done' },
    ]
  }

  async explain(input: BrainInput): Promise<DecisionRationale[]> {
    return [
      { type: 'decompose', rationale: input.tasks.length === 0 ? 'dependent subtasks' : 'done' },
    ]
  }
}

async function runTwoSubtasks(readOnly: boolean): Promise<{
  db: Db
  result: Awaited<ReturnType<typeof runGoalWithBrain>>
  steps: RunProgressStep[]
}> {
  const db = database()
  const dir = repo()
  addAgent(db, { name: 'mock2', command: 'mock-acp' })
  const agents = listAgents(db)
  const steps: RunProgressStep[] = []
  const result = await runGoalWithBrain({
    db,
    provider: new MockProvider(),
    brain: new ParallelPlanBrain(
      readOnly,
      agents.map((agent) => String(agent.id)),
    ),
    agent: resolveAgent(db, 'mock'),
    availableAgents: agents,
    objective: 'two subtasks',
    worktree: dir,
    maxParallelSubtasks: 2,
    onProgress: (step) => steps.push(step),
    checks: [
      { kind: 'command', cmd: 'true', timeoutMs: 5_000, expect: { exitCode: 0 } },
      { kind: 'diffScope', allowedPaths: ['.'] },
    ],
  })
  return { db, result, steps }
}

class NamedAgentBrain implements OrchestratorBrain {
  async step(input: BrainInput): Promise<BrainAction[]> {
    const subtasks = input.tasks.flatMap((task) => task.subtasks)
    if (subtasks.length === 0) {
      return [
        {
          type: 'revise_plan',
          subtasks: [{ title: 'named', description: 'named', requiredCapabilities: [] }],
          reason: 'plan',
        },
      ]
    }
    if (subtasks.some((subtask) => subtask.status === 'succeeded')) {
      return [{ type: 'finish', summary: 'done' }]
    }
    const ready = subtasks.find((subtask) => subtask.status === 'ready')
    const target = input.agents.find((agent) => agent.name === 'mock2')
    if (ready === undefined || target === undefined) return []
    return [
      {
        type: 'delegate',
        request: { subtaskId: ready.id, objective: ready.description, agentId: target.id },
      },
    ]
  }
  async explain(): Promise<DecisionRationale[]> {
    return []
  }
}

class ReplyBrain implements OrchestratorBrain {
  async step(): Promise<BrainAction[]> {
    return [{ type: 'reply', text: '我是 HubAgent，可以直接回答。' }]
  }
  async explain(): Promise<DecisionRationale[]> {
    return []
  }
}

class ClarifyFirstBrain implements OrchestratorBrain {
  async step(): Promise<BrainAction[]> {
    return [
      {
        type: 'request_human',
        kind: 'decide',
        question: '你希望我先做什么？',
        options: ['打个招呼', '改代码'],
      },
    ]
  }
  async explain(): Promise<DecisionRationale[]> {
    return []
  }
}

class HumanBrain implements OrchestratorBrain {
  async step(): Promise<BrainAction[]> {
    return [
      {
        type: 'revise_plan',
        subtasks: [{ title: 'need input', description: 'need input', requiredCapabilities: [] }],
        reason: 'plan',
      },
      { type: 'request_human', kind: 'decide', question: '继续吗？', options: ['继续', '停止'] },
    ]
  }
  async explain(): Promise<DecisionRationale[]> {
    return [{ type: 'decompose', rationale: 'need input' }]
  }
}

class DelegateBrain implements OrchestratorBrain {
  async step(input: BrainInput): Promise<BrainAction[]> {
    const subtasks = input.tasks.flatMap((task) => task.subtasks)
    if (subtasks.length === 0) {
      return [
        {
          type: 'revise_plan',
          subtasks: [
            { title: 'first', description: 'first', requiredCapabilities: [] },
            { title: 'second', description: 'second', requiredCapabilities: [] },
          ],
          reason: 'two',
        },
      ]
    }
    const succeeded = subtasks.filter((subtask) => subtask.status === 'succeeded')
    if (succeeded.length === 0) {
      const first = subtasks.find((subtask) => subtask.status === 'ready')
      return first === undefined
        ? []
        : [{ type: 'delegate', request: { subtaskId: first.id, objective: first.description } }]
    }
    return [{ type: 'request_human', question: '还要继续第二个吗？' }]
  }
  async explain(): Promise<DecisionRationale[]> {
    return []
  }
}

class CancelBrain implements OrchestratorBrain {
  async step(input: BrainInput): Promise<BrainAction[]> {
    const subtasks = input.tasks.flatMap((task) => task.subtasks)
    if (subtasks.length === 0) {
      return [
        {
          type: 'revise_plan',
          subtasks: [{ title: 'cancel me', description: 'cancel me', requiredCapabilities: [] }],
          reason: 'plan',
        },
      ]
    }
    const subtask = subtasks[0]
    if (subtask?.status === 'ready') {
      return [
        { type: 'delegate', request: { subtaskId: subtask.id, objective: subtask.description } },
      ]
    }
    const executionId = subtask?.execution?.id
    return executionId === undefined ? [] : [{ type: 'cancel', executionId, reason: 'stop' }]
  }
  async explain(): Promise<DecisionRationale[]> {
    return []
  }
}

describe('执行过程回调', () => {
  it('按计划 → 派单 → 完成上报，且带上 Agent 名', async () => {
    const db = database()
    const dir = repo()
    const steps: RunProgressStep[] = []
    const result = await runGoalWithBrain({
      db,
      provider: new MockProvider(),
      brain: new ScriptedBrain(),
      agent: resolveAgent(db, 'mock'),
      objective: '写 mock-output.txt 并验收',
      worktree: dir,
      checks: [{ kind: 'diffScope', allowedPaths: ['.'] }],
      onProgress: (step) => steps.push(step),
    })
    expect(result.ok).toBe(true)
    /* 每次决策都会带一条 thinking（模型给出的理由），执行链本身仍是 plan → dispatch → done。 */
    const planned = steps.find((step) => step.stage === 'planned')
    const dispatched = steps.find((step) => step.stage === 'dispatching')
    const completed = steps.find((step) => step.stage === 'completed')
    expect(planned).toBeDefined()
    expect(dispatched?.text).toContain('mock')
    expect(completed?.agent).toBe('mock')
    expect(steps.filter((step) => step.stage === 'thinking').length).toBeGreaterThan(0)

    /* 并行分轨靠这两个字段：计划带 id，派单/完成带同一个 subtaskId。 */
    expect(planned?.plan).toHaveLength(1)
    const subtaskId = planned?.plan?.[0]?.id
    expect(subtaskId).toBeTruthy()
    expect(dispatched?.subtaskId).toBe(subtaskId)
    expect(completed?.subtaskId).toBe(subtaskId)
    expect(completed?.executionId).toBe(result.executionId)
    expect(completed?.verdict).toBeDefined()
  })
})

describe('Agent 路由', () => {
  it('delegate 指定 agentId 时实际派给该 Agent', async () => {
    const db = database()
    addAgent(db, { name: 'mock2', command: 'mock-acp-alt' })
    const dir = repo()
    const steps: RunProgressStep[] = []
    const result = await runGoalWithBrain({
      db,
      provider: new SwitchProvider(),
      brain: new NamedAgentBrain(),
      agent: resolveAgent(db, 'mock'),
      availableAgents: [resolveAgent(db, 'mock'), resolveAgent(db, 'mock2')],
      objective: 'named agent',
      worktree: dir,
      checks: [{ kind: 'diffScope', allowedPaths: ['.'] }],
      onProgress: (step) => steps.push(step),
    })
    expect(result.ok).toBe(true)
    expect(result.executions).toHaveLength(1)
    expect(result.executions[0]?.agent.name).toBe('mock2')
    const dispatched = steps.find((step) => step.stage === 'dispatching')
    expect(dispatched?.text).toContain('mock2')
  })
})

describe('Brain actions：request_human / cancel', () => {
  it('只回复的回合不建 Task，Goal 直接完成', async () => {
    const db = database()
    const dir = repo()
    const result = await runGoalWithBrain({
      db,
      provider: new MockProvider(),
      brain: new ReplyBrain(),
      agent: resolveAgent(db, 'mock'),
      objective: 'hi',
      worktree: dir,
      checks: [{ kind: 'diffScope', allowedPaths: ['.'] }],
    })
    expect(result.ok).toBe(true)
    expect(result.reply).toContain('HubAgent')
    expect(result.taskId).toBeUndefined()
    expect(result.stopReason).toBe('replied')
    expect(db.prepare('SELECT COUNT(*) AS count FROM tasks').get()).toEqual({ count: 0 })
    expect(
      (db.prepare('SELECT status FROM goals WHERE id = ?').get(result.goalId) as { status: string })
        .status,
    ).toBe('completed')
  })

  it('还没计划就先澄清：落 Clarification，不建 Task', async () => {
    const db = database()
    const dir = repo()
    const result = await runGoalWithBrain({
      db,
      provider: new MockProvider(),
      brain: new ClarifyFirstBrain(),
      agent: resolveAgent(db, 'mock'),
      objective: 'hi',
      worktree: dir,
      checks: [{ kind: 'diffScope', allowedPaths: ['.'] }],
    })
    expect(result.ok).toBe(false)
    expect(result.stopReason).toBe('waiting_input')
    expect(result.taskId).toBeUndefined()
    expect(result.clarification?.options).toEqual(['打个招呼', '改代码'])
    expect(result.clarification?.status).toBe('pending')
    expect(db.prepare('SELECT COUNT(*) AS count FROM tasks').get()).toEqual({ count: 0 })
  })

  it('request_human 创 Clarification 并把 Task 停在 waiting_input', async () => {
    const db = database()
    const dir = repo()
    const result = await runGoalWithBrain({
      db,
      provider: new MockProvider(),
      brain: new HumanBrain(),
      agent: resolveAgent(db, 'mock'),
      objective: 'needs input',
      worktree: dir,
      checks: [{ kind: 'diffScope', allowedPaths: ['.'] }],
    })
    expect(result.ok).toBe(false)
    expect(result.executions).toHaveLength(0)
    expect(result.clarification?.status).toBe('pending')
    expect(
      (db.prepare('SELECT status FROM tasks WHERE id = ?').get(result.taskId) as { status: string })
        .status,
    ).toBe('waiting_input')
  })

  it('cancel 取消 Task，不执行', async () => {
    const db = database()
    const dir = repo()
    const result = await runGoalWithBrain({
      db,
      provider: new MockProvider(),
      brain: new CancelBrain(),
      agent: resolveAgent(db, 'mock'),
      objective: 'cancel',
      worktree: dir,
      checks: [{ kind: 'diffScope', allowedPaths: ['.'] }],
    })
    expect(result.ok).toBe(false)
    expect(result.stopReason).toBe('canceled')
    expect(
      (db.prepare('SELECT status FROM tasks WHERE id = ?').get(result.taskId) as { status: string })
        .status,
    ).toBe('canceled')
  })
})

describe('Brain actions：delegate', () => {
  it('delegate 指定子任务后只执行它，后续 request_human 停住', async () => {
    const db = database()
    const dir = repo()
    const result = await runGoalWithBrain({
      db,
      provider: new MockProvider(),
      brain: new DelegateBrain(),
      agent: resolveAgent(db, 'mock'),
      objective: 'delegate one',
      worktree: dir,
      checks: [{ kind: 'diffScope', allowedPaths: ['.'] }],
    })
    expect(result.executions).toHaveLength(1)
    expect(result.ok).toBe(false)
    expect(result.clarification?.status).toBe('pending')
    const subtasks = db
      .prepare('SELECT status FROM subtasks WHERE task_id = ? ORDER BY id')
      .all(result.taskId) as Array<{ status: string }>
    expect(subtasks.map((item) => item.status)).toEqual(['succeeded', 'ready'])
  })
})

class SwitchProvider implements SandboxProvider {
  describe(): SandboxDescription {
    return { kind: 'srt', platform: process.platform, ready: true, detail: 'test' }
  }

  async wrap(command: string, _spec: SandboxSpec): Promise<SandboxedCommand> {
    if (command === 'mock-acp') {
      return {
        argv: [process.execPath, mockAgent],
        env: { ...process.env, MOCK_ACP_DELAY_MS: '0', MOCK_ACP_ALWAYS_FAIL: '1' },
      }
    }
    if (command === 'mock-acp-alt') {
      return {
        argv: [process.execPath, mockAgent],
        env: { ...process.env, MOCK_ACP_DELAY_MS: '0' },
      }
    }
    return { argv: ['/bin/bash', '-c', command], env: { ...process.env } }
  }

  async dispose(): Promise<void> {}
}

describe('Selection Engine：自动换 Agent', () => {
  it('同 Agent 重试耗尽后自动选择另一个 Agent 完成', { timeout: 20_000, retry: 2 }, async () => {
    const db = database()
    /*
     * 快照里的 agents 按 id 排序（brain/snapshot.ts），而 ScriptedBrain 取第一个可用 Agent。
     * ULID 同一毫秒内的随机位可能让后建的 Agent 排在前面，于是用例会变成“直接成功、没有换人”。
     * 拉开 2ms 保证 mock 的 id 严格更小，被测行为才是“失败 → 换人”。
     */
    await new Promise((resolve) => setTimeout(resolve, 5))
    addAgent(db, { name: 'mock2', command: 'mock-acp-alt' })
    const dir = repo()
    const result = await runGoalWithBrain({
      db,
      provider: new SwitchProvider(),
      brain: new ScriptedBrain(),
      agent: resolveAgent(db, 'mock'),
      availableAgents: [resolveAgent(db, 'mock'), resolveAgent(db, 'mock2')],
      objective: 'switch agent',
      worktree: dir,
      checks: [{ kind: 'diffScope', allowedPaths: ['.'] }],
    })
    expect(result.ok).toBe(true)
    const executions = db
      .prepare('SELECT agent_id, status FROM executions ORDER BY rowid ASC')
      .all() as Array<{ agent_id: string; status: string }>
    /* 失败现场可能因 mock 的写盘时机而重试 1 次或 2 次；只断言“换人后成功”。 */
    expect(executions.length).toBeGreaterThanOrEqual(2)
    expect(executions.at(-1)?.status).toBe('succeeded')
    expect(executions.at(-1)?.agent_id).not.toBe(executions[0]?.agent_id)
  })
})

describe('M8：自动重规划', () => {
  it('换 Agent 无候选时创建新计划，最多 2 次后失败', async () => {
    const db = database()
    const dir = repo()
    const provider = new MockProvider()
    provider.env = { ...process.env, MOCK_ACP_DELAY_MS: '0', MOCK_ACP_ALWAYS_FAIL: '1' }
    const result = await runGoalWithBrain({
      db,
      provider,
      brain: new ScriptedBrain(),
      agent: resolveAgent(db, 'mock'),
      objective: 'replan',
      worktree: dir,
      checks: [{ kind: 'diffScope', allowedPaths: ['.'] }],
    })
    expect(result.ok).toBe(false)
    const tasks = db.prepare('SELECT COUNT(*) AS n FROM tasks').get() as { n: number }
    expect(tasks.n).toBe(3)
    const executions = db.prepare('SELECT COUNT(*) AS n FROM executions').get() as { n: number }
    expect(executions.n).toBe(6)
    expect(
      (db.prepare('SELECT status FROM goals WHERE id = ?').get(result.goalId) as { status: string })
        .status,
    ).toBe('failed')
  })
})

/**
 * 先跑一个子任务；等它成功后，再“临时补一步”（模拟：两个 review 都过了，
 * 但我要看正文才能做对比，所以再加一个只读子任务）。
 */
class AddOnBrain implements OrchestratorBrain {
  private added = false

  async step(input: BrainInput): Promise<BrainAction[]> {
    const subtasks = input.tasks.flatMap((task) => task.subtasks)
    if (subtasks.length === 0) {
      return [
        {
          type: 'revise_plan',
          subtasks: [{ title: 'first', description: 'first', requiredCapabilities: [] }],
          reason: 'plan',
        },
      ]
    }
    const allDone = subtasks.every((subtask) => subtask.status === 'succeeded')
    if (allDone && !this.added) {
      this.added = true
      return [
        {
          type: 'revise_plan',
          subtasks: [{ title: 'follow-up', description: 'follow-up', requiredCapabilities: [] }],
          reason: '补一步：需要追加只读分析',
        },
      ]
    }
    if (allDone) return [{ type: 'finish', summary: 'done' }]
    return []
  }

  async explain(): Promise<DecisionRationale[]> {
    return [{ type: 'decompose', rationale: 'add-on' }]
  }
}

describe('runGoalWithBrain：中途补计划', () => {
  it('子任务全部成功后的 revise_plan 会被真的执行，而不是静默丢弃', async () => {
    const db = database()
    const dir = repo()
    const result = await runGoalWithBrain({
      db,
      provider: new MockProvider(),
      brain: new AddOnBrain(),
      agent: resolveAgent(db, 'mock'),
      objective: 'two steps with an add-on',
      worktree: dir,
      checks: [
        { kind: 'command', cmd: 'true', timeoutMs: 5_000, expect: { exitCode: 0 } },
        { kind: 'diffScope', allowedPaths: ['.'] },
      ],
    })

    expect(result.ok).toBe(true)
    /* 第一份 + 补充那份都真的跑了 */
    expect(result.executions).toHaveLength(2)

    const tasks = db
      .prepare('SELECT COUNT(*) AS n FROM tasks WHERE goal_id = ?')
      .get(result.goalId) as unknown as { n: number }
    expect(tasks.n).toBe(2)

    const titles = db
      .prepare(
        `SELECT s.title, s.status FROM subtasks s
         JOIN tasks t ON t.id = s.task_id
         WHERE t.goal_id = ? ORDER BY s.created_at`,
      )
      .all(result.goalId) as unknown as Array<{ title: string; status: string }>
    expect(titles.map((row) => row.title)).toEqual(['first', 'follow-up'])
    expect(titles.every((row) => row.status === 'succeeded')).toBe(true)
  })
})
