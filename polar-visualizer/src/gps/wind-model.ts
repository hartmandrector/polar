/**
 * Wind Model
 *
 * Meteorological "from" convention: wN positive = wind FROM north (blowing south).
 * wD positive = wind from below (rising air / lift); sinking air has negative wD.
 * (w = −air-mass velocity; same as CloudBASE wvn/wve/wvd.)
 * Airspeed = ground velocity + wind vector (addition).
 *
 * Example: flying north at 10 m/s, 10 m/s north wind (from north):
 *   airspeed_N = 10 + 10 = 20 m/s (headwind increases airspeed)
 *
 * A WindField is a constant WindVector, keyframes, or a continuous per-sample
 * series, all in time (BASE wind is terrain-driven, so the field is
 * parameterised by time, not altitude). Times are pipeline seconds (from the
 * first GPS fix) unless the field carries `epochMs`, in which case they are
 * seconds after that absolute instant, so imported winds stay anchored to UTC.
 * See docs/WIND-ESTIMATOR.md §4.
 */

import { WindVector } from './types';

const R2D = 180 / Math.PI;

/**
 * Wind as speed / FROM direction / inclination (CloudBASE WindPoint convention).
 * incl + = from above (sinking air), − = from below (lift): wD = −speed·sin(incl).
 */
export interface WindPolar {
  speed: number;     // m/s, ≥ 0
  dir_deg: number;   // FROM direction, 0 = from north, 90 = from east
  incl_deg: number;
}

/** Wind at time t (see the header for the time base) */
export interface WindKeyframe extends WindVector {
  t: number;
  /** Authoritative polar form for 'polar' interpolation (direction is undefined at zero or vertical wind) */
  polar?: WindPolar;
  /** Manual keyframe the automatic fit must keep */
  locked?: boolean;
  source?: 'auto' | 'manual' | 'import';
}

/** Time-varying wind between keyframes */
export interface WindKeyframes {
  kind: 'keyframes';
  keyframes: WindKeyframe[];
  /** 'ned' (default): linear N/E/D. 'polar': linear speed/inclination, shortest-arc direction (CloudBASE). */
  interp?: 'ned' | 'polar';
  /** Outside the keyframe range: 'hold' (default) the end values, or 'zero' (CloudBASE). */
  outside?: 'hold' | 'zero';
  epochMs?: number;
}

/** Per-sample wind series (e.g. a continuous estimator output); linear between samples, held at the ends */
export interface WindContinuous {
  kind: 'continuous';
  t: Float64Array;
  wN: Float64Array;
  wE: Float64Array;
  wD: Float64Array;
  /** Optional per-sample confidence 0–1 */
  conf?: Float64Array;
  epochMs?: number;
}

export type WindField = WindVector | WindKeyframes | WindContinuous;

export function windFieldKind(field: WindField): 'constant' | 'keyframes' | 'continuous' {
  if ('kind' in field) return field.kind;
  return 'constant';
}

/** N/E/D wind → speed, FROM direction [0, 360), inclination */
export function windToPolar(w: WindVector): WindPolar {
  const h = Math.hypot(w.wN, w.wE);
  return {
    speed: Math.hypot(h, w.wD),
    dir_deg: ((Math.atan2(w.wE, w.wN) * R2D) % 360 + 360) % 360,
    incl_deg: Math.atan2(-w.wD, h) * R2D,
  };
}

/** Speed, FROM direction, inclination → N/E/D wind */
export function windFromPolar(p: WindPolar): WindVector {
  const d = p.dir_deg / R2D, i = p.incl_deg / R2D;
  return {
    wN: p.speed * Math.cos(d) * Math.cos(i),
    wE: p.speed * Math.sin(d) * Math.cos(i),
    wD: -p.speed * Math.sin(i),
  };
}

/** Zero-wind model: ground velocity = airspeed */
export function zeroWind(): WindVector {
  return { wN: 0, wE: 0, wD: 0 };
}

/** Constant wind model (meteorological "from" convention) */
export function constantWind(wN: number, wE: number, wD: number = 0): WindVector {
  return { wN, wE, wD };
}

/** Keyframed wind field; keyframes are sorted by time */
export function keyframeWind(
  keyframes: WindKeyframe[],
  opts: Omit<WindKeyframes, 'kind' | 'keyframes'> = {},
): WindKeyframes {
  return { kind: 'keyframes', keyframes: [...keyframes].sort((a, b) => a.t - b.t), ...opts };
}

