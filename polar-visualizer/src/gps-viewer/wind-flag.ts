/**
 * Wind flag — sidebar panel showing the applied wind at the playhead.
 *
 * North-up compass: the flag streams downwind from the centre (length ∝ speed,
 * full radius = FULL_SCALE m/s), the orange arrow is the air-relative heading,
 * and the dashed line perpendicular to it splits the tailwind (ahead) and
 * headwind (behind) halves. The gauge on the right is vertical wind (up = lift).
 * Values come from the pipeline point (wind = air − ground), so every wind
 * source shows the same way. Text and arrows are outlined so they stay legible
 * on the transparent capture frames.
 */

import type { GPSPipelinePoint } from '../gps/types'

const FULL_SCALE = 10      // m/s at the compass rim
const VERT_SCALE = 5       // m/s at the ends of the vertical bar
const COL_RING = 'rgba(150, 160, 200, 0.7)'
const COL_TEXT = 'rgba(215, 222, 240, 1)'
const COL_NORTH = 'rgba(255, 110, 110, 1)'
const COL_OUTLINE = 'rgba(10, 14, 28, 0.75)'
const COL_FLAG = 'rgba(70, 195, 255, 1)'
const COL_HEADING = 'rgba(255, 150, 40, 1)'
const COL_DIVIDER = 'rgba(230, 235, 250, 0.75)'
const COL_TAIL = 'rgba(110, 230, 140, 1)'
const COL_HEAD = 'rgba(255, 120, 120, 1)'
const COL_TAIL_FILL = 'rgba(90, 220, 120, 0.16)'
const COL_HEAD_FILL = 'rgba(240, 90, 90, 0.16)'
const COL_LIFT = 'rgba(90, 220, 120, 1)'
const COL_SINK = 'rgba(240, 90, 90, 1)'

/** Axis-aligned box: centre + half extents (CSS px). */
type Box = { x: number; y: number; hw: number; hh: number }

const overlapArea = (a: Box, b: Box): number =>
  Math.max(0, Math.min(a.x + a.hw, b.x + b.hw) - Math.max(a.x - a.hw, b.x - b.hw)) *
  Math.max(0, Math.min(a.y + a.hh, b.y + b.hh) - Math.max(a.y - a.hh, b.y - b.hh))

export class WindFlag {
  private ctx: CanvasRenderingContext2D
  private label: HTMLElement | null

  constructor(private canvas: HTMLCanvasElement, label?: HTMLElement | null) {
    this.ctx = canvas.getContext('2d')!
    this.label = label ?? null
  }

  update(p: GPSPipelinePoint | undefined): void {
    const q = p?.processed
    const wN = q ? q.airN - q.velN : 0
    const wE = q ? q.airE - q.velE : 0
    const wD = q ? q.airD - q.velD : 0
    const speed = Math.hypot(wN, wE)
    const fromDeg = (Math.atan2(wE, wN) * 180 / Math.PI + 360) % 360
    const heading = q && Math.hypot(q.airN, q.airE) > 0.5 ? Math.atan2(q.airE, q.airN) : null

    if (this.label) {
      const total = Math.hypot(speed, wD)
      // CloudBASE convention: inclination + = wind from above (sinking air)
      const incl = total > 0.05 ? Math.atan2(-wD, speed) * 180 / Math.PI : 0
      const sep = '<span class="wf-sep">│</span>'
      this.label.innerHTML = speed < 0.05 && Math.abs(wD) < 0.05
        ? '<span class="wf-wind">WIND calm</span>'
        : `<span class="wf-wind">WIND ${speed.toFixed(1)} m/s (${(speed * 2.237).toFixed(0)} mph) from ${fromDeg.toFixed(0)}°</span>${sep}`
          + `<span class="${wD >= 0 ? 'wf-lift' : 'wf-sink'}">${wD >= 0 ? 'LIFT' : 'SINK'} ${Math.abs(wD).toFixed(1)} m/s</span>${sep}`
          + `<span class="wf-total">TOTAL ${total.toFixed(1)} m/s incl ${incl >= 0 ? '+' : '−'}${Math.abs(incl).toFixed(0)}°</span>`
    }
    this.draw(wN, wE, wD, heading)
  }

