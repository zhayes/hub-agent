/**
 * 验收检查的类型。
 *
 * 从 `domain/entities.ts` 迁出：去掉与任务树绑定的 `executionId`，
 * 改为 `runId`——验收的对象是「一次 run」，不是一张任务图。
 */

export type VerificationKind =
  | 'command'
  | 'fileExists'
  | 'diffScope'
  | 'noUnexpectedChange'
  | 'llmReview'

export type VerificationVerdict = 'pass' | 'fail' | 'manual_required'

/** 可执行验收检查。自然语言不能单独作为验收条件。 */
export type VerificationCheck =
  | {
      kind: 'command'
      cmd: string
      timeoutMs: number
      expect: { exitCode: number | number[] }
    }
  | { kind: 'fileExists'; path: string }
  | { kind: 'diffScope'; allowedPaths: string[] }
  | { kind: 'noUnexpectedChange'; paths: string[] }
  | { kind: 'llmReview'; rubric: string; evidenceRefs: string[] }

export interface VerificationCheckResult {
  checkId: string
  kind: VerificationKind
  passed: boolean
  command?: string
  exitCode?: number
  /** 大文本一律存引用，不内联。 */
  outputRef?: string
  durationMs?: number
  /** llmReview 等无法自动判定的检查；verdict 会变成 manual_required。 */
  manualRequired?: boolean
}

export interface VerificationRun {
  id: string
  runId: string
  checks: VerificationCheckResult[]
  verdict: VerificationVerdict
  decidedBy: 'runtime' | 'brain' | 'human'
  createdAt: string
}
