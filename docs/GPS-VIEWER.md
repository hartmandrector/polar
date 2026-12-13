# GPS Flight Viewer

Post-flight analysis tool that overlays the full aerodynamic segment model onto real FlySight GPS data. Two synchronized 3D scenes — inertial frame and body frame — replay the flight with force vectors, moment arcs, and solved control inputs at every timestep.

![GPS Deployment](../polar-visualizer/docs/gifs/GPS-Deploy.gif)

## Overview

The GPS viewer bridges the gap between the theoretical aerodynamic model and real-world flight data. It takes raw GPS tracks (position, velocity, altitude at 5–20 Hz), runs them through a processing pipeline, and evaluates the segment model at each point to show what the aerodynamics were doing during the flight.

**Key capabilities:**
- Dual-scene replay: inertial frame (world-fixed camera) and body frame (pilot-fixed camera)
- Per-segment force vectors (lift, drag, side force) with CP-adjusted arrow origins
- Moment arcs (pitch, roll, yaw) from the segment model
- Control inversion solver — estimates pilot inputs from measured angular accelerations
- Head sensor fusion — quaternion overlay from FlySight fused IMU data, or the in-app ESKF run on raw `SENSOR.CSV`
- Sensor compensation — IMU-refined exit and line-stretch timing; head-motion (lever-arm) correction of GNSS velocity is implemented but **off by default** (`?headMotion=1`) (see [SENSOR-COMPENSATION-PLAN.md](SENSOR-COMPENSATION-PLAN.md))
- Wind — 3-D time-varying wind field; airspeed = ground velocity + wind, from a selectable source (CloudBASE pull, filter or polar-fit estimate, URL)
- Wind vector — optional downwind arrow and marker on a 1 m reference sphere, shown in both inertial and body frames when wind is non-zero; controlled by the `Wind vector (3D)` checkbox and `?windVector=0|1`
- Deployment sequence rendering with a GPS-driven pilot pendulum
- Keyframe camera editor for video production
- Automated PNG capture with full state serialization for Playwright

## Data Pipeline

### Input

The primary input is a FlySight 2 CSV (`TRACK.CSV`) containing GNSS fixes:
- Latitude, longitude, altitude (WGS84)
- North/east/down velocity components
- Timestamps at 5–20 Hz

