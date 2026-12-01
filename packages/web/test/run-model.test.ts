import { describe, expect, it } from 'vitest'
import {
  ANSWER_COLLAPSE_CHARS,
  ANSWER_COLLAPSE_LINES,
  answerIsLong,
  buildRunView,
  LANE_STALL_MS,
  laneArtifacts,
  laneElapsedMs,
  laneIdleMs,
  parseDetail,
  stripToolWrapper,
  toolRow,
} from '../src/features/chat/run-model'
import type { ChatMessage } from '../src/shared/api'

let seq = 0

function msg(input: Partial<ChatMessage> & { content: string }): ChatMessage {
  seq += 1
  return {
    id: `m${seq}`,
    threadId: 't1',
    role: 'assistant',
    kind: 'progress',
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, seq)).toISOString(),
    ...input,
  }
}

const json = (value: Record<string, unknown>): string => JSON.stringify(value)

describe('parseDetail', () => {
  it('拿不到或不是对象时返回 undefined，不抛', () => {
    expect(parseDetail(undefined)).toBeUndefined()
    expect(parseDetail('')).toBeUndefined()
    expect(parseDetail('{')).toBeUndefined()
    expect(parseDetail('[1]')).toBeUndefined()
    expect(parseDetail('null')).toBeUndefined()
  })

  it('对象原样解析', () => {
    expect(parseDetail('{"subtaskId":"s1"}')).toEqual({ subtaskId: 's1' })
  })
})

describe('laneArtifacts：产物归属', () => {
  it('按 subtaskId 与 executionId 双键索引', () => {
    const map = laneArtifacts([
      {
        id: 'e1',
        subtaskId: 's1',
        status: 'succeeded',
        attempt: 1,
        evidence: {
          changedFiles: ['a.ts'],
          diffstat: ' a.ts | 1 +\n 1 file changed, 1 insertion(+)',
        },
      },
    ])
    expect(map.get('s1')?.files).toEqual(['a.ts'])
    expect(map.get('e1')?.files).toEqual(['a.ts'])
  })

  it('行数取 summary 行的精确值，不把缩放过的 +/- 相加', () => {
    /* 每行的 `+` 是按宽度缩放的；真实是 14 行新增，如果按标记数会得到 2。 */
    const map = laneArtifacts([
      {
        id: 'e1',
        subtaskId: 's1',
        status: 'succeeded',
        attempt: 1,
        evidence: {
          changedFiles: ['a.ts', 'b.ts'],
          diffstat: ' a.ts | 1 +\n b.ts | 1 -\n 2 files changed, 14 insertions(+), 8 deletions(-)',
        },
      },
    ])
    expect(map.get('s1')?.added).toBe(14)
    expect(map.get('s1')?.removed).toBe(8)
  })

  it('没有 summary 时退回累加', () => {
    const map = laneArtifacts([
      {
        id: 'e1',
        status: 'succeeded',
        attempt: 1,
        evidence: { changedFiles: ['a.ts'], diffstat: ' a.ts | 2 ++--' },
      },
    ])
    expect(map.get('e1')?.added).toBe(2)
    expect(map.get('e1')?.removed).toBe(2)
  })

  it('同一子任务重试时后一次覆盖前一次', () => {
    const map = laneArtifacts([
      {
        id: 'e1',
        subtaskId: 's1',
        status: 'failed',
        attempt: 1,
        evidence: { changedFiles: ['old.ts'] },
      },
      {
        id: 'e2',
        subtaskId: 's1',
        status: 'succeeded',
        attempt: 2,
        evidence: { changedFiles: ['new.ts'] },
      },
    ])
    expect(map.get('s1')?.files).toEqual(['new.ts'])
  })

  it('没有证据的执行被跳过，只读任务不硬造假数字', () => {
    const map = laneArtifacts([{ id: 'e1', subtaskId: 's1', status: 'succeeded', attempt: 1 }])
    expect(map.size).toBe(0)
  })

  it('有 patch 但没有 diffstat 时，行数缺省而不是 0', () => {
    const map = laneArtifacts([
      {
        id: 'e1',
        subtaskId: 's1',
        status: 'succeeded',
        attempt: 1,
        evidence: { diff: 'diff --git a/x b/x' },
      },
    ])
    expect(map.get('s1')?.diff).toBe('diff --git a/x b/x')
    expect(map.get('s1')?.added).toBeUndefined()
    expect(map.get('s1')?.removed).toBeUndefined()
  })
})

