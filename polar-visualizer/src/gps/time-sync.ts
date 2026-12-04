/**
 * SENSOR.CSV ↔ UTC time synchronization from `$TIME` entries.
 *
 * `$TIME,t,tow,week`: `t` is the sensor time (s since boot) of a PPS edge and
 * `tow` a UTC-based GPS time of week, so TRACK.CSV (UTC) aligns with GPS epoch
 * 1980-01-06 and no leap-second correction.
 *
 *   offsetMs = median over entries of (unixMs(week, tow) − t·1000)
 *
 * Never use a single entry: the first entry after GNSS lock can be mislabelled
 * by a whole second (963 ms on 2026-11-21), which shifts GPS ~1 s early and
 * corrupts the ESKF. Clock drift is ~4 ppm, so a constant offset is adequate.
 * On some recordings many entries are mislabelled by a whole second and the
 * median itself lands in the wrong group; `wholeSecondCandidates` exposes the
 * groups so the ESKF pipeline can choose by GNSS consistency.
 *
 * Mappings:
 *   GNSS fix → sensor time:   (utcMs − offsetMs) / 1000
 *   sensor time → UTC ms:     t·1000 + offsetMs
 *   sensor time → pipeline s: (t·1000 + offsetMs − startEpochMs) / 1000
 */

import type { SensorTimeEntry } from './sensor-csv'

export const GPS_EPOCH_MS = Date.UTC(1980, 0, 6, 0, 0, 0, 0)
const SECONDS_PER_WEEK = 604800
/** Entries deviating more than this from the median are reported as outliers. */
export const TIME_SYNC_OUTLIER_MS = 10

export function gpsWeekTowToUnixMs(week: number, tow: number): number {
  return GPS_EPOCH_MS + (week * SECONDS_PER_WEEK + tow) * 1000
}

/** Offset implied by one `$TIME` entry: unixMs − sensorTime·1000. */
export function timeEntryOffsetMs(e: SensorTimeEntry): number {
  return gpsWeekTowToUnixMs(e.week, e.tow) - e.sensorTime * 1000
}

export interface SensorTimeSync {
  /** UTC ms = sensorTime·1000 + offsetMs. */
  offsetMs: number
  /** Number of finite `$TIME` offsets used. */
  entryCount: number
  /** Entries deviating > TIME_SYNC_OUTLIER_MS from the median. */
  outlierCount: number
  /** Offset implied by the first entry alone (diagnostic only — never used). */
  firstEntryOffsetMs: number
}

/** Median `$TIME` sync. Throws when there are no usable entries. */
export function computeSensorTimeSync(entries: SensorTimeEntry[]): SensorTimeSync {
  if (entries.length === 0) {
    throw new Error('No $TIME entries found in SENSOR.CSV. Cannot synchronize with TRACK.CSV.')
  }
  const offsets = entries.map(timeEntryOffsetMs).filter(Number.isFinite).sort((a, b) => a - b)
  if (offsets.length === 0) {
    throw new Error('No valid $TIME entries found in SENSOR.CSV. Cannot synchronize with TRACK.CSV.')
  }
  const mid = offsets.length >> 1
  const offsetMs = offsets.length % 2 ? offsets[mid] : (offsets[mid - 1] + offsets[mid]) / 2
  const outlierCount = offsets.filter(o => Math.abs(o - offsetMs) > TIME_SYNC_OUTLIER_MS).length
  if (outlierCount > 0) {
    console.warn(`$TIME sync: ${outlierCount} entr${outlierCount === 1 ? 'y deviates' : 'ies deviate'} >${TIME_SYNC_OUTLIER_MS} ms from the median and ${outlierCount === 1 ? 'was' : 'were'} ignored`)
  }
  return { offsetMs, entryCount: offsets.length, outlierCount, firstEntryOffsetMs: timeEntryOffsetMs(entries[0]) }
}

export interface WholeSecondCandidate {
  /** Whole seconds relative to the overall median. */
  k: number
  /** Median offset of the entries in this group, ms. */
  offsetMs: number
  count: number
}

/** Minimum share of $TIME entries for a whole-second group to be a sync candidate. */
export const WHOLE_SECOND_MIN_FRACTION = 0.05

/**
 * Whole-second groups of $TIME offsets around the median. Some firmware labels
 * many PPS entries with the neighbouring second (observed 40–55 % of entries on
 * 2026-11 recordings), and the correct group is not always the largest, so
 * $TIME alone cannot decide; callers score the candidates against GNSS.
 * Returns only groups holding ≥ minFraction of the entries, largest first.
 * A single candidate means the median is unambiguous (offsetMs = the median).
 */
export function wholeSecondCandidates(
  entries: SensorTimeEntry[],
  sync: SensorTimeSync,
  minFraction = WHOLE_SECOND_MIN_FRACTION,
): WholeSecondCandidate[] {
  const groups = new Map<number, number[]>()
  for (const e of entries) {
    const o = timeEntryOffsetMs(e)
    if (!Number.isFinite(o)) continue
    const k = Math.round((o - sync.offsetMs) / 1000)
    const g = groups.get(k)
    if (g) g.push(o)
    else groups.set(k, [o])
  }
  const min = Math.max(3, minFraction * sync.entryCount)
  const out: WholeSecondCandidate[] = []
  for (const [k, offs] of groups) {
    if (offs.length < min) continue
    offs.sort((a, b) => a - b)
    const mid = offs.length >> 1
    out.push({ k, offsetMs: offs.length % 2 ? offs[mid] : (offs[mid - 1] + offs[mid]) / 2, count: offs.length })
  }
  if (out.length <= 1) return [{ k: 0, offsetMs: sync.offsetMs, count: out[0]?.count ?? sync.entryCount }]
  return out.sort((a, b) => b.count - a.count)
}

/**
 * Throws unless the GNSS span (mapped to sensor time) overlaps the IMU span.
 * @param gnssUtcMs - GNSS fix timestamps, UTC ms
 */
export function assertSensorGnssOverlap(sync: SensorTimeSync, imuStart: number, imuEnd: number, gnssUtcMs: ArrayLike<number>): void {
  if (gnssUtcMs.length === 0) throw new Error('No GNSS data found in TRACK.CSV.')
  let lo = Infinity, hi = -Infinity
  for (let i = 0; i < gnssUtcMs.length; i++) {
    const v = gnssUtcMs[i]
    if (v < lo) lo = v
    if (v > hi) hi = v
  }
  const gStart = (lo - sync.offsetMs) / 1000
  const gEnd = (hi - sync.offsetMs) / 1000
  if (!(Math.max(gStart, imuStart) < Math.min(gEnd, imuEnd))) {
    throw new Error(`TRACK.CSV does not overlap SENSOR.CSV: IMU ${imuStart.toFixed(1)}–${imuEnd.toFixed(1)} s, GNSS ${gStart.toFixed(1)}–${gEnd.toFixed(1)} s sensor time. Is this the matching recording?`)
  }
}