  private text(t: string, x: number, y: number, font: string, color: string, align: CanvasTextAlign = 'center'): void {
    const ctx = this.ctx
    ctx.font = font
    ctx.textAlign = align
    ctx.textBaseline = 'middle'
    ctx.lineJoin = 'round'
    ctx.lineWidth = 3.5
    ctx.strokeStyle = COL_OUTLINE
    ctx.strokeText(t, x, y)
    ctx.fillStyle = color
    ctx.fillText(t, x, y)
  }

  private arrow(x0: number, y0: number, x1: number, y1: number, color: string, width: number, hs: number): void {
    const ctx = this.ctx
    const len = Math.hypot(x1 - x0, y1 - y0)
    if (len < 1e-6) return
    const ux = (x1 - x0) / len, uy = (y1 - y0) / len
    const bx = x1 - ux * hs, by = y1 - uy * hs
    ctx.lineCap = 'round'
    for (const [col, extra] of [[COL_OUTLINE, 3], [color, 0]] as const) {
      ctx.strokeStyle = col
      ctx.fillStyle = col
      ctx.lineWidth = width + extra
      ctx.beginPath(); ctx.moveTo(x0, y0); ctx.lineTo(bx, by); ctx.stroke()
      const g = extra / 2
      ctx.beginPath()
      ctx.moveTo(x1 + ux * g, y1 + uy * g)
      ctx.lineTo(bx - uy * (hs * 0.6 + g) - ux * g, by + ux * (hs * 0.6 + g) - uy * g)
      ctx.lineTo(bx + uy * (hs * 0.6 + g) - ux * g, by - ux * (hs * 0.6 + g) - uy * g)
      ctx.closePath(); ctx.fill()
    }
  }

