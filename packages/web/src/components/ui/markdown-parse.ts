/**
 * 助手回复里的 Markdown 子集解析（纯函数，无 JSX）。
 *
 * 为什么自己解析：仓库的 UI 依赖白名单里没有 markdown 库（AGENTS.md），
 * 而 Agent 的最终回答本来就是 Markdown。以前 RichText 只拆 ``` 代码块，
 * 标题、列表、表格、加粗全部以原字符显示，结论页看起来像「一整段 md 字符」。
 *
 * 覆盖范围（够用即可，不追求 CommonMark 全量）：
 *   - ATX 标题、段落、引用、分隔线
 *   - 有序 / 无序列表（按缩进分层）
 *   - 围栏代码块（``` 或 ~~~）
 *   - 管道表格
 *   - 行内：`code`、**strong**、*em*、[text](https://…)
 *
 * 安全：链接只放行 http/https，其余按纯文本渲染，避免 `javascript:` 之类被点开。
 */

export type InlineToken =
  | { kind: 'text'; text: string }
  | { kind: 'code'; text: string }
  | { kind: 'strong'; text: string }
  | { kind: 'em'; text: string }
  | { kind: 'link'; text: string; href: string }

export interface ListItem {
  /** 0 = 顶层；每级缩进 2~4 空格。 */
  depth: number
  checked?: boolean
  tokens: InlineToken[]
}

export type MarkdownBlock =
  | { kind: 'heading'; level: number; tokens: InlineToken[] }
  | { kind: 'paragraph'; tokens: InlineToken[] }
  | { kind: 'list'; ordered: boolean; items: ListItem[] }
  | { kind: 'quote'; tokens: InlineToken[] }
  | { kind: 'code'; language: string; body: string }
  | { kind: 'table'; header: InlineToken[][]; rows: InlineToken[][][] }
  | { kind: 'rule' }

const FENCE = /^(```|~~~)(.*)$/
const HEADING = /^(#{1,6})\s+(.*)$/
const RULE = /^\s*([-*_])\s*(?:\1\s*){2,}$/
const BULLET = /^(\s*)([-*+])\s+(.*)$/
const ORDERED = /^(\s*)(\d{1,9})[.)]\s+(.*)$/
const QUOTE = /^\s*>\s?(.*)$/
const TABLE_DIVIDER = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/

/** 行内标记 → token。先切代码，避免 `**` 出现在代码里被当成加粗。 */
export function parseInline(text: string): InlineToken[] {
  const tokens: InlineToken[] = []
  let rest = text
  while (rest.length > 0) {
    const code = /`([^`]+)`/.exec(rest)
    const link = /\[([^\]]+)\]\(([^)\s]+)\)/.exec(rest)
    const strong = /\*\*([^*]+)\*\*|__([^_]+)__/.exec(rest)
    const em = /\*([^*\n]+)\*|_([^_\n]+)_/.exec(rest)

    const candidates = [code, link, strong, em]
      .filter((match): match is RegExpExecArray => match !== null)
      .sort((a, b) => a.index - b.index)
    const next = candidates[0]
    if (next === undefined) {
      tokens.push({ kind: 'text', text: rest })
      break
    }
    if (next.index > 0) tokens.push({ kind: 'text', text: rest.slice(0, next.index) })
    const matched = next[0]
    if (next === code) {
      tokens.push({ kind: 'code', text: next[1] ?? '' })
    } else if (next === link) {
      const href = next[2] ?? ''
      if (/^https?:\/\//i.test(href)) {
        tokens.push({ kind: 'link', text: next[1] ?? href, href })
      } else {
        /* 不认识的协议（javascript: / data: …）按纯文本显示，绝不生成可点链接。 */
        tokens.push({ kind: 'text', text: matched })
      }
    } else if (next === strong) {
      tokens.push({ kind: 'strong', text: next[1] ?? next[2] ?? '' })
    } else {
      tokens.push({ kind: 'em', text: next[1] ?? next[2] ?? '' })
    }
    rest = rest.slice(next.index + matched.length)
  }
  return tokens
}

function parseTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '')
  return trimmed.split('|').map((cell) => cell.trim())
}

