/**
 * A2A wire 状态 ↔ `runs.status` 的映射（docs/REFACTOR-RUNS.md Step 6）。
 *
 * 两条边界：
 *   - A2A 没有 `blocked`；`input-required` / `auth-required` 是**可续**状态，
 *     不是终态，本地 run 仍然 `running`，只额外标记「需要人」；
 *   - 本地 run 是终态事实，映射只做一次（终态不可回退）。
 */

export type WireState =
  | 'submitted'
  | 'working'
  | 'input-required'
  | 'auth-required'
  | 'completed'
  | 'failed'
  | 'canceled'
  | 'rejected'
  | 'unknown'

/** SDK 的 `TaskState` 既可能是枚举数值，也可能是 `TASK_STATE_WORKING` 这样的名字。 */
export function wireStateOf(raw: unknown): WireState {
  if (typeof raw === 'number') {
    switch (raw) {
      case 1:
        return 'submitted'
      case 2:
        return 'working'
      case 3:
        return 'input-required'
      case 4:
        return 'completed'
      case 5:
        return 'canceled'
      case 6:
        return 'failed'
      case 7:
        return 'rejected'
      case 8:
        return 'auth-required'
      default:
        return 'unknown'
    }
  }
  if (typeof raw !== 'string') return 'unknown'
  const normalized = raw
    .trim()
    .replace(/^TASK_STATE_/i, '')
    .toLowerCase()
    .replace(/_/g, '-')
  switch (normalized) {
    case 'submitted':
      return 'submitted'
    case 'working':
      return 'working'
    case 'input-required':
      return 'input-required'
    case 'auth-required':
      return 'auth-required'
    case 'completed':
      return 'completed'
    case 'failed':
      return 'failed'
    case 'canceled':
    case 'cancelled':
      return 'canceled'
    case 'rejected':
      return 'rejected'
    default:
      return 'unknown'
  }
}

/** 终态：SDK 在这些状态上关闭流，重订阅也会被拒。 */
export function isWireTerminal(state: WireState): boolean {
  return state === 'completed' || state === 'failed' || state === 'canceled' || state === 'rejected'
}

/** 可续状态：对端在等人工，本地不要把它当失败。 */
export function isWireInterrupted(state: WireState): boolean {
  return state === 'input-required' || state === 'auth-required'
}

export interface RunOutcome {
  /** 非 null 表示该把本地 run 收敛到哪个终态。 */
  status: 'succeeded' | 'failed' | 'canceled' | null
  /** 对端在等人（本地保持 running，通知用户）。 */
  needsHuman: boolean
}

export function wireToRunOutcome(state: WireState): RunOutcome {
  switch (state) {
    case 'completed':
      return { status: 'succeeded', needsHuman: false }
    case 'failed':
    case 'rejected':
      return { status: 'failed', needsHuman: false }
    case 'canceled':
      return { status: 'canceled', needsHuman: false }
    case 'input-required':
    case 'auth-required':
      return { status: null, needsHuman: true }
    default:
      return { status: null, needsHuman: false }
  }
}

/** 入站：本地 run 结果 → 对外 wire 状态。 */
export function runStatusToWire(
  status: 'starting' | 'running' | 'succeeded' | 'failed' | 'canceled' | 'interrupted',
  options: { needsHuman?: boolean } = {},
): WireState {
  if (options.needsHuman === true) return 'input-required'
  switch (status) {
    case 'starting':
      return 'submitted'
    case 'running':
      return 'working'
    case 'succeeded':
      return 'completed'
    case 'canceled':
    case 'interrupted':
      return 'canceled'
    case 'failed':
      return 'failed'
  }
}