describe('buildRunView：并行分轨', () => {
  it('3 个 Agent 并行时按 subtaskId 分组，不是按顺序平铺', () => {
    const view = buildRunView([
      msg({
        stage: 'planned',
        content: '计划 3 个步骤：修复 A / 补 B / 改 C',
        detail: json({
          plan: [
            { id: 's1', title: '修复 A' },
            { id: 's2', title: '补 B' },
            { id: 's3', title: '改 C' },
          ],
        }),
      }),
      msg({
        stage: 'dispatching',
        agentName: 'cc',
        content: '派给 cc：修复 A',
        detail: json({ subtaskId: 's1' }),
      }),
      msg({
        stage: 'dispatching',
        agentName: 'ds',
        content: '派给 ds：补 B',
        detail: json({ subtaskId: 's2' }),
      }),
      msg({ stage: 'tool', agentName: 'cc', content: '执行 node --test' }),
      msg({ stage: 'tool', agentName: 'ds', content: '编辑 test.js' }),
      msg({
        stage: 'completed',
        agentName: 'cc',
        content: 'cc 执行完成（自检 2 项通过）',
        detail: json({ subtaskId: 's1', executionId: 'e1', verdict: 'pass' }),
      }),
    ])

    expect(view.lanes.map((lane) => lane.key)).toEqual(['s1', 's2', 's3'])
    expect(view.lanes.map((lane) => lane.state)).toEqual(['done', 'running', 'queued'])
    expect(view.lanes[0]?.title).toBe('修复 A')
    expect(view.lanes[0]?.verdict).toBe('pass')
    expect(view.lanes[0]?.executionId).toBe('e1')
    /* 工具行没有 subtaskId，按 Agent 落到各自轨道。 */
    expect(view.lanes[0]?.lastLine).toBe('执行 node --test')
    expect(view.lanes[1]?.lastLine).toBe('编辑 test.js')
    expect(view.outcome).toEqual({ state: 'running', done: 1, total: 3 })
    /* 计划行留在编排行，不重复进轨道。 */
    expect(view.shared.map((message) => message.stage)).toEqual(['planned'])
  })

  it('同一个 Agent 并行两个子任务时不合并', () => {
    const view = buildRunView([
      msg({
        stage: 'dispatching',
        agentName: 'cc',
        content: '派给 cc：一',
        detail: json({ subtaskId: 's1' }),
      }),
      msg({
        stage: 'dispatching',
        agentName: 'cc',
        content: '派给 cc：二',
        detail: json({ subtaskId: 's2' }),
      }),
      msg({ stage: 'tool', agentName: 'cc', content: '读取 x' }),
      msg({
        stage: 'completed',
        agentName: 'cc',
        content: '一 完成',
        detail: json({ subtaskId: 's1' }),
      }),
    ])

    expect(view.lanes).toHaveLength(2)
    expect(view.lanes[0]?.state).toBe('done')
    expect(view.lanes[1]?.state).toBe('running')
    /* 只有 agentName 的工具行归到最近开跑的那条（降级规则），不是随便挑一条。 */
    expect(view.lanes[1]?.lastLine).toBe('读取 x')
    expect(view.lanes[0]?.lastLine).toBeUndefined()
  })

  it('跨机派单单独成轨，身份是 peer 而不是 agent', () => {
    const view = buildRunView([
      msg({
        stage: 'dispatching',
        content: '委托远程对端 mac-mini：跑测试',
        detail: json({ subtaskId: 'r1', peer: 'mac-mini' }),
      }),
    ])

    expect(view.lanes).toHaveLength(1)
    expect(view.lanes[0]?.peer).toBe('mac-mini')
    expect(view.lanes[0]?.agentName).toBeUndefined()
    expect(view.lanes[0]?.state).toBe('running')
    expect(view.shared).toHaveLength(0)
  })

  it('计划里已建好的轨道被跨机派单复用时，要补上 peer', () => {
    /* 真实事故：lane 由 planned 建出（只有 id/标题），派单复用它时
       没把 peer 写回去，于是跨机轨道没有身份位，显示成空块。 */
    const view = buildRunView([
      msg({
        stage: 'planned',
        content: '计划 1 个步骤：跑测试',
        detail: json({ plan: [{ id: 'r1', title: '跑测试' }] }),
      }),
      msg({
        stage: 'dispatching',
        content: '委托远程对端 mac-mini：跑测试',
        detail: json({ subtaskId: 'r1', peer: 'mac-mini' }),
      }),
    ])

    expect(view.lanes).toHaveLength(1)
    expect(view.lanes[0]?.key).toBe('r1')
    expect(view.lanes[0]?.peer).toBe('mac-mini')
    expect(view.lanes[0]?.state).toBe('running')
  })

  it('等待审批只落到对应的轨道，不把整轮说成在等', () => {
    const view = buildRunView([
      msg({
        stage: 'dispatching',
        agentName: 'cc',
        content: '派给 cc：一',
        detail: json({ subtaskId: 's1' }),
      }),
      msg({
        stage: 'dispatching',
        agentName: 'ds',
        content: '派给 ds：二',
        detail: json({ subtaskId: 's2' }),
      }),
      msg({
        stage: 'waiting',
        agentName: 'ds',
        content: '等待你批准后继续',
        detail: json({ subtaskId: 's2', executionId: 'e2' }),
      }),
    ])

    expect(view.lanes[0]?.state).toBe('running')
    expect(view.lanes[1]?.state).toBe('needs_you')
    expect(view.lanes[1]?.executionId).toBe('e2')
    expect(view.outcome.state).toBe('needs_you')
  })

  it('回合级等待（依赖未满足）留在编排行', () => {
    const view = buildRunView([
      msg({
        stage: 'dispatching',
        agentName: 'cc',
        content: '派给 cc：一',
        detail: json({ subtaskId: 's1' }),
      }),
      msg({ stage: 'waiting', content: '2 个子任务的依赖未满足，停在待派发' }),
    ])

    expect(view.lanes).toHaveLength(1)
    expect(view.shared).toHaveLength(1)
    expect(view.outcome.state).toBe('running')
  })
})

