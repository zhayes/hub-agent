import type { ErrorCode } from '../shared/errors'
import type { InboundPolicy } from '../storage/queries/a2a-remotes'

/**
 * 入站工作区准入（PLAN-CROSS-MACHINE-WORKSPACE §4 闸 1）。
 *
 * 纯函数：只回答“这条请求在这台机器上能不能接”，不做任何 IO。
 * 单独抽出来是为了让 P1 的远端与 P0 的闸门共用同一套判断，也便于穷举用例。
 */

/** 请求方声明的形态；老请求没有声明，等价于 `repo`。 */
export interface InboundWorkspaceRequest {
  mode: 'repo' | 'snapshot'
  /** `included` 表示快照里含 `.env*` / `*.pem` / `id_*` 一类敏感文件。 */
  secrets: 'none' | 'included'
  /** 发送方平台标识（`darwin-arm64` 一类），仅记录用，不在这里做拒绝。 */
  platform?: string
  /** 快照压缩后的字节数；`repo` 请求不带。 */
  bytes?: number
  /** 快照 artifact 引用（字节不进 payload）。 */
  ref?: string
  sha256?: string
  files?: number
}

/** 没有声明工作区的请求 = 接收方自己开仓库 worktree 的旧行为。 */
export const REPO_WORKSPACE_REQUEST: InboundWorkspaceRequest = { mode: 'repo', secrets: 'none' }

export interface AdmissionRejection {
  code: ErrorCode
  message: string
}

/**
 * 三道准入，任何一条不满足都拒绝，**不降级**：
 *   1. 工作区模式必须与接收方设置一致；
 *   2. 接收方不接受敏感文件时，携带敏感文件的请求整条拒绝（不是剔除）；
 *   3. 快照体积不得超过上限。
 *
 * 平台不在这里拒绝：ADR 0040 §2.4/§4 明确允许跨 OS，跨平台噪声由回传路径白名单挡；
 * 平台只随请求带上用于展示与排障。
 */
export function admitInboundWorkspace(
  policy: InboundPolicy,
  request: InboundWorkspaceRequest,
): AdmissionRejection | undefined {
  if (request.mode !== policy.workspaceMode) {
    return {
      code: 'WORKSPACE_MODE_REJECTED',
      message:
        policy.workspaceMode === 'repo'
          ? '接收方只接受仓库模式，不接受工作区快照'
          : '接收方只接受工作区快照，不接受仓库模式委托',
    }
  }
  if (request.secrets === 'included' && policy.secretsMode === 'deny') {
    return {
      code: 'SECRETS_REJECTED',
      message: '接收方不接受携带敏感文件的工作区',
    }
  }
  if (request.bytes !== undefined && request.bytes > policy.maxWorkspaceBytes) {
    return {
      code: 'WORKSPACE_TOO_LARGE',
      message: `工作区 ${formatBytes(request.bytes)} 超过接收方上限 ${formatBytes(policy.maxWorkspaceBytes)}`,
    }
  }
  return undefined
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${bytes} B`
}
