import type { JSX } from '@solidjs/web'
import { For, Show } from 'solid-js'
import { CodeBlock } from './CodeBlock'
import { type InlineToken, type MarkdownBlock, parseMarkdown } from './markdown-parse'

export interface MarkdownProps {
  text: string
  copyLabel: string
  /** 流式输出时，光标挂在最后一个段落的末尾。 */
  streaming?: boolean
  /** 计划/结果类内容比用户正文安静一档。 */
  quiet?: boolean
}

const bodyText = 'whitespace-pre-wrap text-body leading-relaxed'

/** 正文入口（保留旧名）：代码块交给 CodeBlock，其余按 Markdown 块渲染。 */
export interface RichTextProps extends MarkdownProps {
  caret?: JSX.Element
}

export function RichText(props: RichTextProps) {
  return (
    <Markdown
      text={props.text}
      copyLabel={props.copyLabel}
      {...(props.streaming === undefined ? {} : { streaming: props.streaming })}
      {...(props.quiet === undefined ? {} : { quiet: props.quiet })}
    />
  )
}

function tone(quiet: boolean): string {
  return quiet ? 'text-ink-2' : 'text-ink'
}

/** 行内标记 → JSX。链接只在前端展示，始终新窗口打开且带 noreferrer。 */
function Inline(props: { tokens: readonly InlineToken[] }): JSX.Element {
  return (
    <For each={props.tokens}>
      {(token) => {
        if (token.kind === 'code') {
          return (
            <code class="rounded-[3px] bg-subtle px-1 py-0.5 font-mono text-[0.92em] text-ink-2">
              {token.text}
            </code>
          )
        }
        if (token.kind === 'strong') {
          return <strong class="font-semibold text-ink">{token.text}</strong>
        }
        if (token.kind === 'em') {
          return <em class="italic">{token.text}</em>
        }
        if (token.kind === 'link') {
          return (
            <a
              class="text-accent underline underline-offset-2 hover:text-ink"
              href={token.href}
              target="_blank"
              rel="noreferrer noopener"
            >
              {token.text}
            </a>
          )
        }
        return token.text
      }}
    </For>
  )
}

function headingClass(level: number): string {
  if (level <= 1) return 'text-title font-semibold'
  if (level === 2) return 'text-subtitle font-semibold'
  if (level === 3) return 'text-meta font-semibold'
  return 'text-meta font-medium'
}

/**
 * 助手回复的 Markdown 渲染（子集，见 `markdown.ts`）。
 *
 * 排版沿用正文：`text-body leading-relaxed`、最大 72ch；标题只加粗降级，
 * 不引入新的字号梯度，避免对话里出现「小页面」。
 */
export function Markdown(props: MarkdownProps) {
  const blocks = (): MarkdownBlock[] => parseMarkdown(props.text)
  const lastParagraph = (): number => {
    const list = blocks()
    for (let index = list.length - 1; index >= 0; index -= 1) {
      if (list[index]?.kind === 'paragraph') return index
    }
    return -1
  }

  return (
    <div class={`flex max-w-[72ch] flex-col gap-2.5 ${tone(props.quiet === true)}`}>
      <For each={blocks()}>
        {(block, index) => {
          switch (block.kind) {
            case 'heading':
              return (
                <p class={`mt-1 ${headingClass(block.level)}`}>
                  <Inline tokens={block.tokens} />
                </p>
              )
            case 'paragraph':
              return (
                <p class={bodyText}>
                  <Inline tokens={block.tokens} />
                  <Show when={props.streaming === true && index() === lastParagraph()}>
                    <span
                      class="hx-caret ml-0.5 inline-block h-[1.05em] w-[2px] translate-y-[0.15em] bg-accent align-baseline"
                      aria-hidden="true"
                    />
                  </Show>
                </p>
              )
            case 'list':
              return (
                <ul class="m-0 flex list-none flex-col gap-1 p-0">
                  <For each={block.items}>
                    {(item, index) => (
                      <li
                        class={`flex items-start gap-2 ${bodyText}`}
                        style={{ 'padding-left': `${item.depth * 16}px` }}
                      >
                        <span class="shrink-0 tabular-nums text-ink-3">
                          {block.ordered ? `${index() + 1}.` : '\u2022'}
                        </span>
                        <span class="min-w-0 flex-1">
                          <Inline tokens={item.tokens} />
                        </span>
                      </li>
                    )}
                  </For>
                </ul>
              )
            case 'quote':
              return (
                <blockquote class="m-0 border-l-2 border-line-strong pl-3 text-ink-2">
                  <span class={bodyText}>
                    <Inline tokens={block.tokens} />
                  </span>
                </blockquote>
              )
            case 'code':
              return (
                <CodeBlock
                  code={block.body}
                  copyLabel={props.copyLabel}
                  {...(block.language === '' ? {} : { language: block.language })}
                />
              )
            case 'table':
              return (
                <div class="overflow-x-auto rounded-control border border-line">
                  <table class="w-full border-collapse text-badge">
                    <thead>
                      <tr class="bg-subtle">
                        <For each={block.header}>
                          {(cell) => (
                            <th class="border-b border-line px-2.5 py-1.5 text-left font-medium text-ink">
                              <Inline tokens={cell} />
                            </th>
                          )}
                        </For>
                      </tr>
                    </thead>
                    <tbody>
                      <For each={block.rows}>
                        {(row) => (
                          <tr>
                            <For each={row}>
                              {(cell) => (
                                <td class="border-b border-line/60 px-2.5 py-1.5 align-top text-ink-2">
                                  <Inline tokens={cell} />
                                </td>
                              )}
                            </For>
                          </tr>
                        )}
                      </For>
                    </tbody>
                  </table>
                </div>
              )
            case 'rule':
              return <hr class="my-1 border-0 border-t border-line" />
            default:
              return null
          }
        }}
      </For>
    </div>
  )
}
