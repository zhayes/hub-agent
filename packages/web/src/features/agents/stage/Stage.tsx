import { createEffect, onCleanup, onSettled } from 'solid-js'
import type { AgentActivityResponse } from '../../../shared/api'
import { createStageController, type StageController } from './controller'
import './stage.css'

/**
 * 调度台画布（v10 传送带）。
 *
 * 静态骨架用 JSX 写（背景、机身、落料口的层次由 CSS 管），
 * 会动的部分（Agent 位、货箱、吊索、刻度）交给控制器按 id diff 维护：
 * 每帧只改 `style.left/top`，不重建 DOM，入场光环与 hover 不会被打断。
 */

export interface StageProps {
  data: () => AgentActivityResponse | undefined
  /** `现在 · 12:28` 的文案由页面按 locale 组装。 */
  nowLabel: (clock: string) => string
}

export function Stage(props: StageProps) {
  let stageEl: HTMLDivElement | undefined
  let wiresEl: SVGSVGElement | undefined
  let machineEl: HTMLDivElement | undefined
  let scaleEl: HTMLDivElement | undefined
  let chuteEl: HTMLDivElement | undefined
  let chuteTagEl: HTMLSpanElement | undefined
  let cargoEl: HTMLDivElement | undefined
  let rigEl: HTMLDivElement | undefined

  let controller: StageController | undefined

  onSettled(() => {
    if (
      stageEl === undefined ||
      wiresEl === undefined ||
      machineEl === undefined ||
      scaleEl === undefined ||
      chuteEl === undefined ||
      chuteTagEl === undefined ||
      cargoEl === undefined ||
      rigEl === undefined
    ) {
      return
    }
    controller = createStageController(
      {
        stage: stageEl,
        wires: wiresEl,
        machine: machineEl,
        scale: scaleEl,
        chute: chuteEl,
        chuteTag: chuteTagEl,
        cargo: cargoEl,
        rig: rigEl,
      },
      { now: (clock) => props.nowLabel(clock) },
    )
    const current = props.data()
    if (current !== undefined) controller.setData(current)
  })

  createEffect(
    () => props.data(),
    (snapshot) => {
      if (snapshot !== undefined) controller?.setData(snapshot)
    },
  )

  onCleanup(() => {
    controller?.destroy()
    controller = undefined
  })

  return (
    <div class="hx-stage" ref={stageEl}>
      <svg
        class="bg"
        viewBox="0 0 1600 900"
        preserveAspectRatio="xMidYMid slice"
        aria-hidden="true"
      >
        <defs>
          <radialGradient id="hx-stage-bg-fade" cx="52%" cy="46%" r="58%">
            <stop offset="0" stop-color="#fff" stop-opacity="1" />
            <stop offset="0.5" stop-color="#fff" stop-opacity="0.6" />
            <stop offset="1" stop-color="#fff" stop-opacity="0" />
          </radialGradient>
          <mask id="hx-stage-bg-mask">
            <rect width="1600" height="900" fill="url(#hx-stage-bg-fade)" />
          </mask>
        </defs>
        <g mask="url(#hx-stage-bg-mask)">
          <ellipse
            class="lane far"
            cx="1330"
            cy="120"
            rx="430"
            ry="140"
            transform="rotate(-8 1330 120)"
          />
          <ellipse
            class="tread far"
            cx="1330"
            cy="120"
            rx="430"
            ry="140"
            transform="rotate(-8 1330 120)"
          />
          <path
            class="lane far"
            d="M-140 268 C 190 268 250 176 566 176 C 862 176 906 262 1210 262 C 1372 262 1462 230 1580 224"
          />
          <path
            class="tread far"
            d="M-140 268 C 190 268 250 176 566 176 C 862 176 906 262 1210 262 C 1372 262 1462 230 1580 224"
          />
          <path
            class="lane"
            d="M-140 542 C 250 542 312 404 636 404 C 954 404 996 526 1292 526 C 1414 526 1492 490 1580 484"
          />
          <path
            class="tread"
            d="M-140 542 C 250 542 312 404 636 404 C 954 404 996 526 1292 526 C 1414 526 1492 490 1580 484"
          />
          <ellipse
            class="lane far"
            cx="-30"
            cy="700"
            rx="300"
            ry="104"
            transform="rotate(10 -30 700)"
          />
          <ellipse
            class="tread far"
            cx="-30"
            cy="700"
            rx="300"
            ry="104"
            transform="rotate(10 -30 700)"
          />
        </g>
      </svg>

      <svg class="wires" ref={wiresEl} aria-hidden="true" />

      <div class="machine" ref={machineEl}>
        <div class="belt">
          <div class="surface">
            <div class="treads" />
          </div>
          <div class="fascia">
            <div class="skin" />
            <div class="seam" />
            <div class="scale" ref={scaleEl} />
          </div>
        </div>
        <div class="pulley l">
          <div class="spoke" />
        </div>
        <div class="pulley r">
          <div class="spoke" />
        </div>
        <div class="foot" />
      </div>

      <div class="chute" ref={chuteEl} aria-hidden="true">
        <div class="guide" />
        <span class="tag" ref={chuteTagEl} />
        <div class="head" />
      </div>

      <div class="cargo" ref={cargoEl} />
      <div class="rig" ref={rigEl} />
    </div>
  )
}
