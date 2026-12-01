/**
 * HubAgent 的品牌标记：一个中心节点连着三个卫星——「本地把多个 Agent 编在一起」。
 *
 * 只描边、颜色取 `currentColor`：明暗两套主题不用维护两份资源，也不用引入图片依赖。
 * 侧栏品牌位与对话空态共用同一份路径，避免两处各画一版慢慢走形。
 */
export interface BrandMarkProps {
  size?: number
  class?: string
}

export function BrandMark(props: BrandMarkProps) {
  const size = (): number => props.size ?? 18
  return (
    <svg
      viewBox="0 0 24 24"
      width={size()}
      height={size()}
      fill="none"
      stroke="currentColor"
      stroke-width="1.7"
      stroke-linecap="round"
      class={props.class ?? ''}
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="2.7" />
      <circle cx="12" cy="4.2" r="1.7" />
      <circle cx="19" cy="17" r="1.7" />
      <circle cx="5" cy="17" r="1.7" />
      <path d="M12 6.6v2.7M14.3 13.7l3 2.2M9.7 13.7l-3 2.2" />
    </svg>
  )
}
