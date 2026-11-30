import type { Migration } from './001-init'

/**
 * 迁移 030：远程派发的人工确认（PLAN-CROSS-MACHINE-WORKSPACE P4）。
 *
 * `approval_id` 把一条派发意图和它等待的那次审批关联起来：
 * - 派发前没有审批 → 生成一条 `remote.send` 审批，意图进入 `waiting_approval`；
 * - 审批通过 → 调度器把意图放回 `pending`，执行器看到 `approved` 就直接发；
 * - 审批拒绝 → 执行器判失败。
 *
 * 只加一列，不动已有数据。
 */
export const MIGRATION_030_DISPATCH_APPROVAL: Migration = {
  id: '030-dispatch-approval',
  sql: `
ALTER TABLE dispatch_queue ADD COLUMN approval_id TEXT;
`,
}