/** Markdown 文本 → 可渲染的块。未知语法一律当段落，宁可多显示也不吞内容。 */
export function parseMarkdown(text: string): MarkdownBlock[] {
  const blocks: MarkdownBlock[] = []
  const lines = text.split('\n')
  let paragraph: string[] = []

  const flushParagraph = (): void => {
    if (paragraph.length === 0) return
    blocks.push({ kind: 'paragraph', tokens: parseInline(paragraph.join('\n')) })
    paragraph = []
  }

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? ''

    const fence = FENCE.exec(line.trim())
    if (fence !== null) {
      flushParagraph()
      const marker = fence[1] ?? '```'
      const body: string[] = []
      let cursor = index + 1
      for (; cursor < lines.length; cursor += 1) {
        if ((lines[cursor] ?? '').trim().startsWith(marker)) break
        body.push(lines[cursor] ?? '')
      }
      blocks.push({
        kind: 'code',
        language: (fence[2] ?? '').trim().split(/\s+/)[0] ?? '',
        body: body.join('\n'),
      })
      /* 未闭合的围栏到文末为止：内容照常显示，不丢尾部。 */
      index = cursor
      continue
    }

    if (line.trim() === '') {
      flushParagraph()
      continue
    }

    const heading = HEADING.exec(line)
    if (heading !== null) {
      flushParagraph()
      blocks.push({
        kind: 'heading',
        level: (heading[1] ?? '#').length,
        tokens: parseInline(heading[2] ?? ''),
      })
      continue
    }

    if (RULE.test(line)) {
      flushParagraph()
      blocks.push({ kind: 'rule' })
      continue
    }

    if (QUOTE.test(line)) {
      flushParagraph()
      const quoted: string[] = []
      while (index < lines.length) {
        const match = QUOTE.exec(lines[index] ?? '')
        if (match === null) break
        quoted.push(match[1] ?? '')
        index += 1
      }
      index -= 1
      blocks.push({ kind: 'quote', tokens: parseInline(quoted.join('\n')) })
      continue
    }

    /* 表格：表头行 + 分隔行 + 连续的数据行。 */
    const nextLine = lines[index + 1] ?? ''
    if (line.trim().startsWith('|') && TABLE_DIVIDER.test(nextLine)) {
      flushParagraph()
      const header = parseTableRow(line).map((cell) => parseInline(cell))
      const rows: InlineToken[][][] = []
      let cursor = index + 2
      for (; cursor < lines.length; cursor += 1) {
        const row = lines[cursor] ?? ''
        if (!row.trim().startsWith('|')) break
        rows.push(parseTableRow(row).map((cell) => parseInline(cell)))
      }
      blocks.push({ kind: 'table', header, rows })
      index = cursor - 1
      continue
    }

    const bullet = BULLET.exec(line)
    const ordered = ORDERED.exec(line)
    if (bullet !== null || ordered !== null) {
      flushParagraph()
      const isOrdered = ordered !== null
      const items: ListItem[] = []
      let cursor = index
      for (; cursor < lines.length; cursor += 1) {
        const current = lines[cursor] ?? ''
        const bulletMatch = BULLET.exec(current)
        const orderedMatch = ORDERED.exec(current)
        const match = isOrdered ? orderedMatch : bulletMatch
        if (match === null) break
        const leading = (match[1] ?? '').replace(/\t/g, '  ').length
        const body = match[3] ?? ''
        const task = /^\[( |x|X)\]\s+(.*)$/.exec(body)
        items.push({
          depth: Math.min(3, Math.floor(leading / 2)),
          ...(task === null ? {} : { checked: task[1] !== ' ' }),
          tokens: parseInline(task === null ? body : (task[2] ?? '')),
        })
      }
      blocks.push({ kind: 'list', ordered: isOrdered, items })
      index = cursor - 1
      continue
    }

    paragraph.push(line)
  }

  flushParagraph()
  return blocks
}

/** 块的内容签名：内容（含类型与行内结构）等价即视为同一个块。 */
function tokensSignature(tokens: readonly InlineToken[]): string {
  let out = ''
  for (const token of tokens) {
    const href = token.kind === 'link' ? token.href : ''
    out += `${token.kind}\u0001${href}\u0001${token.text}\u0002`
  }
  return out
}

function blockSignature(block: MarkdownBlock): string {
  switch (block.kind) {
    case 'heading':
      return `heading:${block.level}:${tokensSignature(block.tokens)}`
    case 'paragraph':
      return `paragraph:${tokensSignature(block.tokens)}`
    case 'list':
      return `list:${block.ordered ? 1 : 0}:${block.items
        .map(
          (item) =>
            `${item.depth}:${item.checked === true ? 1 : 0}:${tokensSignature(item.tokens)}`,
        )
        .join('\u0003')}`
    case 'quote':
      return `quote:${tokensSignature(block.tokens)}`
    case 'code':
      return `code:${block.language}:${block.body}`
    case 'table':
      return `table:${block.header.map(tokensSignature).join('\u0003')}#${block.rows
        .map((row) => row.map(tokensSignature).join('\u0004'))
        .join('\u0003')}`
    case 'rule':
      return 'rule'
  }
}

/** 上一次解析的结果，用于跨帧复用没变的块。 */
export interface MarkdownParseCache {
  readonly blocks: readonly MarkdownBlock[]
  readonly signatures: readonly string[]
}

/**
 * 增量解析：内容没变的块**复用上一次的对象**（连带行内 token）。
 *
 * 流式输出时每帧都会重新解析全文，产出的都是新对象；`<For>` 按引用比较，
 * 于是整篇 DOM（含代码块、表格）会被重建。这里把相同的块换回旧对象，
 * 流式只会重建真正变了的那一块（通常是正在写的尾部）。
 *
 * 只做**前缀**对齐：聊天里的文本基本只在尾部增长；中间插入时从插入点起重建一次。
 */
export function parseMarkdownReusing(
  previous: MarkdownParseCache | undefined,
  text: string,
): { blocks: MarkdownBlock[]; cache: MarkdownParseCache } {
  const parsed = parseMarkdown(text)
  const signatures = parsed.map(blockSignature)
  const blocks = parsed.slice()
  if (previous !== undefined) {
    const limit = Math.min(previous.blocks.length, parsed.length)
    for (let index = 0; index < limit; index += 1) {
      if (previous.signatures[index] !== signatures[index]) break
      const reused = previous.blocks[index]
      if (reused !== undefined) blocks[index] = reused
    }
  }
  /* 缓存存的是**复用后的**数组：下一帧要和当前渲染的同一批对象对齐。 */
  return { blocks, cache: { blocks, signatures } }
}