Optional:
- raw `SENSOR.CSV` beside the track — runs the in-app ESKF (head attitude, IMU event timing; head-motion correction only with `?headMotion=1`);
- fused sensor CSV (`SENSOR_fused_fusion.csv`) with IMU quaternions for the head overlay (older recordings);
- a wind source (see [Wind](#wind)).

### Processing Stages

```
TRACK.CSV ─(head-motion correction, only with ?headMotion=1)→ parse → smooth → wind → derive rates
          → decompose forces → match AOA → solve controls
```

0. **Head-motion correction (off by default).** With `?headMotion=1`, once the ESKF has run, `v_neck = v_sensor − R(ω × r)` is subtracted from the raw GNSS velocity *before* smoothing (`head-motion-correction.ts`, arm from `lever-arms.ts`), and the track is re-processed. Both filters are linear, so the derived accelerations are corrected consistently. Disabled by default after testing: the rigid head/neck model is not good enough yet and it added more artifacts than it removed.

1. **Parse & smooth.** Raw GPS positions and velocities are parsed and smoothed (SG windows 21, 11, 7; 21-point least-squares slope) to reduce GNSS noise.

1b. **Wind.** The active `WindField` is evaluated per point and air-relative velocity is stored as `airN/airE/airD` beside the inertial `velN/velE/velD`. Aerodynamic quantities (AOA, the canopy lift/drag split, exit path pitch, deploy chain trailing direction) use air velocity; forces, positions and ground-speed charts stay inertial. Zero wind reproduces the previous output exactly.

2. **Derive body rates.** Roll rate (p), pitch rate (q), yaw rate (r) are computed from the attitude time series. Angular accelerations (ṗ, q̇, ṙ) are derived numerically for the control solver.

3. **Force decomposition.** At each point, the measured acceleration is decomposed into aerodynamic and gravitational components. The acceleration ratio yields observed CL and CD:

$$C_L = \frac{k_L \cdot g}{q / (m/S)} \qquad C_D = \frac{k_D \cdot g}{q / (m/S)}$$

where $k_L$ and $k_D$ are the lift and drag load factors from the acceleration decomposition.

4. **AOA matching.** The observed CL is matched against the segment model via binary search (`matchAOABinarySearch` in `wse.ts`). The search evaluates the full segment model at candidate α values until the predicted CL matches the observed CL within tolerance. Search range: −3° to 50° (covers full flight envelope including flare).

5. **Canopy state estimation.** For canopy flight phases, the estimator computes roll method (transversal vs coordinated turn — see [Paraglider Roll](PARAGLIDER-ROLL.md)), brake state, and blended roll transitions at deployment boundaries.

### Pipeline Output

Each processed point contains:
- Position and velocity in NED
- Derived angles: AOA, sideslip, flight path angle, heading
- Body rates and angular accelerations
- Observed CL, CD, L/D
- Matched AOA from segment model
- Solved control inputs (when control solver is enabled)

## Dual-Scene Architecture

The viewer renders two independent Three.js scenes side by side:

### Inertial Frame (GPSScene)
- Camera fixed in world space, flight path visible as a trail
- Vehicle model (wingsuit or canopy + pilot) positioned and oriented at each GPS point
- Force vectors rendered in world coordinates
- Useful for seeing the overall flight trajectory and how forces relate to the flight path

### Body Frame (BodyFrameScene)
- Camera fixed relative to the vehicle — the world rotates around the pilot
- Same force vectors and moment arcs, but in the pilot's reference frame
- Useful for seeing what the aerodynamics look like from the pilot's perspective
- Shows how CP positions, differential forces, and moments change with pilot input

Both scenes share the same data pipeline and update synchronously via the transport bar (play/pause/scrub).

## Aerodynamic Overlay

The `GPSAeroOverlay` evaluates the full segment model at each GPS point and renders:

### Force Arrows
Per-segment lift (blue), drag (red), and side force (cyan) arrows. Arrow origins are positioned at the segment's center of pressure, not the geometric center — this means arrows shift along the chord as CP moves with AOA and control inputs.

**CP positioning with solved controls:** When the control solver is active, a second evaluation pass (Pass 2b) re-evaluates the segment model with the solved control inputs. The CP from this controlled evaluation positions the arrows, showing where the forces actually act given the estimated pilot inputs. Segment state is snapshot/restored to prevent mutation between frames.

**Pilot body segments** (pitchOffset > 45°, i.e., hanging under canopy) are excluded from CP offset to prevent arrows rendering at knee level — they stay at the segment geometric center.

### Moment Arcs
Curved arrows at the CG showing pitch (red), yaw (green), and roll (purple) moments from the segment model. Separate arcs show measured body rates (angular velocity) for comparison.

### Last-Converged Fallback
When the control solver fails to converge (typically 1–2 frames during dynamic maneuvers), the arrow positions hold at the last converged CP rather than snapping back to neutral. This prevents visual jitter. The solver readout still shows the true convergence state.

## Control Inversion Solver

The control solver estimates what pilot inputs would produce the measured angular accelerations. It uses Newton-Raphson iteration on Euler's rotation equation:

$$\mathbf{M}_{required} = [I] \cdot \dot{\boldsymbol{\omega}}_{measured} + \boldsymbol{\omega} \times ([I] \cdot \boldsymbol{\omega})$$

The solver adjusts control inputs until the aerodynamic model's predicted moments match the required moments.

### Wingsuit Solver
3×3 Newton: pitchThrottle, rollThrottle, yawThrottle → roll, pitch, yaw moments. Controls clamped to ±1.0 to match the segment model's internal clamp. Roll gain of 2.0 gives the GPS solver more authority than the gamepad model (effective ±6° differential AOA per segment).

### Canopy Solver
4-input damped least-squares: brakeLeft, brakeRight, frontRiserLeft, frontRiserRight → 3 moment equations. Uses pseudo-inverse with L2 regularization (λ=0.1) to handle the underdetermined system, preferring minimum total input. All inputs clamped [0, 1].

### UI Toggle
The "Control Solver" checkbox (default: off) controls whether the solver runs. When off: no solver computation, arrows at neutral CP, solver readout hidden, moment inset hidden. When on: full solver, CP-adjusted arrows, readout with convergence status and solved control values.

## Head Sensor Overlay

When a fused sensor CSV is available, the viewer renders a head model (GLB) oriented by the IMU quaternion at each timestep. For how the ESKF that produces `SENSOR_fused_eskf.csv` aligns attitude using GPS velocity, see [ESKF-ATTITUDE.md](ESKF-ATTITUDE.md).

### Headless Body Swap
While the head model is shown (fused sensor or camera head data loaded), both scenes swap the wingsuit body from `WSV9.glb` to `WSV9nohead.glb` so the pilot doesn't have two heads. The headless GLB shares the full model's local frame and is parented to it at identity; `WingsuitBodySwap` (`wingsuit-body-swap.ts`) toggles mesh visibility and also respects **Hide GLB**. If `WSV9nohead.glb` fails to load, the full body stays visible.

### Quaternion Pipeline
The fused CSV provides scalar-first quaternions (qw, qx, qy, qz), NWU body-to-earth, acting on the remapped sensor vector `[s_z, s_x, s_y]` (`v_earth = R(q)·[s_z, s_x, s_y]`). The pipeline:
1. Slerps between adjacent sensor samples for smooth interpolation
2. Remaps NWU → GPS-scene Three.js world (x=West, y=Up, z=North): `(qy, qz, qx, qw)`. With this remap the head group's local axes are exactly the raw sensor axes (x, y, z).
3. Orients the head mesh within that sensor frame (`HEAD_MODEL_QUAT`): a 180° turn about Y aligns the FlySight axis arrows in `headfs.glb` (sensor x=right, y=up, z=back on the back of the helmet) with the sensor axes, then a body-frame mount pitch (`MOUNT_PITCH_DEG = 20°`, head nose-up relative to the sensor) accounts for the sloped helmet back. Calibrated from a static "eyes on the horizon" recording: the device is physically tilted 34°, and the head mesh is modelled ~14° nose-up relative to its device in the GLB.

### Sensor Vectors
Drawn at the FlySight device position on the head:
- **Yellow** — specific force, `accel_earth_*` (gravity included, ≈1 g up in steady flight). Falls back to raw `accel_body_*` for exports without earth columns.
- **Orange** — kinematic acceleration, `earth_accel_*` (ESKF calibrated, gravity removed). Hidden when the column is absent.
- **Curved arrows** — `gyro_*` around the sensor x/y/z axes (right-hand positive).
- **Purple** — magnetometer (axes unverified; kept as previously rendered).

Earth-frame vectors are rotated into the head group's local frame with the sensor's world quaternion, so they point along their true earth direction in both the inertial and body-frame scenes. Camera-driven head orientation (`getCameraHeadThreeQuat`) keeps its previous appearance via a legacy correction and still needs verification.

### Placement and Ground Heading
- The head pivots at `NECK_OFFSET = (0, 0.06, 0.62)` in wingsuit GLB units: the centre of the `WSV9nohead` neck-stub opening.
- In ground mode with sensor data, both scenes stand the body with its chest facing the head's heading (`getHeadingAtTime`). That heading comes from the head's ear-to-ear axis, not the CSV Euler `yaw`, which flips 180° when the head looks down past ~45° (the sensor's reference axis passes vertical).

### Time Alignment
Auto-alignment uses the `gps_time` column in the fused CSV to compute an offset between sensor time and pipeline time: `offset = sensorT − pipelineT`. The GPS start index is detected from the first valid `gps_time` entry, with a fallback to `gps_lat > 1` when the column is absent.

### Race Condition Handling
Sensor data may arrive before the GLB model finishes loading. A `pendingSensorData` queue stores the data and applies it once the model is ready. The model loader checks `sensorData.length > 0` before setting initial visibility.

### Head Model Source
The **Head model** selector picks the orientation source: **Fused CSV** (sensor_fusion_viewer export), **Camera head position** (Gyroflow; overlays the fused-CSV sensor vectors, as before), or **ESKF head (Polar)**. Loading a source selects it, but loading a fused CSV keeps Camera selected when camera data exists, which was the old camera-priority behavior.

### In-App ESKF (raw SENSOR.CSV)
**Load SENSOR.CSV (ESKF)** runs the GPS-velocity-aided ESKF from sensor_fusion_viewer inside Polar, so the fused-CSV round trip is no longer needed. Spec: `sensor_fusion_viewer/POLAR-ESKF-PORT.md`.
- `src/eskf/` is a verbatim copy of `fusion_viewer/src/eskf` at commit `dfd950e`. The only change is that `AxisRemap` is defined locally in `axisRemap.ts`. Do not change the filter math without re-running the parity test.
- `src/gps/sensor-csv.ts` parses SENSOR.CSV into typed arrays. `src/gps/time-sync.ts` computes the **median** `$TIME` offset and never uses the first entry, which was 963 ms off on 2026-11-21.
- **Whole-second `$TIME` ambiguity.** On most 2026-11 recordings, 15–55% of `$TIME` entries carry the neighbouring second, and the correct group is not always the largest. The median was wrong on pormenaz: mean NIS 55 instead of 1.27. `wholeSecondCandidates` groups the offsets by whole second; groups holding at least 5% of entries become candidates. With more than one candidate, `resolveWholeSecondSync` scores each one with a 60 s ESKF run over the window with the most GNSS acceleration. A candidate replaces the median group only if its mean NIS is at least 2× lower. This adds about 1–2 s. Recordings with a single group (dome 2026-11-21) keep the plain median, so parity holds. The panel shows the choice, e.g. "Sync: $TIME auto +1 s vs median (window NIS 55.5; 0 s: 986.9)".
- **GPS shift (s)** (advanced input) is added on top of the resolved sync. It is saved per track in `localStorage` and carried by capture URLs as `gpsShift=`.
- `gps-viewer/eskf-pipeline.ts` (`runPolarEskf`) uses the seed and options from `eskf-reference.mjs`: device-quaternion seed, gyro scale 1.14 when device quaternions exist, zero biases, identity remap, default tuning, NIS gate 1e4, re-initialization on, GPS shift 0, start at the recording start. It returns struct-of-arrays results per IMU sample:
  - time: `tSensor`, `tPipeline`, `utcMs`
  - state: `status`, `qEskf`, `qViewer`, `velNwu`
  - acceleration: `earthAccelNwu/Ned` (m/s², gravity removed)
  - rates and biases: `bodyRate`, `gyroBias`, `accelBias`
  - uncertainty: `headingSigma`, `tiltSigma`
  - run record: summary and events
- Time base: `tPipeline = (tSensor·1000 + offsetMs − startEpochMs) / 1000`.
- The replay runs in `eskf-worker.ts` (≈25–35 s for 20 min at 200 Hz), with progress, Cancel, and a cache of 2 results. `eskf-head-adapter.ts` converts the result to `HeadSensorPoint[]` at 50 Hz, using the fused-CSV export conventions and auto-alignment. The last result is exposed as `window.__polarEskf`.
- Parity: `src/tests/eskf-parity.test.ts` compares against `src/tests/fixtures/dome-2026-11-21.eskf-ref.json`. The source CSVs are not committed; the test reads their paths from the fixture or from `ESKF_PARITY_SENSOR`/`ESKF_PARITY_TRACK`, and skips when they are absent.
- The ESKF itself is unchanged; its result feeds **IMU event timing** (see [Anchors and Timing](#anchors-and-timing)) and, only with `?headMotion=1`, the **head-motion correction** (stage 0 above, arm from [lever-arms.ts](../polar-visualizer/src/gps-viewer/lever-arms.ts): sensor → neck pivot → riser → CG, measured/estimated flags, `standing`/`canopy` postures, 33.7° mount tilt). Nothing feeds back into the filter.
- Not done: magnetometer calibration. Old-firmware files without device quaternions fall back to a level + North seed, and the UI warns that heading is unreliable; they get neither correction nor IMU timing.

### Auto-Load and Captures
- When a track is loaded from `public/` (`?track=`, capture sessions), the viewer looks for `SENSOR.CSV` beside it. If that file declares device quaternions (checked from its first 64 KB), the ESKF runs automatically and its head is selected. Old-firmware files are skipped, so their fused CSV stays in use. Drag-and-dropped tracks have no folder, so nothing is auto-loaded.
- In URL auto-configuration, the fused-CSV auto-detection is skipped when the ESKF head is available. `window.__sessionReady` waits for the ESKF run so PNG captures include its head. The Playwright capture test (`C:\dev\playwright-capture\tests\polar-capture.test.ts`) waits up to 300 s for it.
- Capture sessions and URLs carry `head=<source>`, `eskfSensor=<path>` and `gpsShift=<s>`. When the ESKF head is selected, `sensor=` is omitted. A `SENSOR.CSV` loaded by hand is only reproducible in captures if it is served beside the track.

## Deployment Rendering

The viewer handles the wingsuit → canopy transition with phase-aware rendering:

### Phases
- **Freefall** — wingsuit model with wingsuit aero overlay
- **PC toss → line stretch** — deployment renderer with bridle/PC/lines segments, raw pipeline angles for orientation
- **Line stretch → full inflation** — canopy scaling up, unified slerp from frozen wingsuit quaternion to canopy hang quaternion
- **Full flight** — canopy model with canopy aero overlay

### Anchors and Timing
[deploy-replay.ts](../polar-visualizer/src/gps-viewer/deploy-replay.ts) builds `DeployAnchors`: `pcToss → bridleTaut → bagOut → lineStretch → maxAoa → snivelEnd → fullFlight`, each tagged `detected` / `estimated` / `manual`.
- **Line stretch** is detected from the opening shock in the GPS speeds (`deploy-detector.ts`):
  - The search starts at the pre-deployment float so a hard flare can't win.
  - The sample rate comes from the median dt near the transition.
  - The shock is the peak **drag** deceleration (the aero acceleration component opposing the air velocity), not |a − g|. A flare is mostly lift, so on older tracks with no float it used to out-pull a soft opening (06-07-2023, 08-17-2022 and 09-04-2022 had line stretch ~4–6.5 s early). Other tracks moved ≤ 0.1 s.
- **IMU refinement** (`imu-event-detector.ts`, after the ESKF runs): line stretch = first |f| > 1.8 g before the opening-load peak, after the last float; push-off = end of the leg drive. **The speeds decide, the IMU only refines:** the IMU may move the GPS line stretch by at most `MAX_LINE_STRETCH_SHIFT_S` (1.5 s), otherwise the GPS time is kept with a warning. Flares and low-g floats are not required. Anchors from this path are tagged `lineStretchSource` / `pushOffSource = 'imu'`.
- **Mode hold until line stretch** (`holdModeUntilLineStretch` in `deploy-detector.ts`):
  - The flight computer works on ground speed, so wind at the opening (or the flare) can switch it to Deploy/Canopy 1.5–5 s early.
  - After detection, points from that switch up to line stretch are relabelled with the pre-deploy mode (Wingsuit or Freefall). The original label is kept in `flightMode.rawMode`.
  - It is idempotent: the detector reads `rawMode`, and an ESKF re-detect undoes and re-applies the hold.
  - It runs right after the pipeline, before the control solver, charts and scenes, and also in the wind-estimator worker.
  - When line stretch comes *before* the switch, nothing is held.
- **Pre-line-stretch anchors** are back-calculated: `lead = throw + container + chain length / (0.4·airspeed)`, clamped to 0.8–3 s (`PC_LEAD_MODEL`).
- **Overrides** (Deploy timing inputs, URL `lsOffset` / `pcLead`): shift line stretch, or set the PC-toss lead directly.
- `deployFraction` eases 0→1 from line stretch to snivel end.

### Pilot / Canopy Pose
[deploy-pose.ts](../polar-visualizer/src/gps-viewer/deploy-pose.ts) precomputes the pose series (`timeline.pose`) read by `fix-orientations.ts` and both scenes:
- **PC toss → line stretch:** wingsuit pose frozen at PC toss (aero angles are contaminated by PC/bridle drag).
- **Line stretch →:** the pilot is a damped pendulum in the canopy's symmetry plane, driven by the GPS specific force `f = a − g` (the pilot hangs along `f`; horizontal deceleration tilts it and starts the swing, vertical deceleration only stiffens it):
  `Θ'' = −ω² sin(ρ − ρline) − 2ζω ρ'`, with `ρ = Θ − Φ` the pilot pitch relative to the canopy, `ρline` the pitch of `f` in canopy body axes, `Φ` the canopy's in-plane attitude and `ω² = clamp(|f|, 3, 40) / L`. `L` = 0.5 m, ζ = 0.2 until full flight easing to 0.3 (calibrated against the head IMU on six jumps: `scripts/deploy-swing-diag.ts`).
- **Guards** against artifacts: canopy pitch rates above 3 rad/s carry the pilot rigidly with the canopy, and the swing is limited to 100° from the line, so the pilot can never loop. In steady flight the pilot hangs along `f` (about vertical).
- The wingsuit→canopy pitch difference at line stretch seeds the swing; the roll/yaw remainder decays over 0.4 s.
- The body-frame view's reference frame eases from the pilot to the canopy over 0.5 s, so the swing is the pilot rotating relative to the canopy frame.
- `pt.fixed` (rates, solvers) is the frozen wingsuit pose blended to the canopy attitude over 0.5 s after line stretch.
- Tunables: `DEPLOY_POSE_PARAMS`.

### Chain (PC / bridle / bag)
[deploy-chain.ts](../polar-visualizer/src/gps-viewer/deploy-chain.ts) precomputes `timeline.chain` (pilot-relative inertial NED meters); `gps-deploy-renderer.ts` just reads it and drives the shared `DeployRenderer` (10 `bridalsegment.glb` segments + PC + snivel bag, the same assets as the sim).
- **PC toss → bridle taut:** PC thrown to the right, pays the bridle out along the relative wind (eased start, slight whip); segments unstow as the payout passes them.
- **Bridle taut → bag out:** bridle straight, container opening.
- **Bag out → line stretch:** bag drags the suspension lines out until the 7.4 m chain is straight.
- **Line stretch →:** the real `BridleChainSim` (`sim/bridle-sim.ts`) runs over the rest of the track, anchored to the canopy's bridle-top and driven by the GPS motion (PC drag and gravity). Extra constraint passes plus a hard `projectChain` length clamp keep the segments exactly one segment length apart (no gaps).
- **Canopy position lerp:** at line stretch the canopy hangs from the bag (its top at the end of the chain). Over `CANOPY_LERP_S` (0.5 s) the chain anchor lerps from the bag position to the canopy's bridle-top, and the canopy GLB origin lerps from that offset to the pilot (`frame.canopyOffset`). The canopy aero overlay shifts its draw origin and lever arms by the same offset, so ω × r uses the displaced canopy.
- The bridle-top attachment is the `bridleTop` landmark scaled by the canopy GLB scale and the span/chord deploy scale (`canopyDeployScale`: span 0.1 + 0.9d, chord 0.3 + 0.7d, same as the aero segment model and the main viewer).
- The canopy hangs along the chain at line stretch and its attitude lerps to the estimator attitude over the same 0.5 s (`frame.canopyQuat`); the canopy GLB, the canopy aero overlay axes and the chain anchor all use it.
- The canopy aero overlay evaluates the segment model with `controls.deploy` = the slider fraction (primed each frame), so segment areas, positions, lever arms and forces are the deployed ones.
- Pre-line-stretch motion is kinematic, timed by the anchors; only post-line-stretch is simulated. Tunables: `DEPLOY_CHAIN_PARAMS`.

### Slider
`deploy-slider.ts` adds a slider plate (`slider.glb`) as a child of the canopy GLB group in both scenes, sliding along the lines from just under the canopy (deploy 0) to above the pilot's head (deploy 1); it counter-scales the canopy's horizontal inflation scale so it isn't squashed.
- The slider can't be observed, so its position is the **deploy fraction** and is calibrated to reach the bottom at the full-flight anchor (or 4 s after line stretch if none was detected). The shape follows the sim (`CanopyDeployManager`): a 0.6 s snivel to 0.15, then a rate ∝ airspeed², so it drops quickly at first and slowly at the end as the canopy decelerates.
- The deploy fraction also drives the canopy's horizontal scale, the canopy aero overlay and the chain anchor, so the canopy now spreads as the slider descends (it previously followed an unrelated ease that reached 1 at snivel end).

### Roll Method Blend
- Canopy roll blends from full transversal to coordinated turn over 2s after deployment end

## Wind

[wind-model.ts](../polar-visualizer/src/gps/wind-model.ts) defines `WindField`: a constant vector, keyframes (`interp` `ned` or `polar`, `outside` `hold` or `zero`, optional `epochMs` UTC anchor) or a continuous per-sample series. "From" convention: air = ground + wind, NED, positive `wD` = rising air (same as CloudBASE). Converters cover CloudBASE WindPoints (speed / direction / inclination), `kf-wind.csv` series and serialised fields (`parseWindFieldJSON`).

The **Wind source** dropdown (sidebar, under Roll Method) fetches or computes the wind when selected. To inspect the result, pick **Wind (speed, N/E/D)** on the middle time chart. It plots the applied wind (`air* − vel*`) for any source.

The sidebar **wind flag** panel (under the speed polar) shows the wind at the cursor:
- a north-up compass with a cyan downwind flag and a grey air-heading needle;
- a lift/sink bar.

It is updated by `updateReadout`. The speed polar and wind flag share a `#speed-polar-group` wrapper, so the playwright-capture repo screenshots both together into `polar-speed-chart_<date>`. It falls back to `#speed-polar-chart` alone on older builds.

On the speed polar, the **blue marker** uses wind-corrected sustained speeds to
show where the vehicle is flying on its aerodynamic polar. The **orange ring**
uses sustained speeds computed from ground velocity, with no wind, and carries
the **orange 8-second trail** to emphasize the earth-referenced flight history.
The wind-corrected marker has no trail. The separate dynamic-speed trail (actual
ground horizontal speed versus vertical speed) stays purple. CL/CD and L/D
views keep their existing trace and cursor colors.

| Option | Behaviour |
|---|---|
| None | Zero wind |
| URL (`?wind=`) | `N,E,D` or `t@N,E,D;…` from the URL |
| CloudBASE (pull) | Live pull of `/trackwind/<id>` via the dev server (`/api/cloudbase-wind`, forwards the browser's CloudBASE cookie; `CLOUDBASE_URL` overrides `localhost:9000`). Cached as `cloudbase-wind.json`, used as the fallback |
| Kalman filter (estimate) | `kf-wind.csv`; computed on demand by `scripts/kf-wind-export.ts` (wingsuit-kalman-filter, wingsuit phase only) |
| Polar fit (estimate) | `polarfit-wind.json`; one constant per phase from `scripts/wind-diag.ts --export` |
| Polar estimator (auto) | Continuous wind fitted to the polars in a browser worker ([wind-estimator.ts](../polar-visualizer/src/gps/wind-estimator.ts), ~3 s). The status line shows the per-section rms (vs zero wind), the mean confidence and any fallbacks. Works for drag-and-drop tracks |

↻ re-pulls / re-estimates. Pull and file-estimate sources need a track served from `public/`. Changing the source re-runs the track (ESKF cached) and keeps the playhead; the status line shows the mean wind over the span the source covers. The selection is saved in capture sessions and as `windSource=` / `cbTrack=` / `wind=` URL params, including frame-capture URLs. The headless capture browser has no CloudBASE sign-in, so it falls back to the cached `cloudbase-wind.json`. Every successful pull from your own browser refreshes that cache. The default stays `none` (or `url`) until we settle on one. Plan, diagnostics (`scripts/wind-diag.ts`) and findings: [WIND-ESTIMATOR.md](WIND-ESTIMATOR.md).

## Exit Pose (Ground → Flight)

[exit-pose.ts](../polar-visualizer/src/gps-viewer/exit-pose.ts) is the single definition of the exit orientation, used by `fix-orientations.ts` and both scenes. `detectExit()` supplies the window (`leanStartIndex` → `settledIndex`) around the push-off. Tunables live in `EXIT_PARAMS`.

Pitch (θ, relative to push-off):
1. **Lean** — from 1.5 s before push-off: 90° (standing) → 45° at −0.5 s → horizontal at +0.3 s (monotone cubic, no pause at the knot)
2. **Dive** — horizontal → flight-path angle (−γ, α = 0) over ~1 s; no aero moment yet
3. **Trim** — as airspeed goes 15 → 30 m/s, θ blends from −γ to the solved aero θ (γ + α), so the pitch-into-trim timing is set by airspeed

Roll follows aero roll with the same airspeed weight (0 before). Heading blends from the ground (head-sensor) heading to the flying heading during the first second of the lean, then eases into aero heading with the airspeed weight. Original aero angles are kept in `pt.rawAngles` so `fixOrientations` is idempotent.

## Keyframe Camera Editor

The `KeyframeEditor` supports per-scene camera keyframes for video production:
- Position (spherical interpolation for orbit-aware movement) + zoom (linear)
- Independent keyframes for inertial and body frame scenes
- Smoothstep easing between keyframes
- Save/load as JSON with GPS timestamps
- Capture range (start/end) for trimming output
- Timeline track UI with diamond markers below the transport bar

## Start Metrics Overlay

The **Display overlays** dropdown selects **None**, **Data overlays** (the
existing legends and readout), or **Start metrics**. Start metrics replaces the
data legends in both 3D panes; it does not change any geometry visibility toggles.
The **Start metrics** heading and all metric rows form a compact left-aligned
column, with a small tab-like gap between labels and values.

The start overlay always shows elapsed time since the detected push-off and
current total GPS speed (3D ground-relative speed, in mph). The three metrics
count with the current position, speed, and elapsed time until their own event,
then display **locked** values:

- **First 1:1:** the first sample after exit with horizontal GPS speed at least
  downward speed. Shows horizontal displacement `x`, vertical position `y`
  (negative below exit), total GPS speed, and elapsed time.
- **Cross 1:1:** horizontal displacement from exit reaches altitude lost.
  Shows altitude lost (labelled **Distance**) and elapsed time at the crossing.
- **Feather:** horizontal displacement from exit at 200 m below exit, plus
  elapsed time.

The definitions follow CloudBASE's start geometry: horizontal distance is radial
displacement, not accumulated path length; first/cross 1:1 ignore the first 5 m
of drop to reject launch noise. Cross and feather crossings are linearly
interpolated between bracketing samples (without extrapolation); first 1:1 uses
the first qualifying sample. Polar uses its smoothed NED positions/velocities
and its detected exit, including IMU refinement when available, so exact values
may differ from CloudBASE's raw GPS and exit labels.

Before exit the metric counters wait at zero. If no exit is detected the overlay
explicitly reports **Exit not detected**. Unreached metrics remain live rather
than displaying a fabricated final result. Scrubbing backward unlocks metrics as
appropriate; the calculation is independent of playback history. Live playback
and PNG capture interpolate the counters between GPS samples.

## Automated PNG Capture

The capture system serializes the complete viewer state into URL parameters for headless Playwright rendering:

### URL Parameters

The PNG Capture panel has independent checkboxes for force lines (lift/drag/side)
and their reference velocity arrows together, rotation rate arcs, rotation
acceleration and per-segment moment arcs together, the white acceleration ball,
and position trails (pilot and canopy). They affect both
scenes immediately, including while paused, and are preserved in capture sessions
and generated capture URLs. All default to enabled; older sessions without these
settings keep the existing display. The acceleration-ball checkbox controls the
3D ball independently of the arcs; it does not affect the speed chart's
acceleration marker. The Display overlays dropdown controls the text
legends/readout separately; its selection is saved as `overlayMode` in capture
sessions. Older `displayOverlays` booleans still restore Data overlays/None.

| Parameter | Example | Description |
|-----------|---------|-------------|
| `track` | `07-29-25/TRACK.CSV` | GPS track file path |
| `sensor` | `07-29-25/SENSOR_fused_fusion.csv` | Fused sensor CSV path (also set when the CSV is loaded via **Load Fused CSV**, if it is served beside the track in `public/`) |
| `headOffset` | `12.34` | Head sensor time offset in seconds (overrides auto-alignment) |
| `trim` | `10` | Trim offset value |
| `roll` | `blended` | Roll method |
| `overlays` | `start` | Text overlays: `0`/`none` = None, `1`/`data` = Data overlays (default), `start` = Start metrics |
| `forces` | `0` | Lift/drag/side force lines and reference velocity arrows (0/1, default 1) |
| `rotationRates` | `0` | Rotation rate arcs (0/1, default 1) |
| `rotationAccels` | `0` | Rotation acceleration and per-segment moment arcs (0/1, default 1) |
| `accelBall` | `0` | White 3D acceleration ball (0/1, default 1) |
| `trails` | `0` | Pilot and canopy position trails (0/1, default 1) |
| `solver` | `0` | Control solver enabled (0/1) |
| `axis` | `none` | Axis helper mode |
| `kf` | `1` | Keyframe mode enabled (0/1) |
| `keyframes` | `<base64>` | Full keyframe data as base64 JSON |
| `head` / `eskfSensor` / `gpsShift` | `eskf` / `…/SENSOR.CSV` / `0` | Head source, ESKF sensor file, ESKF GPS shift |
| `headMotion` | `1` | Opt in to the head-motion (lever-arm) GNSS correction (off by default) |
| `lsOffset` / `pcLead` | `0.5` / `1.8` | Deploy timing overrides |
| `wind` / `windSource` / `cbTrack` | `2,-1,0` / `cloudbase` / `<uuid>` | Wind field and source |

The complete, current list is in [url-parameters.md](../.github/skills/browser-dev/references/url-parameters.md).

### Capture Flow
1. UI click → `buildCaptureSession()` reads all current state
2. `buildCaptureUrl()` constructs a self-configuring URL with all params
3. POST to `localhost:3333/capture-polar` with the URL and session data
4. Playwright navigates to the URL, waits for `window.__sessionReady = true`
5. Renders each frame as PNG via the `renderFrame` callback

### Sensor Auto-Detection
When a track path is provided via URL, the viewer tries to auto-detect the fused sensor CSV in the same folder, checking `SENSOR_fused_fusion.csv`, `SENSOR_fused_eskf.csv`, `fused.csv`, `sensor_fused.csv` in order. A HEAD request with content-type check guards against Vite's SPA fallback returning HTML for missing files.

## Roll Methods

The roll estimation problem for paragliders and parachutes is non-trivial — the pilot hangs below the wing on long lines, so "roll" isn't directly observable from GPS velocity alone. The full derivation of the transversal and coordinated turn models, including the force decomposition geometry, is in **[Paraglider Roll](PARAGLIDER-ROLL.md)**.

The canopy estimator supports four roll methods:

| Method | Description |
|--------|-------------|
| `aero` | Pure aerodynamic roll from CL decomposition |
| `coordinated` | Coordinated turn — roll derived from turn rate and airspeed |
| `full` | Full transversal — roll from lateral acceleration only |
| `blended` | Phase-based: full transversal during deployment (ΔF_b=0), coordinated after full inflation, 2s smoothstep transition |

Default is `blended`, which gives accurate roll during deployment (when brakes are stowed and there's no differential brake force) and coordinated turn during normal canopy flight.

**Windy turns:** `coordinated` / `blended` lean on the ground-referenced turn rate, which wind distorts (a turn into strong wind draws an off-centre acceleration circle, like a hard-iron magnetometer error). On 2026-11-23 at 22:19.5 this made the canopy reverse ~90° and snap back late in a 360. `aero` uses the aerodynamic normal force and avoids it — select it and re-run the ESKF. Whether `aero` (or wind-corrected non-aero methods) becomes the default is open in [WIND-ESTIMATOR.md](WIND-ESTIMATOR.md).

## Files

| File | Purpose |
|------|---------|
| `gps.html` | GPS viewer HTML shell and UI controls |
| `gps-main.ts` | Entry point — pipeline, UI wiring, URL auto-config |
| `gps-pipeline.ts` | CSV parsing, smoothing, rate derivation |
| `gps-scene.ts` | Inertial frame Three.js scene |
| `body-frame-scene.ts` | Body frame Three.js scene |
| `gps-aero-overlay.ts` | Per-segment force evaluation and arrow rendering |
| `control-solver.ts` | Wingsuit and canopy control inversion solvers |
| `canopy-estimator.ts` | Roll method, brake state, deployment transitions |
| `head-renderer.ts` | Head model quaternion rendering |
| `head-sensor.ts` | Fused sensor CSV parsing and time alignment |
| `deploy-detector.ts` | PC toss / line stretch / inflation detection |
| `gps-deploy-renderer.ts` | Deployment sequence 3D rendering |
| `keyframe-editor.ts` | Camera keyframe system |
| `capture-handler.ts` | PNG capture orchestration and URL builder |
| `capture-session.ts` | Session state type definitions |
| `moment-inset.ts` | Moment breakdown mini-viewer |
| `axis-helper.ts` | NED axis helper rendering |
| `wse.ts` | Wind state estimation, AOA binary search |
| `gps/wind-model.ts` | Wind field model, interpolation, CloudBASE / series / JSON converters |
| `gps/sensor-csv.ts`, `gps/time-sync.ts` | Raw SENSOR.CSV parsing, `$TIME` sync with whole-second resolution |
| `eskf-pipeline.ts`, `eskf-worker.ts`, `eskf-client.ts`, `eskf-head-adapter.ts` | In-app ESKF run, worker + cache, head adapter |
| `head-motion-correction.ts` | Lever-arm correction of GNSS velocity from the ESKF (off unless `?headMotion=1`) |
| `lever-arms.ts` | Sensor / neck / riser / CG geometry, postures |
| `imu-event-detector.ts`, `exit-detector.ts` | IMU-refined line stretch / push-off; GPS exit detection |
| `deploy-replay.ts`, `deploy-pose.ts`, `deploy-chain.ts`, `deploy-slider.ts` | Deploy anchors, pilot pendulum, PC/bridle/bag chain, slider |
| `exit-pose.ts`, `fix-orientations.ts` | Exit pose, orientation post-processing |
| `vite.config.ts` (`windSourcePlugin`) | Dev-server endpoints `/api/cloudbase-wind`, `/api/estimate-wind` |
| `scripts/wind-diag.ts`, `scripts/kf-wind-export.ts`, `scripts/deploy-swing-diag.ts` | Wind diagnostics / polar-fit export, filter wind export, swing calibration |
