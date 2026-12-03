import { describe, expect, it } from 'vitest'
import {
  type MarkdownParseCache,
  parseInline,
  parseMarkdown,
  parseMarkdownReusing,
} from '../src/components/ui/markdown-parse'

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

describe('parseMarkdownReusing', () => {
  const shape = (cache: MarkdownParseCache | undefined, text: string) =>
    parseMarkdownReusing(cache, text)

  it('流式追加时前面的块复用同一对象，只换掉尾部', () => {
    const first = shape(undefined, 'a\n\nb')
    const second = shape(first.cache, 'a\n\nb\n\nc')

    expect(second.blocks).toHaveLength(3)
    /* 前两块必须是同一批对象：`For` 才会复用它们的 DOM。 */
    expect(second.blocks[0]).toBe(first.blocks[0])
    expect(second.blocks[1]).toBe(first.blocks[1])
    expect(second.blocks[2]).not.toBe(first.blocks[1])
  })

  it('最后一个块变长时只替换它自己', () => {
    const first = shape(undefined, 'a\n\nb')
    const second = shape(first.cache, 'a\n\nb 长一点')

    expect(second.blocks[0]).toBe(first.blocks[0])
    expect(second.blocks[1]).not.toBe(first.blocks[1])
    expect(second.blocks[1]).toMatchObject({ kind: 'paragraph' })
  })

  it('中间内容变了就从该点起重建（前缀之外不再复用）', () => {
    const first = shape(undefined, 'a\n\nb')
    const second = shape(first.cache, 'a 改了\n\nb')

    /* 聊天是追加式的；中间修改属于少数情况，宁可重画也不能显示旧内容。 */
    expect(second.blocks[0]).not.toBe(first.blocks[0])
    expect(second.blocks[1]).not.toBe(first.blocks[1])
    const secondBlock = second.blocks[1]
    expect(secondBlock?.kind).toBe('paragraph')
  })

  it('块类型变了也不复用（同一位置的文字变成列表）', () => {
    const first = shape(undefined, 'a')
    const second = shape(first.cache, '- a')

    expect(second.blocks[0]).not.toBe(first.blocks[0])
    expect(second.blocks[0]).toMatchObject({ kind: 'list' })
  })
})
