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
 * A WindField is either a constant WindVector or keyframes in pipeline time
 * (seconds from the first GPS fix). BASE wind is terrain-driven, so the field
 * is parameterised by time, not altitude. See docs/SENSOR-COMPENSATION-PLAN.md.
 */

import { WindVector } from './types';

/** Wind at a pipeline time (seconds from the first GPS fix) */
export interface WindKeyframe extends WindVector {
  t: number;
}

/** Time-varying wind: linear between keyframes, held constant outside them */
export interface WindKeyframes {
  keyframes: WindKeyframe[];
}

export type WindField = WindVector | WindKeyframes;

/** Zero-wind model: ground velocity = airspeed */
export function zeroWind(): WindVector {
  return { wN: 0, wE: 0, wD: 0 };
}

/** Constant wind model (meteorological "from" convention) */
export function constantWind(wN: number, wE: number, wD: number = 0): WindVector {
  return { wN, wE, wD };
}

/** Keyframed wind field; keyframes are sorted by time */
export function keyframeWind(keyframes: WindKeyframe[]): WindKeyframes {
  return { keyframes: [...keyframes].sort((a, b) => a.t - b.t) };
}

/** Wind vector at pipeline time t */
export function windAt(field: WindField, t: number): WindVector {
  if (!('keyframes' in field)) return field;
  const k = field.keyframes;
  if (k.length === 0) return zeroWind();
  if (t <= k[0].t) return k[0];
  const last = k[k.length - 1];
  if (t >= last.t) return last;
  let i = 1;
  while (k[i].t < t) i++;
  const a = k[i - 1], b = k[i];
  const s = b.t > a.t ? (t - a.t) / (b.t - a.t) : 1;
  return {
    wN: a.wN + (b.wN - a.wN) * s,
    wE: a.wE + (b.wE - a.wE) * s,
    wD: a.wD + (b.wD - a.wD) * s,
  };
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