/** Continuous wind series; t must be increasing */
export function continuousWind(
  t: ArrayLike<number>, wN: ArrayLike<number>, wE: ArrayLike<number>, wD: ArrayLike<number>,
  epochMs?: number,
): WindContinuous {
  return {
    kind: 'continuous',
    t: Float64Array.from(t), wN: Float64Array.from(wN), wE: Float64Array.from(wE), wD: Float64Array.from(wD),
    ...(epochMs != null ? { epochMs } : {}),
  };
}

const vec = (w: WindVector): WindVector => ({ wN: w.wN, wE: w.wE, wD: w.wD });
const polarOf = (k: WindKeyframe): WindPolar => k.polar ?? windToPolar(k);

/**
 * Wind vector at pipeline time t. `startEpochMs` is the pipeline's first-fix
 * time; it is needed only for fields anchored with `epochMs`.
 */
export function windAt(field: WindField, t: number, startEpochMs?: number): WindVector {
  if (!('kind' in field)) return field;
  if (field.epochMs != null && startEpochMs != null) t += (startEpochMs - field.epochMs) / 1000;

  if (field.kind === 'continuous') {
    const n = field.t.length;
    if (n === 0) return zeroWind();
    const at = (i: number): WindVector => ({ wN: field.wN[i], wE: field.wE[i], wD: field.wD[i] });
    if (t <= field.t[0]) return at(0);
    if (t >= field.t[n - 1]) return at(n - 1);
    let lo = 0, hi = n - 1;
    while (hi - lo > 1) {
      const m = (lo + hi) >> 1;
      if (field.t[m] <= t) lo = m; else hi = m;
    }
    const s = (t - field.t[lo]) / (field.t[hi] - field.t[lo]);
    return {
      wN: field.wN[lo] + (field.wN[hi] - field.wN[lo]) * s,
      wE: field.wE[lo] + (field.wE[hi] - field.wE[lo]) * s,
      wD: field.wD[lo] + (field.wD[hi] - field.wD[lo]) * s,
    };
  }

  const k = field.keyframes;
  if (k.length === 0) return zeroWind();
  const last = k[k.length - 1];
  if (t < k[0].t || t > last.t) {
    if (field.outside === 'zero') return zeroWind();
    return vec(t < k[0].t ? k[0] : last);
  }
  if (t === last.t) return vec(last);
  let i = 1;
  while (k[i].t <= t) i++;
  const a = k[i - 1], b = k[i];
  const s = b.t > a.t ? (t - a.t) / (b.t - a.t) : 1;
  if (field.interp === 'polar') {
    const pa = polarOf(a), pb = polarOf(b);
    let dd = pb.dir_deg - pa.dir_deg;
    while (dd > 180) dd -= 360;
    while (dd < -180) dd += 360;
    return windFromPolar({
      speed: pa.speed + (pb.speed - pa.speed) * s,
      dir_deg: pa.dir_deg + dd * s,
      incl_deg: pa.incl_deg + (pb.incl_deg - pa.incl_deg) * s,
    });
  }
  return {
    wN: a.wN + (b.wN - a.wN) * s,
    wE: a.wE + (b.wE - a.wE) * s,
    wD: a.wD + (b.wD - a.wD) * s,
  };
}

// ─── Imports ────────────────────────────────────────────────────────────────

/** CloudBASE WindPoint (GET /trackwind/<trackId> → { winddata: WindPoint[] }) */
export interface CloudbaseWindPoint {
  millis: number;       // epoch ms
  speed: number;        // m/s
  direction: number;    // FROM direction, deg
  inclination: number;  // deg, + = from above
}

/**
 * CloudBASE manual wind → keyframes that replay CloudBASE's computeTrackWind
 * exactly: polar interpolation, zero outside the keyframe range, anchored to UTC.
 */
export function windFieldFromCloudbase(points: CloudbaseWindPoint[]): WindKeyframes | null {
  const pts = points
    .filter(p => [p.millis, p.speed, p.direction, p.inclination].every(Number.isFinite))
    .sort((a, b) => a.millis - b.millis);
  if (pts.length === 0) return null;
  const epochMs = pts[0].millis;
  return keyframeWind(pts.map(p => {
    const polar = { speed: p.speed, dir_deg: p.direction, incl_deg: p.inclination };
    return { t: (p.millis - epochMs) / 1000, ...windFromPolar(polar), polar, source: 'import' as const };
  }), { interp: 'polar', outside: 'zero', epochMs });
}

