import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  agentStatusKey,
  detectLocale,
  formatDateTime,
  formatRelativeTime,
  isLocale,
  messageKeys,
  statusKey,
  translate,
} from '../src/shared/i18n'

describe('i18n', () => {
  it('detects zh/en and falls back to en-US', () => {
    expect(detectLocale(['zh-CN', 'en-US'])).toBe('zh-CN')
    expect(detectLocale(['en-GB'])).toBe('en-US')
    expect(detectLocale(['fr-FR'])).toBe('en-US')
    expect(isLocale('zh-CN')).toBe(true)
    expect(isLocale('fr-FR')).toBe(false)
  })

  it('has a complete dictionary for every key', () => {
    for (const key of messageKeys) {
      expect(translate('en-US', key).length).toBeGreaterThan(0)
      expect(translate('zh-CN', key).length).toBeGreaterThan(0)
    }
  })

  it('zh 文案不超出自托管中文字体子集', () => {
    // 子集只有 214 字，缺字会回退到系统字体、视觉上不一致。新增文案时改措辞
    // 或用 ASCII 术语，不要重新生成字体（见 docs/UI-SPEC.md）。
    const subsetPath = join(import.meta.dirname, '../src/assets/fonts/cjk-chars.txt')
    const subset = new Set(readFileSync(subsetPath, 'utf8').trim().split(''))
    const missing: string[] = []
    for (const key of messageKeys) {
      for (const char of translate('zh-CN', key)) {
        if (/[\u4e00-\u9fff]/.test(char) && !subset.has(char)) missing.push(`${key}:${char}`)
      }
    }
    expect(missing).toEqual([])
  })

  it('interpolates params and translates statuses', () => {
    expect(translate('en-US', 'commandExit', { code: 0 })).toBe('exit 0')
    expect(translate('zh-CN', 'commandExit', { code: 0 })).toBe('退出码 0')
    expect(translate('en-US', 'statusRunning')).toBe('running')
    expect(statusKey('waiting_approval')).toBe('statusWaitingOnYou')
    expect(statusKey('waiting_input')).toBe('statusWaitingInput')
    expect(statusKey('succeeded')).toBe('statusCompleted')
    expect(statusKey('idle')).toBe('statusIdle')
    expect(statusKey('offline')).toBe('statusOffline')
    expect(statusKey('pending')).toBe('statusPending')
    expect(statusKey('pass')).toBe('statusPass')
    expect(statusKey('not-a-status')).toBe('unknown')
  })

  it('Agent 状态用自己的一套映射，不落到「未知」', () => {
    expect(agentStatusKey('online')).toBe('statusOnline')
    expect(agentStatusKey('needs_auth')).toBe('statusNeedsAuth')
    expect(agentStatusKey('error')).toBe('statusAgentError')
    expect(agentStatusKey('disabled')).toBe('statusDisabled')
    expect(agentStatusKey('discovered')).toBe('statusDiscovered')
  })

  it('formats dates and relative time with Intl', () => {
    expect(formatDateTime('en-US', '2026-11-24T08:00:00.000Z')).toMatch(/2026/)
    expect(formatRelativeTime('en-US', new Date(Date.now() - 60_000).toISOString())).toMatch(
      /minute/,
    )
  })
})
