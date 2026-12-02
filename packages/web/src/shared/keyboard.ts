/**
 * IME（输入法）组合输入守卫。
 *
 * 中文/日文输入法在选字时按 Enter 只是“上屏”，不是提交。`keydown` 的
 * `isComposing` 在主流浏览器为 true；少数环境只在 `keyCode` 上给 229。
 * 两者都认，避免把选字当发送/确认。
 */
export function isImeComposing(event: KeyboardEvent): boolean {
  return event.isComposing || event.keyCode === 229
}