/** Keyframes → CloudBASE WindPoints (the field must be anchored with epochMs) */
export function windFieldToCloudbase(field: WindKeyframes): CloudbaseWindPoint[] {
  if (field.epochMs == null) throw new Error('windFieldToCloudbase: field has no epochMs anchor');
  const epochMs = field.epochMs;
  return field.keyframes.map(k => {
    const p = polarOf(k);
    return { millis: Math.round(epochMs + k.t * 1000), speed: p.speed, direction: p.dir_deg, inclination: p.incl_deg };
  });
}

/**
 * Wind series CSV with header `epoch_ms,wN,wE,wD` (scripts/kf-wind-export.ts output)
 * → continuous field anchored at the first sample.
 */
export function parseWindSeriesCSV(text: string): WindContinuous | null {
  const lines = text.trim().split(/\r?\n/);
  const head = lines.shift()?.split(',').map(s => s.trim()) ?? [];
  const col = ['epoch_ms', 'wN', 'wE', 'wD'].map(c => head.indexOf(c));
  if (col.some(c => c < 0)) return null;
  const rows = lines.map(l => l.split(',').map(Number)).filter(r => col.every(c => Number.isFinite(r[c])));
  if (rows.length === 0) return null;
  rows.sort((a, b) => a[col[0]] - b[col[0]]);
  const epochMs = rows[0][col[0]];
  return continuousWind(
    rows.map(r => (r[col[0]] - epochMs) / 1000),
    rows.map(r => r[col[1]]), rows.map(r => r[col[2]]), rows.map(r => r[col[3]]),
    epochMs,
  );
}

/**
 * Wind field from JSON text: a CloudBASE /trackwind response ({ winddata: [...] }),
 * a serialised WindKeyframes ({ kind: 'keyframes', keyframes: [{t, wN, wE, wD}], ... },
 * e.g. scripts/wind-diag.ts --export) or a constant { wN, wE, wD }. Null if unrecognised.
 */
export function parseWindFieldJSON(text: string): WindField | null {
  let o: any;
  try { o = JSON.parse(text); } catch { return null; }
  if (!o || typeof o !== 'object') return null;
  if (Array.isArray(o.winddata)) return windFieldFromCloudbase(o.winddata);
  const finite = (...v: unknown[]) => v.every(x => typeof x === 'number' && Number.isFinite(x));
  if (o.kind === 'keyframes' && Array.isArray(o.keyframes)) {
    const keys: WindKeyframe[] = o.keyframes
      .filter((k: any) => k && finite(k.t, k.wN, k.wE, k.wD))
      .map((k: any) => ({ t: k.t, wN: k.wN, wE: k.wE, wD: k.wD, ...(k.locked ? { locked: true } : {}), ...(k.source ? { source: k.source } : {}) }));
    if (keys.length === 0) return null;
    return keyframeWind(keys, {
      ...(o.interp === 'polar' || o.interp === 'ned' ? { interp: o.interp } : {}),
      ...(o.outside === 'zero' || o.outside === 'hold' ? { outside: o.outside } : {}),
      ...(finite(o.epochMs) ? { epochMs: o.epochMs } : {}),
    });
  }
  if (finite(o.wN, o.wE)) return { wN: o.wN, wE: o.wE, wD: finite(o.wD) ? o.wD : 0 };
  return null;
}

/**
 * Parse a wind field from text (e.g. a URL param).
 *   "N,E,D"                      constant wind (D optional)
 *   "t@N,E,D;t@N,E,D;..."        keyframes at pipeline times t (s)
 * Returns null if the text is malformed.
 */
export function parseWindField(text: string): WindField | null {
  const vec = (s: string): WindVector | null => {
    const v = s.split(',').map(x => parseFloat(x));
    if (v.length < 2 || v.length > 3 || v.some(x => !Number.isFinite(x))) return null;
    return { wN: v[0], wE: v[1], wD: v[2] ?? 0 };
  };
  if (!text.includes('@')) return vec(text);
  const keys: WindKeyframe[] = [];
  for (const part of text.split(';').filter(p => p.trim())) {
    const [tStr, vStr] = part.split('@');
    const t = parseFloat(tStr);
    const w = vStr != null ? vec(vStr) : null;
    if (!Number.isFinite(t) || !w) return null;
    keys.push({ t, ...w });
  }
  return keys.length > 0 ? keyframeWind(keys) : null;
}

/** Apply wind correction: airspeed = ground velocity + wind ("from" convention) */
export function applyWindCorrection(
  velN: number, velE: number, velD: number,
  wind: WindVector,
): { avN: number; avE: number; avD: number } {
  return {
    avN: velN + wind.wN,
    avE: velE + wind.wE,
    avD: velD + wind.wD,
  };
}