  private draw(wN: number, wE: number, wD: number, heading: number | null): void {
    const c = this.canvas
    const dpr = window.devicePixelRatio || 1
    const w = Math.max(1, Math.round(c.clientWidth * dpr)), h = Math.max(1, Math.round(c.clientHeight * dpr))
    if (c.width !== w || c.height !== h) { c.width = w; c.height = h }
    const ctx = this.ctx
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    const W = w / dpr, H = h / dpr
    ctx.clearRect(0, 0, W, H)

    // ── Layout: compass on the left, wide lift/sink gauge on the right ──
    const gaugeW = Math.min(230, W * 0.4)
    const R = Math.max(10, Math.min(H, W - gaugeW) / 2 - 22)
    const cx = (W - gaugeW) / 2, cy = H / 2
    // screen vector for a NED horizontal (n, e): east → right, north → up
    const at = (n: number, e: number, r: number) => [cx + e * r, cy - n * r] as const

    // Disc background
    const bg = ctx.createRadialGradient(cx, cy, 0, cx, cy, R)
    bg.addColorStop(0, 'rgba(25, 35, 65, 0.55)')
    bg.addColorStop(1, 'rgba(25, 35, 65, 0.25)')
    ctx.fillStyle = bg
    ctx.beginPath(); ctx.arc(cx, cy, R, 0, 2 * Math.PI); ctx.fill()

    const speed = Math.hypot(wN, wE)
    const flagDir = speed > 0.05 ? Math.atan2(-wE, -wN) : Infinity   // NED direction the flag streams to
    const angDist = (a: number, b: number) => isFinite(b) ? Math.abs(Math.atan2(Math.sin(a - b), Math.cos(a - b))) : 0
    let headingLabelSide = 1
    const obstacles: Box[] = []   // drawn items the wind-speed label must stay clear of

    // ── Tailwind (ahead of heading) / headwind (behind) halves ──
    // A flag streaming into the front half is a tailwind; into the back half a headwind.
    if (heading !== null) {
      const a = heading - Math.PI / 2   // canvas angle of the heading direction
      for (const [col, a0] of [[COL_TAIL_FILL, a - Math.PI / 2], [COL_HEAD_FILL, a + Math.PI / 2]] as const) {
        ctx.fillStyle = col
        ctx.beginPath(); ctx.moveTo(cx, cy); ctx.arc(cx, cy, R, a0, a0 + Math.PI); ctx.closePath(); ctx.fill()
      }
      const pn = -Math.sin(heading), pe = Math.cos(heading)   // perpendicular to heading
      const [x0, y0] = at(pn, pe, R), [x1, y1] = at(-pn, -pe, R)
      ctx.strokeStyle = COL_DIVIDER
      ctx.lineWidth = 2
      ctx.setLineDash([6, 4])
      ctx.beginPath(); ctx.moveTo(x0, y0); ctx.lineTo(x1, y1); ctx.stroke()
      ctx.setLineDash([])
      // heading readout goes on the side of the heading line away from the flag; TAIL on the other
      const off = 0.75
      headingLabelSide = angDist(heading + off, flagDir) >= angDist(heading - off, flagDir) ? 1 : -1
      const tailSide = -headingLabelSide
      const headSide = angDist(heading + Math.PI + off, flagDir) >= angDist(heading + Math.PI - off, flagDir) ? 1 : -1
      const [tx, ty] = at(Math.cos(heading + tailSide * off), Math.sin(heading + tailSide * off), R * 0.62)
      const [hx, hy] = at(Math.cos(heading + Math.PI + headSide * off), Math.sin(heading + Math.PI + headSide * off), R * 0.62)
      this.text('TAIL', tx, ty, 'bold 12px Consolas, monospace', COL_TAIL)
      this.text('HEAD', hx, hy, 'bold 12px Consolas, monospace', COL_HEAD)
      obstacles.push({ x: tx, y: ty, hw: 16, hh: 8 }, { x: hx, y: hy, hw: 16, hh: 8 })
    }

    ctx.lineWidth = 1.5
    ctx.strokeStyle = COL_RING
    for (const f of [0.5, 1]) { ctx.beginPath(); ctx.arc(cx, cy, R * f, 0, 2 * Math.PI); ctx.stroke() }
    for (const [t, n, e] of [['N', 1, 0], ['E', 0, 1], ['S', -1, 0], ['W', 0, -1]] as const) {
      const [x, y] = at(n, e, R + 13)
      this.text(t, x, y, 'bold 16px Consolas, monospace', t === 'N' ? COL_NORTH : COL_TEXT)
      obstacles.push({ x, y, hw: 8, hh: 10 })
    }
    // ring scale (faint, no outline) along the SE radius so the readouts draw over it cleanly
    ctx.font = '10px Consolas, monospace'
    ctx.fillStyle = COL_RING
    ctx.textAlign = 'left'; ctx.textBaseline = 'middle'
    const s45 = Math.SQRT1_2
    for (const [t, f] of [[`${FULL_SCALE / 2}`, 0.5], [`${FULL_SCALE}`, 1]] as const) {
      const [x, y] = at(-s45, s45, R * f)
      ctx.fillText(t, x + 3, y - 6)
    }

    // ── Air heading arrow (orange) ──
    if (heading !== null) {
      const hn = Math.cos(heading), he = Math.sin(heading)
      const [x, y] = at(hn, he, R * 0.95)
      this.arrow(cx, cy, x, y, COL_HEADING, 3, 11)
      const deg = ((heading * 180 / Math.PI) + 360) % 360
      const [lx, ly] = at(hn, he, R * 0.95 - 26)
      // beside the shaft so the label doesn't sit on the arrow
      const hl = `${deg.toFixed(0)}°`
      const hlx = lx + headingLabelSide * hn * 18, hly = ly + headingLabelSide * he * 18
      this.text(hl, hlx, hly, 'bold 14px Consolas, monospace', COL_HEADING)
      obstacles.push({ x: hlx, y: hly, hw: ctx.measureText(hl).width / 2 + 2, hh: 9 })
      for (let f = 0.25; f <= 1; f += 0.125) {
        const [ax, ay] = at(hn, he, R * 0.95 * f)
        obstacles.push({ x: ax, y: ay, hw: 4, hh: 4 })
      }
    }

    // ── Flag: streams downwind (−w), length ∝ speed ──
    if (speed > 0.05) {
      const hs = 14
      const len = Math.max(Math.min(speed / FULL_SCALE, 1) * R, hs + 8)
      const dn = -wN / speed, de = -wE / speed
      const [tx, ty] = at(dn, de, len)
      this.arrow(cx, cy, tx, ty, COL_FLAG, 5, hs)
      const label = `${speed.toFixed(1)}${speed > FULL_SCALE ? '+' : ''} m/s`
      const font = 'bold 18px Consolas, monospace'
      ctx.font = font
      const hw = ctx.measureText(label).width / 2 + 2, hh = 11
      // Candidate spots: past the tip, then beside the tip, then beside mid-shaft
      // (screen unit u along the flag, p perpendicular). Keep the one with the
      // least overlap with the compass letters / labels / heading arrow and the
      // least spill out of the compass area, so it stays readable on narrow sidebars.
      const ux = de, uy = -dn, px = -uy, py = ux
      const along = Math.abs(ux) * hw + Math.abs(uy) * hh
      const side = Math.abs(px) * hw + Math.abs(py) * hh
      const cands: [number, number][] = [[tx + ux * (along + 6), ty + uy * (along + 6)]]
      // beside the tip clear of the arrowhead, then beside mid-shaft
      for (const [d, gap] of [[len - hs * 0.5, hs * 0.6 + 6], [len * 0.55, 8], [len * 0.2, 8]] as const) {
        for (const s of [1, -1]) cands.push([cx + ux * d + px * (side + gap) * s, cy + uy * d + py * (side + gap) * s])
      }
      cands.push([cx - ux * (along + 8), cy - uy * (along + 8)])
      const xMax = W - gaugeW + 4
      for (let f = 0; f <= 1; f += 0.1) obstacles.push({ x: cx + ux * len * f, y: cy + uy * len * f, hw: 5, hh: 5 })
      let best = cands[0], bestPen = Infinity
      for (const [x, y] of cands) {
        const b: Box = { x, y, hw, hh }
        let pen = 0
        for (const o of obstacles) pen += overlapArea(b, o)
        const inside = overlapArea(b, { x: xMax / 2, y: H / 2, hw: xMax / 2, hh: H / 2 })
        pen += 3 * (4 * hw * hh - inside)
        if (pen < bestPen - 1e-6) { bestPen = pen; best = [x, y] }
      }
      this.text(label, best[0], best[1], font, COL_FLAG)
    }
    ctx.fillStyle = COL_TEXT
    ctx.beginPath(); ctx.arc(cx, cy, 3, 0, 2 * Math.PI); ctx.fill()

    // ── Vertical wind gauge (up = lift) ──
    const bw = 56
    const bx = W - gaugeW + 34, top = cy - R, bot = cy + R
    ctx.fillStyle = 'rgba(25, 35, 65, 0.35)'
    ctx.fillRect(bx, top, bw, bot - top)
    const frac = Math.max(-1, Math.min(1, wD / VERT_SCALE))
    const y1 = cy - frac * R
    const col = wD >= 0 ? COL_LIFT : COL_SINK
    const grad = ctx.createLinearGradient(0, cy, 0, wD >= 0 ? top : bot)
    grad.addColorStop(0, wD >= 0 ? 'rgba(90, 220, 120, 0.35)' : 'rgba(240, 90, 90, 0.35)')
    grad.addColorStop(1, col)
    ctx.fillStyle = grad
    ctx.fillRect(bx, Math.min(cy, y1), bw, Math.abs(y1 - cy))
    ctx.strokeStyle = COL_RING
    ctx.lineWidth = 1.5
    ctx.strokeRect(bx, top, bw, bot - top)
    ctx.strokeStyle = COL_TEXT
    ctx.lineWidth = 2
    ctx.beginPath(); ctx.moveTo(bx - 6, cy); ctx.lineTo(bx + bw + 6, cy); ctx.stroke()
    // level marker at the current value
    ctx.strokeStyle = col
    ctx.lineWidth = 3
    ctx.beginPath(); ctx.moveTo(bx - 6, y1); ctx.lineTo(bx + bw + 6, y1); ctx.stroke()
    this.text(`+${VERT_SCALE}`, bx - 8, top + 6, '12px Consolas, monospace', COL_TEXT, 'right')
    this.text('0', bx - 8, cy, '12px Consolas, monospace', COL_TEXT, 'right')
    this.text(`−${VERT_SCALE}`, bx - 8, bot - 6, '12px Consolas, monospace', COL_TEXT, 'right')

    const nx = bx + bw + 16
    this.text(`${wD >= 0 ? '+' : '−'}${Math.abs(wD).toFixed(1)}`, nx, cy - 12, 'bold 34px Consolas, monospace', col, 'left')
    this.text(`m/s ${wD >= 0 ? 'LIFT' : 'SINK'}`, nx + 2, cy + 20, 'bold 14px Consolas, monospace', col, 'left')
  }
}