describe('buildRunView：降级与边界', () => {
  it('老数据没有 subtaskId 时按 Agent 相邻配对，且不出现未知行', () => {
    const view = buildRunView([
      msg({ stage: 'planned', content: '计划 2 个步骤：A / B' }),
      msg({ stage: 'dispatching', agentName: 'cc', content: '派给 cc：A' }),
      msg({ stage: 'dispatching', agentName: 'ds', content: '派给 ds：B' }),
      msg({ stage: 'tool', agentName: 'cc', content: '执行 x' }),
      msg({ stage: 'completed', agentName: 'cc', content: 'cc 执行完成' }),
    ])

    expect(view.lanes).toHaveLength(2)
    expect(view.lanes[0]?.state).toBe('done')
    expect(view.lanes[1]?.state).toBe('running')
    expect(view.lanes[0]?.lastLine).toBe('执行 x')
    expect(view.lanes.map((lane) => lane.key)).not.toContain('unknown')
    expect(view.outcome).toEqual({ state: 'running', done: 1, total: 2 })
  })

  it('没有子任务的回合：轨道为空，消息全在编排行', () => {
    const view = buildRunView([
      msg({ stage: 'thinking', content: '正在分析你的请求…' }),
      msg({ kind: 'text', content: '这是个只回答的回合' }),
    ])

    expect(view.lanes).toHaveLength(0)
    expect(view.shared).toHaveLength(2)
    expect(view.outcome).toEqual({ state: 'queued', done: 0, total: 0 })
  })

  it('全部完成时回合判为 done，并按开始/结束时间算耗时', () => {
    const view = buildRunView([
      msg({
        stage: 'dispatching',
        agentName: 'cc',
        content: '派给 cc：一',
        detail: json({ subtaskId: 's1' }),
      }),
      msg({
        stage: 'completed',
        agentName: 'cc',
        content: '一 完成',
        detail: json({ subtaskId: 's1', verdict: 'pass' }),
      }),
    ])

    expect(view.outcome).toEqual({ state: 'done', done: 1, total: 1 })
    expect(view.lanes[0]?.elapsedMs).toBe(1000)
    expect(view.lanes[0]?.startedAt).toBeDefined()
    expect(view.lanes[0]?.endedAt).toBeDefined()
  })

  it('失败优先于在跑：一条失败就整轮判 failed', () => {
    const view = buildRunView([
      msg({
        stage: 'dispatching',
        agentName: 'cc',
        content: '派给 cc：一',
        detail: json({ subtaskId: 's1' }),
      }),
      msg({
        stage: 'dispatching',
        agentName: 'ds',
        content: '派给 ds：二',
        detail: json({ subtaskId: 's2' }),
      }),
      msg({
        stage: 'failed',
        agentName: 'cc',
        content: 'cc 执行未完成（无文件改动）',
        detail: json({ subtaskId: 's1', executionId: 'e1', verdict: 'fail' }),
      }),
    ])

    expect(view.lanes[0]?.state).toBe('failed')
    expect(view.lanes[0]?.verdict).toBe('fail')
    expect(view.outcome.state).toBe('failed')
  })
})

