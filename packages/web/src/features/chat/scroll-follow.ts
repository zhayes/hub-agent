/**
 * 会话滚动的「跟底意图」（借鉴 dsh 的 `use-scroll-follow`）。
 *
 * 只做一件事：**内容变长时要不要跟着滚**由意图决定，不由「又有新消息了」决定。
 *
 * 旧实现的 bug：每来一帧 SSE 就 `scrollTop = scrollHeight`。用户往上翻历史时，
 * 任何后台更新都会把他拽回底部——读不下去。
 *
 * 意图规则（与 dsh 同一条口径，去掉平滑动画以免内容增长时争抢滚动位置）：
 * - 贴底（距底 ≤ `threshold`）即视为「跟随」；离开底部即放弃跟随。
 * - 位置变化由真实滚动事件采样；程序自己滚到底也会落进「贴底」分支。
 * - 只有显式动作（发送 / 回答 / 打开会话）才强制回到底部。
 */

const FOLLOW_THRESHOLD = 24

export interface FollowScroll {
  /** 绑到滚动容器（Solid `ref` 回调）。 */
  attach: (element: HTMLDivElement | undefined) => void
  /** 内容变化后调用：跟随中才贴底；用 rAF 合并同一帧的多次调用。 */
  sync: () => void
  /** 明确的「看最新」：回到顶部并恢复跟随。 */
  jump: () => void
  /** 放弃跟随（例如上方插入更早内容，视口要保持不动）。 */
  suspend: () => void
  /** 当前是否跟随底部。 */
  following: () => boolean
}

export function createFollowScroll(): FollowScroll {
  let element: HTMLDivElement | undefined
  let following = true
  let frame: number | undefined

  const nearBottom = (target: HTMLDivElement): boolean =>
    target.scrollHeight - target.scrollTop - target.clientHeight <= FOLLOW_THRESHOLD

  const onScroll = (): void => {
    if (element === undefined) return
    following = nearBottom(element)
  }

  const apply = (): void => {
    frame = undefined
    if (!following || element === undefined) return
    const target = element.scrollHeight - element.clientHeight
    if (target <= 0) return
    if (Math.abs(element.scrollTop - target) > 1) element.scrollTop = target
  }

  const onResize = (): void => {
    if (frame === undefined) frame = requestAnimationFrame(apply)
  }

  const detach = (): void => {
    element?.removeEventListener('scroll', onScroll)
    window.removeEventListener('resize', onResize)
    if (frame !== undefined) cancelAnimationFrame(frame)
    frame = undefined
    element = undefined
  }

  const attach = (next: HTMLDivElement | undefined): void => {
    if (element === next) return
    detach()
    if (next === undefined) return
    element = next
    next.addEventListener('scroll', onScroll, { passive: true })
    /* 窗口变窄/变高时，同样的内容会变矮：跟随中就该继续贴着底。 */
    window.addEventListener('resize', onResize)
    following = nearBottom(next)
  }

  return {
    attach,
    sync: () => {
      if (frame === undefined) frame = requestAnimationFrame(apply)
    },
    jump: () => {
      following = true
      if (element === undefined) return
      cancelAnimationFrame(frame ?? 0)
      frame = undefined
      element.scrollTop = element.scrollHeight - element.clientHeight
    },
    suspend: () => {
      following = false
      if (frame !== undefined) cancelAnimationFrame(frame)
      frame = undefined
    },
    following: () => following,
  }
}
