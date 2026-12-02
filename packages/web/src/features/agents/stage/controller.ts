import { agentGlyph } from '../../../components/ui/agent-glyphs'
import type { ActivityRun, AgentActivityResponse } from '../../../shared/api'
import { formatDuration, shortenId } from '../../../shared/format'
import {
  agentSlots,
  CRATE_H,
  clockLabel,
  computeMetrics,
  epochMinutes,
  layerWidth,
  type StageMetrics,
  SURFACE_H,
  slotAnchor,
  slotOf,
  windowMinutes,
  xOf,
} from './geometry'

/**
 * 调度台的 DOM 控制器（v10 传送带的落地版）。
 *
 * 为什么不用 Solid 的列表渲染：位置每 100ms 由「真实时间」推出，交给响应式列表
 * 会把整棵树重建，货箱的入场动画和 hover 都会被打断。这里只建一次骨架 + 按 id
 * diff 增删，每帧只改 `style.left/top` 与 class——和设计稿的渲染方式一致。
 */

export interface StageParts {
  stage: HTMLDivElement
  wires: SVGSVGElement
  machine: HTMLDivElement
  scale: HTMLDivElement
  chute: HTMLDivElement
  chuteTag: HTMLSpanElement
  cargo: HTMLDivElement
  rig: HTMLDivElement
}

export interface StageLabels {
  /** `现在 · 12:28` 的形式由页面按 locale 组装，控制器只负责给时钟。 */
  now: (clock: string) => string
}

export interface StageController {
  setData: (snapshot: AgentActivityResponse) => void
  destroy: () => void
}

/** 任务身份色：只出现在吊索与落地光晕上，箱体保持中性（v10）。 */
const TINTS = [
  'light-dark(#5d7595, #90a8c8)',
  'light-dark(#75658a, #b2a3c4)',
  'light-dark(#5a8275, #9cc4b4)',
  'light-dark(#8a7a5f, #cbbc9c)',
  'light-dark(#6f747d, #aeb3bb)',
] as const

const PAINT_MS = 100
const REDUCED_PAINT_MS = 5_000

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  cls?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (cls !== undefined) node.className = cls
  if (text !== undefined) node.textContent = text
  return node
}

function svgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Readonly<Record<string, string | number>>,
): SVGElementTagNameMap[K] {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag)
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value))
  return node
}

function initialsOf(name: string): string {
  const words = name
    .split(/[\s._-]+/)
    .map((word) => word.trim())
    .filter((word) => word !== '')
  if (words.length >= 2) {
    return `${[...(words[0] ?? '')][0] ?? ''}${[...(words[1] ?? '')][0] ?? ''}`.toUpperCase()
  }
  return [...(words[0] ?? name)].slice(0, 2).join('').toUpperCase()
}

/** 官方标只当 mask 用；查不到就回退首字母，不猜品牌。 */
function markFor(name: string): HTMLSpanElement {
  const glyph = agentGlyph(name)
  const node = el('span', glyph === undefined ? 'mk mk-free' : 'mk')
  if (glyph === undefined) {
    node.textContent = initialsOf(name)
    return node
  }
  node.style.setProperty('--m', `url("${glyph.mask}")`)
  if (glyph.color !== undefined) node.style.backgroundColor = glyph.color
  return node
}

function tintOf(agentId: string): string {
  let hash = 0
  for (let index = 0; index < agentId.length; index += 1) {
    hash = (hash * 31 + agentId.charCodeAt(index)) % 9973
  }
  return TINTS[hash % TINTS.length] ?? TINTS[0]
}

function runTitle(run: ActivityRun): string {
  const label = run.label?.trim()
  if (label !== undefined && label !== '') return label
  const title = run.threadTitle?.trim()
  if (title !== undefined && title !== '') return title
  return shortenId(run.id)
}

function isActive(run: ActivityRun): boolean {
  return run.status === 'running' || run.status === 'starting'
}

