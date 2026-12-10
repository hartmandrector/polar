/**
 * Wind flag — sidebar panel showing the applied wind at the playhead.
 *
 * North-up compass: the flag streams downwind from the centre (length ∝ speed,
 * full radius = FULL_SCALE m/s), the grey needle is the air-relative heading.
 * The bar on the right is vertical wind (up = lift). Values come from the
 * pipeline point (wind = air − ground), so every wind source shows the same way.
 */

import type { GPSPipelinePoint } from '../gps/types'

const FULL_SCALE = 10      // m/s at the compass rim
const VERT_SCALE = 5       // m/s at the ends of the vertical bar
const COL_RING = 'rgba(140, 140, 180, 0.45)'
const COL_TEXT = 'rgba(190, 200, 225, 0.95)'
const COL_FLAG = 'rgba(80, 200, 255, 0.95)'
const COL_HEADING = 'rgba(200, 200, 200, 0.6)'
const COL_LIFT = 'rgba(90, 220, 120, 0.9)'
const COL_SINK = 'rgba(240, 90, 90, 0.9)'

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
      this.label.textContent = speed < 0.05 && Math.abs(wD) < 0.05
        ? 'Wind: calm'
        : `Wind ${speed.toFixed(1)} m/s (${(speed * 2.237).toFixed(0)} mph) from ${fromDeg.toFixed(0)}° · ${wD >= 0 ? 'lift' : 'sink'} ${Math.abs(wD).toFixed(1)} m/s`
    }
    this.draw(wN, wE, wD, heading)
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

    // ── Compass (north up) ──
    const barW = 46
    const R = Math.max(10, Math.min(H, W - barW) / 2 - 18)
    const cx = (W - barW) / 2, cy = H / 2
    // screen vector for a NED horizontal (n, e): east → right, north → up
    const at = (n: number, e: number, r: number) => [cx + e * r, cy - n * r] as const

    ctx.lineWidth = 1
    ctx.strokeStyle = COL_RING
    for (const f of [0.5, 1]) { ctx.beginPath(); ctx.arc(cx, cy, R * f, 0, 2 * Math.PI); ctx.stroke() }
    ctx.fillStyle = COL_TEXT
    ctx.font = '11px Consolas, monospace'
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle'
    for (const [t, n, e] of [['N', 1, 0], ['E', 0, 1], ['S', -1, 0], ['W', 0, -1]] as const) {
      const [x, y] = at(n, e, R + 10)
      ctx.fillText(t, x, y)
    }
    ctx.fillStyle = COL_RING
    ctx.font = '9px Consolas, monospace'
    ctx.fillText(`${FULL_SCALE / 2}`, cx + 3, cy - R * 0.5 + 7)
    ctx.fillText(`${FULL_SCALE} m/s`, cx + 3, cy - R + 7)

    // ── Air heading needle ──
    if (heading !== null) {
      const [x, y] = at(Math.cos(heading), Math.sin(heading), R * 0.92)
      ctx.strokeStyle = COL_HEADING
      ctx.lineWidth = 2
      ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(x, y); ctx.stroke()
      ctx.fillStyle = COL_HEADING
      ctx.beginPath(); ctx.arc(x, y, 3, 0, 2 * Math.PI); ctx.fill()
    }

    // ── Flag: streams downwind (−w), length ∝ speed ──
    const speed = Math.hypot(wN, wE)
    if (speed > 0.05) {
      const hs = 9
      const len = Math.max(Math.min(speed / FULL_SCALE, 1) * R, hs + 6)
      const dn = -wN / speed, de = -wE / speed
      const [tx, ty] = at(dn, de, len)
      ctx.strokeStyle = COL_FLAG
      ctx.fillStyle = COL_FLAG
      ctx.lineWidth = 3
      ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(tx, ty); ctx.stroke()
      // arrow head
      const ux = (tx - cx) / Math.max(len, 1e-6), uy = (ty - cy) / Math.max(len, 1e-6)
      ctx.beginPath()
      ctx.moveTo(tx + ux * 2, ty + uy * 2)
      ctx.lineTo(tx - ux * hs - uy * hs * 0.6, ty - uy * hs + ux * hs * 0.6)
      ctx.lineTo(tx - ux * hs + uy * hs * 0.6, ty - uy * hs - ux * hs * 0.6)
      ctx.closePath(); ctx.fill()
      if (speed > FULL_SCALE) {   // off scale
        ctx.font = '10px Consolas, monospace'
        ctx.fillText('+', tx + ux * 10, ty + uy * 10)
      }
    }
    ctx.fillStyle = COL_TEXT
    ctx.beginPath(); ctx.arc(cx, cy, 2.5, 0, 2 * Math.PI); ctx.fill()

    // ── Vertical wind bar (up = lift) ──
    const bx = W - barW / 2, top = cy - R, bot = cy + R
    ctx.strokeStyle = COL_RING
    ctx.lineWidth = 1
    ctx.strokeRect(bx - 6, top, 12, bot - top)
    ctx.beginPath(); ctx.moveTo(bx - 10, cy); ctx.lineTo(bx + 10, cy); ctx.stroke()
    const frac = Math.max(-1, Math.min(1, wD / VERT_SCALE))
    ctx.fillStyle = wD >= 0 ? COL_LIFT : COL_SINK
    const y1 = cy - frac * R
    ctx.fillRect(bx - 5, Math.min(cy, y1), 10, Math.abs(y1 - cy))
    ctx.fillStyle = COL_TEXT
    ctx.font = '9px Consolas, monospace'
    ctx.fillText(`+${VERT_SCALE}`, bx, top - 8)
    ctx.fillText(`−${VERT_SCALE}`, bx, bot + 8)
    ctx.textAlign = 'right'
    ctx.fillText(`${wD >= 0 ? '+' : ''}${wD.toFixed(1)}`, bx - 10, y1)
  }
}
