/**
 * ESKF noise-tuning parameters in display units, their mapping to the filter
 * configuration, slider scaling, and a per-run score for comparing settings.
 */

import { DEFAULT_FILTER_CONFIG } from './filter.ts';
import { STANDARD_GRAVITY } from './propagation.ts';
import { DEFAULT_REPLAY_OPTIONS } from './replay.ts';
import { DEFAULT_GNSS_VELOCITY_NOISE } from './update.ts';
import type { GnssVelocityNoiseOptions } from './update';
import type { ReplayResult } from './replay';
import type { NoiseDensities } from './types';

const DEG = Math.PI / 180;
const G0 = STANDARD_GRAVITY;

export type TuningKey =
  | 'accelNoise' | 'gyroNoise' | 'gyroBiasWalk' | 'accelBiasWalk'
  | 'gpsSigmaFloor' | 'gpsVerticalScale' | 'gyroBiasSigma0' | 'accelBiasSigma0'
  | 'minNumSV' | 'maxSAcc';

export interface TuningParam {
  key: TuningKey;
  label: string;
  /** Short name for run-history labels. */
  short: string;
  unit: string;
  title: string;
  /** Key in the calibration JSON (unit in the name). */
  fileKey: string;
  def: number;
  min: number;
  max: number;
  log: boolean;
  integer?: boolean;
  advanced?: boolean;
}

export type TuningValues = Record<TuningKey, number>;

const N = DEFAULT_FILTER_CONFIG.noise;
const GN = DEFAULT_GNSS_VELOCITY_NOISE;
const R = DEFAULT_REPLAY_OPTIONS;

/** Log-scale noise parameters span ×0.01…×100 around the default. */
function logRange(def: number): { def: number; min: number; max: number; log: true } {
  return { def, min: def / 100, max: def * 100, log: true };
}

export const TUNING_PARAMS: readonly TuningParam[] = [
  {
    key: 'accelNoise', label: 'Accel noise', short: 'accN', unit: 'µg/√Hz', fileKey: 'accelNoise_ug_rtHz',
    title: 'Accelerometer white noise. Higher = trust GPS velocity more, accel less (smoother follows GPS; less IMU detail).',
    ...logRange((N.accelNoiseDensity / G0) * 1e6),
  },
  {
    key: 'gyroNoise', label: 'Gyro noise', short: 'gyrN', unit: '°/s/√Hz', fileKey: 'gyroNoise_dps_rtHz',
    title: 'Gyro white noise. Sets how fast attitude uncertainty grows between GPS fixes.',
    ...logRange(N.gyroNoiseDensity / DEG),
  },
  {
    key: 'gyroBiasWalk', label: 'Gyro bias walk', short: 'gbW', unit: '°/s/√s', fileKey: 'gyroBiasWalk_dps_rtS',
    title: 'Gyro bias random walk. Higher = bias may drift faster (and heading σ grows faster when heading is unobservable).',
    ...logRange(N.gyroBiasRandomWalk / DEG),
  },
  {
    key: 'accelBiasWalk', label: 'Accel bias walk', short: 'abW', unit: 'mg/√s', fileKey: 'accelBiasWalk_mg_rtS',
    title: 'Accelerometer bias random walk. Higher = accel bias tracks faster (more correction of slow drift, noisier bias).',
    ...logRange((N.accelBiasRandomWalk / G0) * 1e3),
  },
  {
    key: 'gpsSigmaFloor', label: 'GPS σ floor', short: 'floor', unit: 'm/s', fileKey: 'gpsVelocitySigmaFloor_mps',
    title: 'Minimum GPS velocity 1σ per axis, applied after sAcc scale.',
    def: GN.sigmaFloor, min: 0.005, max: 2, log: true,
  },
  {
    key: 'gpsVerticalScale', label: 'GPS vertical ×', short: 'vert', unit: '×', fileKey: 'gpsVerticalScale',
    title: 'Multiplier on the GPS vertical velocity 1σ relative to horizontal.',
    def: GN.verticalScale, min: 0.25, max: 4, log: true,
  },
  {
    key: 'gyroBiasSigma0', label: 'Gyro bias σ₀', short: 'gb0', unit: '°/s', fileKey: 'gyroBiasSigma0_dps',
    title: 'Initial gyro bias uncertainty at (re-)initialization.',
    def: R.gyroBiasSigmaDps, min: 0.01, max: 5, log: true,
  },
  {
    key: 'accelBiasSigma0', label: 'Accel bias σ₀', short: 'ab0', unit: 'mg', fileKey: 'accelBiasSigma0_mg',
    title: 'Initial accelerometer bias uncertainty at (re-)initialization.',
    def: R.accelBiasSigmaMg, min: 1, max: 300, log: true,
  },
  {
    key: 'minNumSV', label: 'Min satellites', short: 'nSV', unit: '', fileKey: 'gpsMinNumSV',
    title: 'GPS fixes with fewer satellites are not used.',
    def: GN.minNumSV, min: 3, max: 15, log: false, integer: true, advanced: true,
  },
  {
    key: 'maxSAcc', label: 'Max sAcc', short: 'sAccMax', unit: 'm/s', fileKey: 'gpsMaxSAcc_mps',
    title: 'GPS fixes with a larger speed accuracy estimate are not used.',
    def: GN.maxSAcc, min: 0.2, max: 10, log: true, advanced: true,
  },
];

