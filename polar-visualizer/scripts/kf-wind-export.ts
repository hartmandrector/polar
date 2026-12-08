// Headless wingsuit-kalman-filter run → wind CSV (epoch_ms, wN, wE, wD; air = ground + w, wD + = rising).
// Mirrors main.ts processCSVData + regeneratePlot with FILTER_DEFAULTS.
// Usage: npx tsx scripts/kf-wind-export.ts public/<dir>/TRACK.CSV public/<dir>/kf-wind.csv
// Filter repo location: KF_SRC env var (default C:/dev/wingsuit-kalman-filter/src). Read by wind-diag.ts.
import * as fs from 'fs'
const KF = 'file:///' + (((process as any).env.KF_SRC as string | undefined) ?? 'C:/dev/wingsuit-kalman-filter/src').replace(/\\/g, '/').replace(/\/?$/, '/')
const { parseCSV } = await import(KF + 'csvParser.ts')
const { findFlightWindow } = await import(KF + 'trim.ts')
const { setReference, latLonAltToENU } = await import(KF + 'enu.ts')
const { createProcessingConfig } = await import(KF + 'processing-config.ts')
const sg = await import(KF + 'savitzky-golay.ts')
const { generatePredictedPoints } = await import(KF + 'predict.ts')

const [inPath, outPath] = process.argv.slice(2)
const log = console.log; console.log = () => {}
const data = parseCSV(fs.readFileSync(inPath, 'utf8'))
let pts: any[] = data.map((row: any) => ({
  lat: parseFloat(row.lat), lng: parseFloat(row.lon), alt: parseFloat(row.hMSL) || 0,
  time: new Date(row.time).getTime(),
  velN: parseFloat(row.velN) || 0, velE: parseFloat(row.velE) || 0, velD: parseFloat(row.velD) || 0,
  hAcc: parseFloat(row.hAcc) || 0, vAcc: parseFloat(row.vAcc) || 0, sAcc: parseFloat(row.sAcc) || 0,
})).filter((p: any) => !isNaN(p.lat) && !isNaN(p.lng))
const fw = findFlightWindow(pts)
if (fw) pts = pts.slice(fw.startIndex, fw.endIndex + 1)
setReference({ lat: pts[0].lat, lng: pts[0].lng, alt: pts[0].alt })
pts = pts.map(p => ({ ...p, ...latLonAltToENU({ lat: p.lat, lng: p.lng, alt: p.alt }) }))
const cfg = createProcessingConfig(pts)
const sv = sg.calculateSmoothedSpeeds(pts, cfg)
const sa = sg.calculateSmoothedAcceleration(pts, sv, cfg)
const ss = sg.calculateSmoothSustainedSpeeds(pts, sv, sa)
const sp = sg.calculateSmoothedPositions(pts, cfg)
const fast = sg.generateSmoothFastData(pts, cfg)
pts = pts.map((p, i) => ({
  ...p,
  smoothVelN: sv[i]?.velN, smoothVelE: sv[i]?.velE, smoothVelD: sv[i]?.velD,
  smoothAccelN: sa[i]?.accelN, smoothAccelE: sa[i]?.accelE, smoothAccelD: sa[i]?.accelD,
  smoothVxs: ss[i]?.vxs, smoothVys: ss[i]?.vys, smoothRoll: ss[i]?.roll, smoothKl: ss[i]?.kl, smoothKd: ss[i]?.kd,
  smoothX: sp[i]?.x, smoothY: sp[i]?.y, smoothZ: sp[i]?.z,
}))
const out = generatePredictedPoints(pts, 'kalman', 90, fast)
console.log = log
const lines = ['epoch_ms,wN,wE,wD']
let n = 0
for (const p of out as any[]) {
  const w = p.windEstimate
  if (!w || p.time === undefined) continue
  lines.push(`${p.time},${w.z.toFixed(3)},${w.x.toFixed(3)},${(-w.y).toFixed(3)}`); n++
}
fs.writeFileSync(outPath, lines.join('\n'))
log(`trim ${fw ? `${fw.startIndex}-${fw.endIndex}` : 'none'}; ${out.length} filter points, ${n} with wind → ${outPath}`)

