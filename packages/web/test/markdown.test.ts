import { describe, expect, it } from 'vitest'
import { parseInline, parseMarkdown } from '../src/components/ui/markdown-parse'

describe('parseInline', () => {
  it('splits code, bold, emphasis and links', () => {
    expect(parseInline('a `b` **c** *d* [e](https://x.dev)')).toEqual([
      { kind: 'text', text: 'a ' },
      { kind: 'code', text: 'b' },
      { kind: 'text', text: ' ' },
      { kind: 'strong', text: 'c' },
      { kind: 'text', text: ' ' },
      { kind: 'em', text: 'd' },
      { kind: 'text', text: ' ' },
      { kind: 'link', text: 'e', href: 'https://x.dev' },
    ])
  })

  it('never turns an unsafe link into an anchor', () => {
    const tokens = parseInline('[x](javascript:alert(1))')
    expect(tokens.some((token) => token.kind === 'link')).toBe(false)
    expect(tokens.map((token) => token.text).join('')).toBe('[x](javascript:alert(1))')
  })
})

describe('parseMarkdown', () => {
  it('reads headings, paragraphs, lists, quotes and rules', () => {
    const blocks = parseMarkdown(
      [
        '# 标题',
        '',
        '第一段',
        '第二行',
        '',
        '- 一',
        '  - 一.一',
        '',
        '1. 甲',
        '2. 乙',
        '',
        '> 引用',
        '',
        '---',
      ].join('\n'),
    )

    expect(blocks.map((block) => block.kind)).toEqual([
      'heading',
      'paragraph',
      'list',
      'list',
      'quote',
      'rule',
    ])
    const bullets = blocks[2]
    expect(bullets?.kind === 'list' && bullets.ordered).toBe(false)
    expect(bullets?.kind === 'list' && bullets.items.map((item) => item.depth)).toEqual([0, 1])
    const numbered = blocks[3]
    expect(numbered?.kind === 'list' && numbered.ordered).toBe(true)
    const paragraph = blocks[1]
    expect(paragraph?.kind === 'paragraph' && paragraph.tokens).toEqual([
      { kind: 'text', text: '第一段\n第二行' },
    ])
  })

  it('keeps fenced code verbatim, including a language label', () => {
    const blocks = parseMarkdown(['说明', '```ts', 'const a = 1', '```', '尾'].join('\n'))
    expect(blocks).toEqual([
      { kind: 'paragraph', tokens: [{ kind: 'text', text: '说明' }] },
      { kind: 'code', language: 'ts', body: 'const a = 1' },
      { kind: 'paragraph', tokens: [{ kind: 'text', text: '尾' }] },
    ])
  })

  it('does not swallow the tail of an unclosed fence', () => {
    const blocks = parseMarkdown(['```sh', 'echo hi'].join('\n'))
    expect(blocks).toEqual([{ kind: 'code', language: 'sh', body: 'echo hi' }])
  })

  it('parses pipe tables', () => {
    const blocks = parseMarkdown(['| 项 | 结论 |', '| --- | --- |', '| a | 通过 |'].join('\n'))
    expect(blocks).toHaveLength(1)
    const table = blocks[0]
    expect(table?.kind).toBe('table')
    if (table?.kind !== 'table') return
    expect(table.header).toHaveLength(2)
    expect(table.rows).toHaveLength(1)
    expect(table.rows[0]?.[1]).toEqual([{ kind: 'text', text: '通过' }])
  })

  it('treats unknown syntax as prose instead of dropping it', () => {
    expect(parseMarkdown('<div>hi</div>')).toEqual([
      { kind: 'paragraph', tokens: [{ kind: 'text', text: '<div>hi</div>' }] },
    ])
  })
})