export function defaultTuning(): TuningValues {
  return Object.fromEntries(TUNING_PARAMS.map(p => [p.key, p.def])) as TuningValues;
}

export function paramFor(key: TuningKey): TuningParam {
  return TUNING_PARAMS.find(p => p.key === key)!;
}

export function isValidTuningValue(p: TuningParam, value: number): boolean {
  return Number.isFinite(value) && value >= p.min && value <= p.max && (!p.integer || Number.isInteger(value));
}

/** Rounds to three significant figures (integers stay integers). */
export function roundTuningValue(p: TuningParam, value: number): number {
  if (p.integer) return Math.round(value);
  return Number(value.toPrecision(3));
}

/** Slider position 0…steps → value. */
export function sliderToValue(p: TuningParam, position: number, steps = 1000): number {
  const a = Math.min(Math.max(position / steps, 0), 1);
  const v = p.log ? p.min * Math.pow(p.max / p.min, a) : p.min + (p.max - p.min) * a;
  return roundTuningValue(p, v);
}

/** Value → slider position 0…steps (clamped). */
export function valueToSlider(p: TuningParam, value: number, steps = 1000): number {
  const v = Math.min(Math.max(value, p.min), p.max);
  const a = p.log ? Math.log(v / p.min) / Math.log(p.max / p.min) : (v - p.min) / (p.max - p.min);
  return Math.round(a * steps);
}

export interface TuningConfig {
  noise: NoiseDensities;
  gnss: Omit<GnssVelocityNoiseOptions, 'sAccScale'>;
  gyroBiasSigmaDps: number;
  accelBiasSigmaMg: number;
}

/** Display-unit values → SI filter/replay configuration. */
export function tuningToConfig(v: TuningValues): TuningConfig {
  for (const p of TUNING_PARAMS) {
    if (!isValidTuningValue(p, v[p.key])) throw new Error(`${p.label} must be between ${p.min} and ${p.max}`);
  }
  return {
    noise: {
      accelNoiseDensity: v.accelNoise * 1e-6 * G0,
      gyroNoiseDensity: v.gyroNoise * DEG,
      gyroBiasRandomWalk: v.gyroBiasWalk * DEG,
      accelBiasRandomWalk: v.accelBiasWalk * 1e-3 * G0,
    },
    gnss: { sigmaFloor: v.gpsSigmaFloor, verticalScale: v.gpsVerticalScale, minNumSV: v.minNumSV, maxSAcc: v.maxSAcc },
    gyroBiasSigmaDps: v.gyroBiasSigma0,
    accelBiasSigmaMg: v.accelBiasSigma0,
  };
}

/** Relative tolerance used to treat a value as the default. */
function isDefault(p: TuningParam, value: number): boolean {
  return Math.abs(value - p.def) <= 1e-3 * Math.abs(p.def);
}

/** Compact description of non-default parameters, e.g. "gbW×3 accN×0.5". */
export function tuningChangesLabel(v: TuningValues): string {
  const parts = TUNING_PARAMS.filter(p => !isDefault(p, v[p.key])).map(p => (
    p.log ? `${p.short}×${Number((v[p.key] / p.def).toPrecision(2))}` : `${p.short}=${v[p.key]}`
  ));
  return parts.length ? parts.join(' ') : 'defaults';
}

/** Values keyed for the calibration JSON (display units named in each key). */
export function tuningToFile(v: TuningValues): Record<string, number> {
  return Object.fromEntries(TUNING_PARAMS.map(p => [p.fileKey, v[p.key]]));
}

/** Parses calibration-JSON values; unknown or invalid entries keep their current value. */
export function tuningFromFile(data: Record<string, unknown>, current: TuningValues): { values: TuningValues; applied: number } {
  const values = { ...current };
  let applied = 0;
  for (const p of TUNING_PARAMS) {
    const raw = data[p.fileKey];
    if (typeof raw === 'number' && isValidTuningValue(p, raw)) {
      values[p.key] = raw;
      applied++;
    }
  }
  return { values, applied };
}

export interface RunScore {
  /** Mean NIS of accepted updates while slower than the moving threshold. */
  nisStatic: number;
  /** Mean NIS of accepted updates while moving. */
  nisMoving: number;
  movingAccepted: number;
  movingGated: number;
}

/**
 * Splits GPS update consistency by speed (filter velocity at the update time).
 * Consistent tuning gives mean NIS ≈ 3 in both regimes.
 */
export function scoreReplay(result: ReplayResult, movingSpeed = 5): RunScore {
  const frames = result.frames;
  const times = Float64Array.from(frames, f => f.time);
  const speedAt = (t: number) => {
    let lo = 0;
    let hi = times.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (times[mid] < t) lo = mid + 1; else hi = mid;
    }
    const v = frames[lo]?.v;
    return v ? Math.hypot(v[0], v[1], v[2]) : NaN;
  };
  let sumS = 0, nS = 0, sumM = 0, nM = 0, gatedM = 0;
  for (const ev of result.events) {
    if (ev.kind !== 'update' || !Number.isFinite(ev.nis)) continue;
    const moving = speedAt(ev.time) >= movingSpeed;
    if (!ev.accepted) {
      if (moving) gatedM++;
      continue;
    }
    if (moving) { sumM += ev.nis; nM++; } else { sumS += ev.nis; nS++; }
  }
  return {
    nisStatic: nS ? sumS / nS : NaN,
    nisMoving: nM ? sumM / nM : NaN,
    movingAccepted: nM,
    movingGated: gatedM,
  };
}