describe('buildRunView：计划清单（§4.4）', () => {
  it('按下发顺序列出子任务，状态直接来自对应 lane', () => {
    const view = buildRunView([
      msg({
        stage: 'planned',
        content: '计划 2 个步骤',
        detail: json({
          plan: [
            { id: 's1', title: '读仓库' },
            { id: 's2', title: '改测试' },
          ],
        }),
      }),
      msg({
        stage: 'dispatching',
        agentName: 'cc',
        content: '派给 cc',
        detail: json({ subtaskId: 's1' }),
      }),
      msg({
        stage: 'completed',
        agentName: 'cc',
        content: 'cc 完成',
        detail: json({ subtaskId: 's1', verdict: 'pass' }),
      }),
    ])

    expect(view.plan.map((item) => item.id)).toEqual(['s1', 's2'])
    expect(view.plan.map((item) => item.title)).toEqual(['读仓库', '改测试'])
    expect(view.plan.map((item) => item.state)).toEqual(['done', 'queued'])
  })

  it('重规划重复下发时按 id 去重，不重复列项', () => {
    const view = buildRunView([
      msg({
        stage: 'planned',
        content: '计划',
        detail: json({ plan: [{ id: 's1', title: '一' }] }),
      }),
      msg({
        stage: 'planned',
        content: '重规划',
        detail: json({ plan: [{ id: 's1', title: '一' }] }),
      }),
    ])

    expect(view.plan).toEqual([{ id: 's1', title: '一', state: 'queued' }])
  })

  it('没有计划时清单为空，老数据不会凭空造项', () => {
    const view = buildRunView([msg({ stage: 'tool', agentName: 'cc', content: 'git status' })])
    expect(view.plan).toEqual([])
  })
})

describe('laneIdleMs / laneElapsedMs：卡住与计时', () => {
  const running = (): ReturnType<typeof buildRunView> =>
    buildRunView([
      msg({
        stage: 'dispatching',
        agentName: 'cc',
        content: '派给 cc',
        detail: json({ subtaskId: 's1' }),
      }),
    ])

  it('在跑的轨道按最后一次动静算闲置时长', () => {
    const lane = running().lanes[0]
    if (lane === undefined) throw new Error('missing lane')
    const last = Date.parse(lane.steps.at(-1)?.createdAt ?? '')
    expect(laneIdleMs(lane, last + LANE_STALL_MS)).toBe(LANE_STALL_MS)
  })

  it('没有时钟（nowMs<=0）或已收尾时不做卡住判断', () => {
    const lane = running().lanes[0]
    if (lane === undefined) throw new Error('missing lane')
    expect(laneIdleMs(lane, 0)).toBeUndefined()
    expect(laneIdleMs({ ...lane, state: 'done' }, Date.now())).toBeUndefined()
  })

  it('在跑的轨道用真实时钟走，收尾后用记下的时长', () => {
    const lane = running().lanes[0]
    if (lane === undefined) throw new Error('missing lane')
    const started = Date.parse(lane.startedAt ?? '')
    expect(laneElapsedMs(lane, started + 5_000)).toBe(5_000)
    expect(laneElapsedMs(lane, 0)).toBeUndefined()
    expect(laneElapsedMs({ ...lane, state: 'done', elapsedMs: 1_500 }, 999_999)).toBe(1_500)
    expect(laneElapsedMs({ ...lane, state: 'queued' }, 999_999)).toBeUndefined()
  })
})

