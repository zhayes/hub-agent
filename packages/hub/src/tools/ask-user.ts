import { type Static, Type } from 'typebox'
import { type ModernTool, type ToolContext, toolText } from './types'

const params = Type.Object({
  question: Type.String(),
  options: Type.Optional(Type.Array(Type.String(), { description: '给用户的可选答案' })),
})

/** `ask_user`：问用户并阻塞等待回答（例如凭据失效、需要人工拍板）。 */
export function createAskUserTool(ctx: ToolContext): ModernTool {
  return {
    name: 'ask_user',
    label: 'Ask user',
    description:
      'Ask the human a question and wait for their answer. Use when blocked on credentials or a decision you cannot make.',
    promptSnippet: 'ask_user: 向用户提问并等待回答',
    parameters: params,
    execute: async (_id, raw: Static<typeof params>) => {
      const answer = await ctx.askUser(raw.question, raw.options)
      return toolText({ ok: true, answer })
    },
  }
}
