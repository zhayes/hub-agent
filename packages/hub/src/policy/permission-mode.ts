/**
 * 会话权限档位。
 *
 * 从 `domain/status.ts` 迁出：任务域（goal/task/subtask/execution）已整体删除，
 * 但沙箱与工具授权仍然需要这一档语义，所以它单独活在这里。
 *
 * - `read-only`：只读，变更类工具拒绝；
 * - `workspace-write`：可在 workspace 内修改（沙箱兜底），不逐次确认；
 * - `full`：全部放行，仍不突破沙箱边界。
 */
export const PERMISSION_MODES = ['read-only', 'workspace-write', 'full'] as const

export type PermissionMode = (typeof PERMISSION_MODES)[number]

export function isPermissionMode(value: unknown): value is PermissionMode {
  return typeof value === 'string' && (PERMISSION_MODES as readonly string[]).includes(value)
}
