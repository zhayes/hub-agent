import { createSignal } from 'solid-js'
import type { ChatModelSelection, ThinkingLevel } from '../../shared/api'

/**
 * 「创建一个新工作区」的交接单。
 *
 * 按钮在侧栏，草稿状态在对话页：两边不在同一棵子树里，而且点下去会从
 * `/chat/:id` 走到 `/chat`——对话页会被重建一次。所以这里存的不是“一次性请求”，
 * 而是**草稿会话本身的状态**：新实例挂载时直接读它，路径不会在中途丢掉。
 *
 * 它只传目录，不建会话：真正建线程发生在第一条消息发送时（`send`）。
 * `active` 另管一件事：草稿期间不要让 `/chat` 的“回到上次对话”把人顶回去。
 */
const [workspace, setWorkspace] = createSignal<string>()
const [active, setActive] = createSignal(false)
/**
 * 草稿期的派单范围（ADR 0038）。
 *
 * 会话建好前没有 `runSettings` 可存，但“开始新会话之前就能选 Agent”是合理的：
 * 先把选择放这里，`send` 建线程时一并带上。`begin` 不重置它——选目录可能发生在
 * 选完 Agent 之后；只有 `end()`（进了真实会话）才清回“全部”。
 */
const [agents, setAgents] = createSignal<string[]>([])

const MODEL_KEY = 'hubagent.chat.model'
const THINKING_KEY = 'hubagent.chat.thinkingLevel'

function readModel(): ChatModelSelection | undefined {
  try {
    const raw = localStorage.getItem(MODEL_KEY)
    if (raw === null || raw === '') return undefined
    const parsed: unknown = JSON.parse(raw)
    if (parsed === null || typeof parsed !== 'object') return undefined
    const record = parsed as Record<string, unknown>
    const providerId = typeof record['providerId'] === 'string' ? record['providerId'] : ''
    const modelId = typeof record['modelId'] === 'string' ? record['modelId'] : ''
    return providerId === '' || modelId === '' ? undefined : { providerId, modelId }
  } catch {
    return undefined
  }
}

function readThinking(): ThinkingLevel | undefined {
  try {
    const raw = localStorage.getItem(THINKING_KEY)
    return raw === 'off' ||
      raw === 'minimal' ||
      raw === 'low' ||
      raw === 'medium' ||
      raw === 'high' ||
      raw === 'xhigh' ||
      raw === 'max'
      ? raw
      : undefined
  } catch {
    return undefined
  }
}

/**
 * 上次用过的模型/思考档：仅作为新会话的初值，不作为「设置项」暴露。
 * 不随 `end()` 清空——下一个新会话默认沿用上次的选择。
 */
const [model, setModelSignal] = createSignal<ChatModelSelection | undefined>(readModel())
const [thinkingLevel, setThinkingSignal] = createSignal<ThinkingLevel | undefined>(readThinking())

function setModel(next: ChatModelSelection | undefined): void {
  setModelSignal(next)
  try {
    if (next === undefined) localStorage.removeItem(MODEL_KEY)
    else localStorage.setItem(MODEL_KEY, JSON.stringify(next))
  } catch {
    // localStorage 不可用时只存在内存
  }
}

function setThinkingLevel(next: ThinkingLevel | undefined): void {
  setThinkingSignal(next)
  try {
    if (next === undefined) localStorage.removeItem(THINKING_KEY)
    else localStorage.setItem(THINKING_KEY, next)
  } catch {
    // localStorage 不可用时只存在内存
  }
}

export const draft = {
  workspace,
  active,
  agents,
  setAgents,
  model,
  setModel,
  thinkingLevel,
  setThinkingLevel,
  begin: (path: string): void => {
    setWorkspace(path)
    setActive(true)
  },
  /** 第一条消息建好线程（或选中了别的会话）之后，草稿态结束。 */
  end: (): void => {
    setWorkspace(undefined)
    setActive(false)
    setAgents([])
  },
}