interface AgentNode {
  root: HTMLDivElement
  name: string
}

interface CrateNode {
  root: HTMLDivElement
  title: HTMLSpanElement
  sub: HTMLSpanElement
  run: ActivityRun
  titleText: string
}

interface WireNode {
  under: SVGPathElement
  main: SVGPathElement
  plug: SVGCircleElement
}

export function createStageController(parts: StageParts, labels: StageLabels): StageController {
  const { stage, wires, machine, scale, chute, chuteTag, cargo, rig } = parts

  const surface = machine.querySelector('.surface') as HTMLDivElement | null
  const fascia = machine.querySelector('.fascia') as HTMLDivElement | null
  const pulleyLeft = machine.querySelector('.pulley.l') as HTMLDivElement | null
  const pulleyRight = machine.querySelector('.pulley.r') as HTMLDivElement | null
  const foot = machine.querySelector('.foot') as HTMLDivElement | null
  const chuteGuide = chute.querySelector('.guide') as HTMLDivElement | null
  const chuteHead = chute.querySelector('.head') as HTMLDivElement | null

  let snapshot: AgentActivityResponse = { ok: true, asOf: '', agents: [], runs: [] }

  const agents = new Map<string, AgentNode>()
  let agentOrder: string[] = []
  const agentIndex = new Map<string, number>()
  let agentHeight = 0

  const crates = new Map<string, CrateNode>()
  const cable = new Map<string, WireNode>()
  const landed = new Set<string>()
  let hotId: string | null = null
  let portY = 21

  const marks = new Map<number, HTMLSpanElement>()
  const ticks = new Map<number, HTMLSpanElement>()

  const rail = svgEl('line', { class: 'rail' })
  const guides = svgEl('g', {})
  const ports = svgEl('g', {})
  wires.append(rail, guides, ports)

  let raf = 0
  let lastPaint = 0
  let reducedTimer: number | undefined
  let destroyed = false
  let lastNow = ''

  const reduceQuery = window.matchMedia('(prefers-reduced-motion: reduce)')

  /* ---------- 构建 ---------- */

  function rebuildAgents(): void {
    rig.replaceChildren()
    agents.clear()
    agentOrder = snapshot.agents.map((agent) => agent.id)
    agentIndex.clear()
    agentHeight = 0

    agentOrder.forEach((id, index) => {
      agentIndex.set(id, index)
      const agent = snapshot.agents[index]
      if (agent === undefined) return
      const root = el('div', 'agent')
      const ball = el('div', 'ball')
      ball.append(markFor(agent.name))
      root.append(ball, el('div', 'nm', agent.name))
      rig.append(root)
      agents.set(id, { root, name: agent.name })
    })

    guides.replaceChildren()
    ports.replaceChildren()
    agentOrder.forEach((id, index) => {
      const agent = snapshot.agents[index]
      if (agent === undefined) return
      guides.append(svgEl('line', { class: 'vguide' }))
      const port = svgEl('circle', { class: 'port', r: 2.4, fill: 'currentColor', opacity: 0.4 })
      port.dataset.agent = id
      ports.append(port)
    })
  }

  function buildCrate(run: ActivityRun): CrateNode {
    const tint = tintOf(run.agentId)
    const root = el('div', 'crate hidden')
    root.dataset.id = run.id
    root.style.setProperty('--tint', tint)

    const title = el('span', 't', '')
    const sub = el('span', 's', '')
    const body = el('div', 'b')
    const avatar = el('i', 'av')
    avatar.append(markFor(run.agentName))
    body.append(avatar, sub)

    root.append(
      el('span', 'land'),
      el('span', 'grip'),
      title,
      body,
      el('span', 'dot'),
      el('span', 'wheel l'),
      el('span', 'wheel r'),
    )

    root.addEventListener('pointerenter', () => setHot(run.id))
    root.addEventListener('pointerleave', () => setHot(null))
    cargo.append(root)

    const under = svgEl('path', {
      class: 'lead glow',
      fill: 'none',
      'stroke-width': 9,
      'stroke-opacity': 0,
      'stroke-linecap': 'round',
    })
    const main = svgEl('path', {
      class: 'lead main',
      fill: 'none',
      'stroke-width': 2,
      'stroke-opacity': 0,
      'stroke-linecap': 'round',
    })
    const plug = svgEl('circle', { r: 3, opacity: 0 })
    for (const node of [under, main]) {
      node.style.stroke = 'var(--tint)'
      node.style.setProperty('--tint', tint)
    }
    plug.style.fill = 'var(--tint)'
    plug.style.setProperty('--tint', tint)
    wires.append(under, main, plug)

    cable.set(run.id, { under, main, plug })
    return { root, title, sub, run, titleText: '' }
  }

  function rebuildCrates(): void {
    const ids = new Set(snapshot.runs.map((run) => run.id))
    for (const [id, node] of crates) {
      if (ids.has(id)) continue
      node.root.remove()
      crates.delete(id)
      const wire = cable.get(id)
      wire?.under.remove()
      wire?.main.remove()
      wire?.plug.remove()
      cable.delete(id)
      landed.delete(id)
    }

    for (const run of snapshot.runs) {
      const existing = crates.get(run.id)
      if (existing !== undefined) {
        existing.run = run
        continue
      }
      crates.set(run.id, buildCrate(run))
    }
  }

  /* ---------- 布局 ---------- */

  function applyMachine(m: StageMetrics): void {
    machine.style.top = `${m.deckY}px`
    if (surface !== null) surface.style.height = `${SURFACE_H}px`
    if (fascia !== null) fascia.style.height = `${m.fasciaH}px`
    if (pulleyLeft !== null) {
      pulleyLeft.style.top = `${m.beltTop - 24}px`
      pulleyLeft.style.left = '-15px'
    }
    if (pulleyRight !== null) {
      pulleyRight.style.top = `${m.beltTop - 24}px`
      pulleyRight.style.right = '-15px'
    }
    if (foot !== null) foot.style.top = `${m.beltTop + m.fasciaH - 6}px`

    const pxPerSec = Math.max(m.ppm / 60, 0.01)
    /* 只有最上层皮带在滑（固定可读速度，见 stage.css 的 --treadDur）；
       侧面纹路与滑轮仍按真实带速，保持静止观感，其他一律不动。 */
    stage.style.setProperty('--skinDur', `${Math.max(0.24, 96 / pxPerSec).toFixed(2)}s`)
    stage.style.setProperty('--spinDur', `${Math.max(0.4, 160 / pxPerSec).toFixed(2)}s`)
  }

  function applyAgents(m: StageMetrics): void {
    const slots = agentSlots(agentOrder.length, m.width)
    agentOrder.forEach((id, index) => {
      const node = agents.get(id)
      const x = slots[index]
      if (node === undefined || x === undefined) return
      node.root.style.left = `${x}px`
      node.root.style.top = '14px'
    })

    if (agentHeight === 0 && agentOrder.length > 0) {
      const first = agents.get(agentOrder[0] ?? '')
      if (first !== undefined && first.root.offsetHeight > 0) agentHeight = first.root.offsetHeight
    }
    portY = 14 + (agentHeight > 0 ? agentHeight + 7 : 0)

    const portNodes = Array.from(ports.children) as SVGCircleElement[]
    const guideNodes = Array.from(guides.children) as SVGLineElement[]
    agentOrder.forEach((_id, index) => {
      const x = slots[index]
      if (x === undefined) return
      const port = portNodes[index]
      if (port !== undefined) {
        port.setAttribute('cx', String(x))
        port.setAttribute('cy', String(portY))
      }
      const guide = guideNodes[index]
      if (guide !== undefined) {
        guide.setAttribute('x1', String(x))
        guide.setAttribute('x2', String(x))
        guide.setAttribute('y1', String(portY + 9))
        guide.setAttribute('y2', String(m.deckY - 3))
      }
    })

    rail.setAttribute('x1', '0')
    rail.setAttribute('x2', String(m.width))
    rail.setAttribute('y1', String(portY))
    rail.setAttribute('y2', String(portY))
  }

  function applyChute(m: StageMetrics, now: number): void {
    chute.style.left = `${m.nowX}px`
    chute.style.top = '0px'
    chute.style.height = `${Math.max(0, m.beltTop)}px`
    if (chuteGuide !== null) {
      chuteGuide.style.top = `${portY + 12}px`
      chuteGuide.style.bottom = '0px'
    }
    if (chuteHead !== null) chuteHead.style.top = `${m.deckY - 22}px`
    chuteTag.style.top = `${portY + 8}px`

    const clock = clockLabel(now)
    if (clock !== lastNow) {
      lastNow = clock
      chuteTag.textContent = labels.now(clock)
    }
  }

  function syncScale(
    map: Map<number, HTMLSpanElement>,
    minute: number,
    cls: string,
  ): HTMLSpanElement {
    const existing = map.get(minute)
    if (existing !== undefined) return existing
    const node = el('span', cls)
    node.dataset.t = String(minute)
    scale.append(node)
    map.set(minute, node)
    return node
  }

  function applyScale(m: StageMetrics, now: number): void {
    const ppm = m.ppm
    if (ppm <= 0) return
    const start = now - m.windowMin
    const end = now + (m.width - m.nowX) / ppm

    /* 刻度：每 5 分钟一个，整 10 分钟带 HH:MM */
    const fromMark = Math.ceil(start / 5) * 5
    const keepMarks = new Set<number>()
    for (let minute = fromMark; minute <= end; minute += 5) {
      const ten = minute % 10 === 0
      const node = syncScale(marks, minute, ten ? 'mark major' : 'mark minor')
      if (ten && node.textContent === '') node.textContent = clockLabel(minute)
      keepMarks.add(minute)
      const x = xOf(minute, now, m.nowX, ppm)
      const visible = x > 42 && x < m.width - 42
      node.style.display = visible ? '' : 'none'
      if (visible) node.style.left = `${x}px`
    }
    for (const [minute, node] of marks) {
      if (keepMarks.has(minute)) continue
      node.remove()
      marks.delete(minute)
    }

    /* 分度：每分钟一根，5 / 10 分钟加长 */
    const fromTick = Math.ceil(start)
    const keepTicks = new Set<number>()
    for (let minute = fromTick; minute <= end; minute += 1) {
      const cls = minute % 10 === 0 ? 'tick t10' : minute % 5 === 0 ? 'tick t5' : 'tick'
      const node = syncScale(ticks, minute, cls)
      keepTicks.add(minute)
      const x = xOf(minute, now, m.nowX, ppm)
      const visible = x > -4 && x < m.width + 4
      node.style.display = visible ? '' : 'none'
      if (visible) node.style.left = `${x}px`
    }
    for (const [minute, node] of ticks) {
      if (keepTicks.has(minute)) continue
      node.remove()
      ticks.delete(minute)
    }
  }

  /* ---------- 货物 ---------- */

  function hideWire(node: WireNode | undefined): void {
    if (node === undefined) return
    node.main.setAttribute('stroke-opacity', '0')
    node.under.setAttribute('stroke-opacity', '0')
    node.plug.setAttribute('opacity', '0')
  }

  function setHot(runId: string | null): void {
    if (hotId === runId) return
    const previous = hotId
    hotId = runId
    if (previous !== null) {
      crates.get(previous)?.root.classList.remove('hot')
      cable.get(previous)?.main.classList.remove('hot')
      cable.get(previous)?.under.classList.remove('hot')
      const agent = crates.get(previous)?.run.agentId
      if (agent !== undefined) agents.get(agent)?.root.classList.remove('hot')
    }
    if (runId !== null) {
      const node = crates.get(runId)
      node?.root.classList.add('hot')
      cable.get(runId)?.main.classList.add('hot')
      cable.get(runId)?.under.classList.add('hot')
      if (node !== undefined) agents.get(node.run.agentId)?.root.classList.add('hot')
    }
  }

  function applyCrates(m: StageMetrics, now: number): void {
    const groups = new Map<number, ActivityRun[]>()
    for (const run of snapshot.runs) {
      const start = epochMinutes(run.startedAt)
      if (!Number.isFinite(start) || start > now) continue
      const slot = slotOf(start)
      const bucket = groups.get(slot)
      if (bucket === undefined) groups.set(slot, [run])
      else bucket.push(run)
    }
    for (const bucket of groups.values()) {
      bucket.sort((a, b) => epochMinutes(a.startedAt) - epochMinutes(b.startedAt))
    }

    const busy = new Set<string>()

    for (const run of snapshot.runs) {
      const node = crates.get(run.id)
      if (node === undefined) continue
      const start = epochMinutes(run.startedAt)
      if (!Number.isFinite(start)) {
        node.root.classList.add('hidden')
        hideWire(cable.get(run.id))
        continue
      }

      const x = xOf(slotAnchor(start), now, m.nowX, m.ppm)
      const onScreen = x > -m.crateW && x < m.width + m.crateW
      if (start > now || !onScreen) {
        node.root.classList.add('hidden')
        hideWire(cable.get(run.id))
        continue
      }
      node.root.classList.remove('hidden')

      const bucket = groups.get(slotOf(start)) ?? [run]
      const index = Math.max(0, bucket.indexOf(run))
      const count = bucket.length
      const width = layerWidth(m.crateW, index)
      const top = m.deckY - (index + 1) * CRATE_H

      node.root.style.left = `${x}px`
      node.root.style.top = `${top}px`
      node.root.style.width = `${width}px`
      node.root.style.height = `${CRATE_H}px`
      node.root.style.zIndex = String(10 + index)

      node.root.classList.toggle('cap-top', index === count - 1)
      node.root.classList.toggle('cap-bot', index === 0)
      node.root.classList.toggle('done', run.status === 'succeeded')
      node.root.classList.toggle('running', run.status === 'running')
      node.root.classList.toggle(
        'queued',
        run.status === 'canceled' || run.status === 'interrupted',
      )
      node.root.classList.toggle('failed', run.status === 'failed')

      const title = runTitle(run)
      if (title !== node.titleText) {
        node.titleText = title
        node.title.textContent = title
        node.title.title = title
      }

      const startMs = Date.parse(run.startedAt)
      const endMs = run.endedAt === undefined ? Date.now() : Date.parse(run.endedAt)
      const elapsed = Number.isNaN(startMs) || Number.isNaN(endMs) ? 0 : endMs - startMs
      node.sub.textContent = formatDuration(elapsed)

      /* 刚落带：只在「真的刚到」（2 分钟内）触发一次光环 */
      if (!landed.has(run.id)) {
        landed.add(run.id)
        if (now - start < 2) {
          node.root.classList.add('landing')
          window.setTimeout(() => node.root.classList.remove('landing'), 950)
        }
      }

      if (isActive(run)) {
        busy.add(run.agentId)
        paintWire(run, m, x, top, width, index, count)
      } else {
        hideWire(cable.get(run.id))
      }
    }

    for (const [id, node] of agents) {
      node.root.classList.toggle('on', busy.has(id))
      node.root.classList.toggle('hot', hotId !== null && crates.get(hotId)?.run.agentId === id)
    }
  }

  function paintWire(
    run: ActivityRun,
    m: StageMetrics,
    x: number,
    top: number,
    width: number,
    index: number,
    count: number,
  ): void {
    const wire = cable.get(run.id)
    if (wire === undefined) return

    const agentIdx = agentIndex.get(run.agentId)
    const slots = agentSlots(agentOrder.length, m.width)
    const ax = agentIdx === undefined ? m.width / 2 : (slots[agentIdx] ?? m.width / 2)
    const ay = portY

    const facing = x < ax ? 1 : -1
    const isTop = index === count - 1
    const attachX = isTop ? x + facing * 20 : x + facing * (width / 2 + 1)
    const attachY = isTop ? top + 3 : top + CRATE_H * 0.55
    const ex = ax + facing * 10
    const dy = attachY - ay

    const d = `M${ax},${ay} L${ex},${ay} C${ex},${ay + dy * 0.58} ${attachX - facing * 42},${attachY} ${attachX},${attachY}`
    wire.main.setAttribute('d', d)
    wire.under.setAttribute('d', d)
    wire.main.setAttribute('stroke-opacity', '0.62')
    wire.under.setAttribute('stroke-opacity', '0.13')
    wire.plug.setAttribute('cx', String(attachX))
    wire.plug.setAttribute('cy', String(attachY))
    wire.plug.setAttribute('opacity', '0.9')
  }

  /* ---------- 每帧 ---------- */

  function paint(): void {
    if (destroyed) return
    const width = stage.clientWidth
    const height = stage.clientHeight
    if (width <= 0 || height <= 0) return

    const now = Date.now() / 60_000
    let oldestActive: number | undefined
    for (const run of snapshot.runs) {
      if (!isActive(run)) continue
      const start = epochMinutes(run.startedAt)
      if (!Number.isFinite(start)) continue
      if (oldestActive === undefined || start < oldestActive) oldestActive = start
    }

    const metrics = computeMetrics({ width, height }, windowMinutes(now, oldestActive))
    applyMachine(metrics)
    applyAgents(metrics)
    applyChute(metrics, now)
    applyScale(metrics, now)
    applyCrates(metrics, now)
  }

  function loop(ts: number): void {
    if (destroyed) return
    raf = window.requestAnimationFrame(loop)
    if (ts - lastPaint < PAINT_MS) return
    lastPaint = ts
    paint()
  }

  function restart(): void {
    if (destroyed) return
    window.cancelAnimationFrame(raf)
    raf = 0
    if (reducedTimer !== undefined) {
      window.clearInterval(reducedTimer)
      reducedTimer = undefined
    }
    if (reduceQuery.matches) {
      paint()
      reducedTimer = window.setInterval(paint, REDUCED_PAINT_MS)
      return
    }
    raf = window.requestAnimationFrame(loop)
  }

  const observer = new ResizeObserver(() => paint())
  observer.observe(stage)

  const onMotionChange = (): void => restart()
  reduceQuery.addEventListener('change', onMotionChange)

  function setData(next: AgentActivityResponse): void {
    const previousAgents = agentOrder
    snapshot = next
    const nextAgentIds = next.agents.map((agent) => agent.id)
    const agentsChanged =
      previousAgents.length !== nextAgentIds.length ||
      previousAgents.some((id, index) => id !== nextAgentIds[index])
    const cratesChanged =
      crates.size !== next.runs.length || next.runs.some((run) => !crates.has(run.id))

    if (agentsChanged) {
      rebuildAgents()
      agentHeight = 0
    }
    if (cratesChanged) {
      rebuildCrates()
    } else {
      for (const run of next.runs) {
        const node = crates.get(run.id)
        if (node !== undefined) node.run = run
      }
    }

    paint()
  }

  restart()

  return {
    setData,
    destroy: () => {
      destroyed = true
      window.cancelAnimationFrame(raf)
      if (reducedTimer !== undefined) window.clearInterval(reducedTimer)
      observer.disconnect()
      reduceQuery.removeEventListener('change', onMotionChange)
    },
  }
}
