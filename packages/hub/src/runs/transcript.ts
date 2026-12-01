/**
 * transcript：每个 run 一份 append-only 的 JSONL。
 *
 * 它是「引擎真相」；`chat_messages` 只是可重建的 UI 投影。
 * 大对象不进 Pi 的上下文——Pi 用 `agent_transcript` 按页读。
 */
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'

export interface TranscriptEntry {
  readonly type: string
  readonly at: string
  readonly [key: string]: unknown
}

export function appendTranscript(
  ref: string,
  type: string,
  data: Record<string, unknown>,
  now: string = new Date().toISOString(),
): void {
  mkdirSync(dirname(ref), { recursive: true })
  appendFileSync(ref, `${JSON.stringify({ type, at: now, ...data })}\n`)
}

export interface TranscriptPage {
  readonly entries: TranscriptEntry[]
  readonly total: number
  readonly nextOffset: number | null
}

/** 按行分页读取（offset/limit 以「行」为单位）。 */
export function readTranscriptPage(
  ref: string,
  offset = 0,
  limit = 50,
): TranscriptPage {
  let text: string
  try {
    text = readFileSync(ref, 'utf8')
  } catch {
    return { entries: [], total: 0, nextOffset: null }
  }

  const lines = text.split('\n').filter((line) => line.trim() !== '')
  const slice = lines.slice(offset, offset + limit)
  const entries: TranscriptEntry[] = []
  for (const line of slice) {
    try {
      entries.push(JSON.parse(line) as TranscriptEntry)
    } catch {
      // 半行（进程被杀）跳过，不阻断分页
    }
  }

  const next = offset + limit
  return { entries, total: lines.length, nextOffset: next < lines.length ? next : null }
}
