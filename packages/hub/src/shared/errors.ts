/**
 * 稳定错误码。对外（CLI --json / HTTP）只能暴露这里的 code，
 * 不允许把底层异常类型泄漏出去。
 */
export type ErrorCode =
  | 'CONFIG_INVALID'
  | 'LOCK_HELD'
  | 'NOT_FOUND'
  | 'BUDGET_EXHAUSTED'
  | 'ACTION_REJECTED'
  | 'BRAIN_UNAVAILABLE'
  | 'VERIFICATION_FAILED'
  | 'LEASE_CONFLICT'
  | 'DELIVERY_CONFLICT'
  | 'HOME_NOT_WRITABLE'
  | 'NODE_TOO_OLD'
  | 'SANDBOX_UNAVAILABLE'
  | 'SANDBOX_NOT_PROVISIONED'
  | 'SANDBOX_DENIED'
  | 'AGENT_HOST_FAILED'
  | 'ADAPTER_INCOMPATIBLE'
  | 'NO_AGENT_AVAILABLE'
  | 'DOCTOR_FAILED'
  | 'DB_UNAVAILABLE'
  | 'EVENT_REJECTED'
  | 'REPLAY_REJECTED'
  | 'PROJECTION_MISMATCH'
  /* 跨机连接（PLAN-A2A-CONNECTIONS §4.11） */
  | 'A2A_TLS_REQUIRED'
  | 'A2A_TLS_UNTRUSTED'
  | 'A2A_CERT_CHANGED'
  | 'A2A_UNREACHABLE'
  | 'A2A_VERSION_UNSUPPORTED'
  | 'A2A_AUTH_FAILED'
  | 'A2A_NEEDS_CLIENT_CERT'
  | 'A2A_TOKEN_UNREADABLE'
  | 'A2A_BUSY'
  | 'NO_AGENT_CONFIGURED'
  | 'WORKSPACE_NOT_CONFIGURED'
  /* 跨机工作区准入（PLAN-CROSS-MACHINE-WORKSPACE §4） */
  | 'WORKSPACE_MODE_REJECTED'
  | 'SECRETS_REJECTED'
  | 'WORKSPACE_TOO_LARGE'
  | 'WORKSPACE_INVALID'
  | 'A2A_LISTENER_FAILED'
  | 'UNEXPECTED'

export class HubError extends Error {
  readonly code: ErrorCode
  readonly details: unknown

  constructor(code: ErrorCode, message: string, details?: unknown) {
    super(message)
    this.name = 'HubError'
    this.code = code
    this.details = details
  }

  toJSON(): { code: ErrorCode; message: string; details?: unknown } {
    return this.details === undefined
      ? { code: this.code, message: this.message }
      : { code: this.code, message: this.message, details: this.details }
  }
}

export function isErrnoWithCode(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === code
  )
}
