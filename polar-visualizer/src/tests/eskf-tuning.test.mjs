// Ported from sensor_fusion_viewer fusion_viewer/tests/eskfTuning.test.mjs @ dfd950e (node:test → vitest).
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { DEFAULT_FILTER_CONFIG } from '../eskf/filter.ts';
import { DEFAULT_REPLAY_OPTIONS } from '../eskf/replay.ts';
import { DEFAULT_GNSS_VELOCITY_NOISE } from '../eskf/update.ts';
import {
  TUNING_PARAMS, defaultTuning, paramFor, scoreReplay, sliderToValue, tuningChangesLabel,
  tuningFromFile, tuningToConfig, tuningToFile, valueToSlider,
} from '../eskf/tuning.ts';

const close = (a, b, rel = 2e-3) => assert.ok(Math.abs(a - b) <= rel * Math.abs(b), `${a} vs ${b}`);

test('defaults map back to the filter, GNSS and replay defaults', () => {
  const c = tuningToConfig(defaultTuning());
  for (const k of Object.keys(DEFAULT_FILTER_CONFIG.noise)) close(c.noise[k], DEFAULT_FILTER_CONFIG.noise[k]);
  for (const k of ['sigmaFloor', 'verticalScale', 'minNumSV', 'maxSAcc']) close(c.gnss[k], DEFAULT_GNSS_VELOCITY_NOISE[k]);
  close(c.gyroBiasSigmaDps, DEFAULT_REPLAY_OPTIONS.gyroBiasSigmaDps);
  close(c.accelBiasSigmaMg, DEFAULT_REPLAY_OPTIONS.accelBiasSigmaMg);
  assert.equal(tuningChangesLabel(defaultTuning()), 'defaults');
});

test('display units convert to SI', () => {
  const v = { ...defaultTuning(), accelNoise: 100, gyroNoise: 0.01, gyroBiasWalk: 0.002, accelBiasWalk: 0.05 };
  const c = tuningToConfig(v);
  close(c.noise.accelNoiseDensity, 100e-6 * 9.80665);
  close(c.noise.gyroNoiseDensity, 0.01 * Math.PI / 180);
  close(c.noise.gyroBiasRandomWalk, 0.002 * Math.PI / 180);
  close(c.noise.accelBiasRandomWalk, 0.05e-3 * 9.80665);
  assert.throws(() => tuningToConfig({ ...defaultTuning(), gpsSigmaFloor: -1 }), /GPS σ floor/);
  assert.throws(() => tuningToConfig({ ...defaultTuning(), minNumSV: 6.5 }), /Min satellites/);
});

test('slider mapping is monotonic, covers the range and round-trips', () => {
  for (const p of TUNING_PARAMS) {
    close(sliderToValue(p, 0), p.min, 5e-3);
    close(sliderToValue(p, 1000), p.max, 5e-3);
    const pos = valueToSlider(p, p.def);
    close(sliderToValue(p, pos), p.def, p.integer ? 0.2 : 1e-2);
    assert.ok(sliderToValue(p, 250) <= sliderToValue(p, 750));
  }
  assert.equal(valueToSlider(paramFor('accelNoise'), 1e9), 1000);
});

test('changes label and calibration-file round trip', () => {
  const v = { ...defaultTuning(), gyroBiasWalk: paramFor('gyroBiasWalk').def * 3, minNumSV: 8 };
  assert.equal(tuningChangesLabel(v), 'gbW×3 nSV=8');
  const file = tuningToFile(v);
  assert.equal(file.gpsMinNumSV, 8);
  const back = tuningFromFile({ ...file, gpsMaxSAcc_mps: 'bad', gpsVerticalScale: 99 }, defaultTuning());
  assert.equal(back.applied, TUNING_PARAMS.length - 2);
  assert.equal(back.values.gyroBiasWalk, v.gyroBiasWalk);
  assert.equal(back.values.maxSAcc, defaultTuning().maxSAcc);
  assert.equal(back.values.gpsVerticalScale, defaultTuning().gpsVerticalScale);
});

test('scoreReplay splits NIS by speed', () => {
  const frames = [0, 1, 2, 3].map(t => ({ time: t, v: t < 2 ? [0, 0, 0] : [30, 0, -10] }));
  const update = (time, nis, accepted = true) => ({ kind: 'update', time, nis, accepted, innovation: [0, 0, 0] });
  const s = scoreReplay({
    frames,
    events: [update(0, 1), update(1, 3), update(2, 6), update(3, 2), update(3, 40, false), { kind: 'initialized', time: 0 }],
  });
  assert.equal(s.nisStatic, 2);
  assert.equal(s.nisMoving, 4);
  assert.equal(s.movingAccepted, 2);
  assert.equal(s.movingGated, 1);
});
