/**
 * Agent 最终回答的度量。
 *
 * `acp-run` 存证据时就按 16k 截断，并在末尾写一句
 * `…（已截断，原文共 N 字）`。这里把真实字数读回来，
 * 好让「目录」里的 chars 是真实规模，而不是截断后的长度。
 */

const TRUNCATED_MARKER = /\n…（已截断，原文共 (\d+) 字）\s*$/

export interface MeasuredResult {
  /** 原始文本（含截断标记，读的人需要知道它被截过）。 */
  text: string
  truncated: boolean
  /** 未截断时的真实字数。 */
  chars: number
}

export function measureResult(raw: string): MeasuredResult {
  const match = TRUNCATED_MARKER.exec(raw)
  if (match === null) return { text: raw, truncated: false, chars: raw.length }
  const total = Number.parseInt(match[1] ?? '', 10)
  return {
    text: raw,
    truncated: true,
    chars: Number.isFinite(total) ? total : raw.length,
  }
}