describe('toolRow：工具行折叠态', () => {
  it('旧数据把状态写在正文末尾时剥掉，命令搬到折叠行', () => {
    expect(toolRow('bash · completed', { command: 'git status' })).toEqual({
      title: 'bash',
      target: 'git status',
      busy: false,
    })
  })

  it('读文件用路径当折叠行内容', () => {
    expect(toolRow('read · completed', { path: 'src/auth/session.ts' })).toEqual({
      title: 'read',
      target: 'src/auth/session.ts',
      busy: false,
    })
  })

  it('还在跑（in_progress / pending）时 busy，供图标位画转圈', () => {
    expect(toolRow('bash · in_progress', { command: 'pnpm test' }).busy).toBe(true)
    expect(toolRow('bash', { status: 'pending' }).busy).toBe(true)
    expect(toolRow('bash', { status: 'completed' }).busy).toBe(false)
  })

  it('没有命令/路径时只留工具名，不会凭空造内容', () => {
    expect(toolRow('skill', undefined)).toEqual({ title: 'skill', busy: false })
  })

  it('标题里已经包含命令时不再重复，也不把普通词当状态剥掉', () => {
    expect(toolRow('运行命令 · ls', { command: 'ls' }).target).toBeUndefined()
    expect(toolRow('运行命令 · ls', undefined).title).toBe('运行命令 · ls')
  })
})

describe('stripToolWrapper：展开预览剥壳', () => {
  it('剥掉 read 工具的 path/type/content 外壳', () => {
    const wrapped = '<path>/a/b.py</path>\n<type>file</type>\n<content>\n1: x\n2: y'
    expect(stripToolWrapper(wrapped)).toBe('1: x\n2: y')
  })

  it('有收尾的 </content> 时一并去掉', () => {
    const wrapped = '<path>/a/b.py</path>\n<type>file</type>\n<content>\n1: x\n</content>'
    expect(stripToolWrapper(wrapped)).toBe('1: x')
  })

  it('普通输出原样返回', () => {
    expect(stripToolWrapper('git status\nclean')).toBe('git status\nclean')
  })

  it('只是碰巧以 <path> 开头、没有 <content> 时不剥', () => {
    const text = '<path>weird</path>\nnot a tool wrapper'
    expect(stripToolWrapper(text)).toBe(text)
  })
})

describe('answerIsLong：长回答折叠阈值', () => {
  it('短回答不折', () => {
    expect(answerIsLong('好的，我已经看完了。')).toBe(false)
  })

  it('字符数超限就折', () => {
    expect(answerIsLong('x'.repeat(ANSWER_COLLAPSE_CHARS))).toBe(true)
  })

  it('行数超限就折（报告类字符不多、行很多）', () => {
    const lines = Array.from({ length: ANSWER_COLLAPSE_LINES + 1 }, (_, i) => `第 ${i} 行`).join(
      '\n',
    )
    expect(lines.length).toBeLessThan(ANSWER_COLLAPSE_CHARS)
    expect(answerIsLong(lines)).toBe(true)
  })
})

describe('lane 副标题', () => {
  it('工具行带上命令，而不是只剩工具名', () => {
    const view = buildRunView([
      msg({
        stage: 'dispatching',
        agentName: 'dsh',
        content: '派给 dsh',
        detail: json({ subtaskId: 's1' }),
      }),
      msg({
        stage: 'tool',
        agentName: 'dsh',
        content: 'bash',
        detail: json({ command: 'git status', status: 'in_progress' }),
      }),
    ])
    expect(view.lanes[0]?.lastLine).toBe('bash · git status')
  })
})
