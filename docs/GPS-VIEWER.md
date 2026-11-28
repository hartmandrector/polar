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
- Head sensor fusion — quaternion overlay from FlySight fused IMU data
- Deployment sequence rendering with slerped transitions
- Keyframe camera editor for video production
- Automated PNG capture with full state serialization for Playwright

## Data Pipeline

### Input

The primary input is a FlySight 2 CSV (`TRACK.CSV`) containing GNSS fixes:
- Latitude, longitude, altitude (WGS84)
- North/east/down velocity components
- Timestamps at 5–20 Hz

Optional: fused sensor CSV (`SENSOR_fused_fusion.csv`) with IMU quaternions for head orientation overlay.

### Processing Stages

```
TRACK.CSV → parse → smooth → derive rates → decompose forces → match AOA → solve controls
```

1. **Parse & smooth.** Raw GPS positions and velocities are parsed and optionally smoothed to reduce GNSS noise.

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

## Deployment Rendering

The viewer handles the wingsuit → canopy transition with phase-aware rendering:

### Phases
- **Freefall** — wingsuit model with wingsuit aero overlay
- **PC toss → line stretch** — deployment renderer with bridle/PC/lines segments, raw pipeline angles for orientation
- **Line stretch → full inflation** — canopy scaling up, unified slerp from frozen wingsuit quaternion to canopy hang quaternion
- **Full flight** — canopy model with canopy aero overlay

### Anchors and Timing
[deploy-replay.ts](../polar-visualizer/src/gps-viewer/deploy-replay.ts) builds `DeployAnchors`: `pcToss → bridleTaut → bagOut → lineStretch → maxAoa → snivelEnd → fullFlight`, each tagged `detected` / `estimated` / `manual`.
- **Line stretch** is detected from the opening shock (GPS acceleration/airspeed only — no head IMU).
- **Pre-line-stretch anchors** are back-calculated: `lead = throw + container + chain length / (0.4·airspeed)`, clamped to 0.8–3 s (`PC_LEAD_MODEL`).
- **Overrides** (Deploy timing inputs, URL `lsOffset` / `pcLead`): shift line stretch, or set the PC-toss lead directly.
- `deployFraction` eases 0→1 from line stretch to snivel end.

### Pilot / Canopy Pose
[deploy-pose.ts](../polar-visualizer/src/gps-viewer/deploy-pose.ts) precomputes the pose series (`timeline.pose`) read by `fix-orientations.ts` and both scenes:
- **PC toss → line stretch:** wingsuit pose frozen at PC toss (aero angles are contaminated by PC/bridle drag).
- **Line stretch →:** the pilot is a pitch-only damped pendulum, `θp'' = −ω² sin(θp − θline) − 2ζω θp'`. `θline` is the estimator's line direction (canopy θ + 80° hang), `ω² = |canopy normal accel| / L` (L = 1 m riser-hinge → CG, so the swing stiffens in the opening shock), ζ = 0.4 through full flight, easing to 0.15.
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

## Automated PNG Capture

The capture system serializes the complete viewer state into URL parameters for headless Playwright rendering:

### URL Parameters
| Parameter | Example | Description |
|-----------|---------|-------------|
| `track` | `07-29-25/TRACK.CSV` | GPS track file path |
| `sensor` | `07-29-25/SENSOR_fused_fusion.csv` | Fused sensor CSV path (also set when the CSV is loaded via **Load Fused CSV**, if it is served beside the track in `public/`) |
| `headOffset` | `12.34` | Head sensor time offset in seconds (overrides auto-alignment) |
| `trim` | `10` | Trim offset value |
| `roll` | `blended` | Roll method |
| `overlays` | `0` | Display data overlays (0/1) |
| `solver` | `0` | Control solver enabled (0/1) |
| `axis` | `none` | Axis helper mode |
| `kf` | `1` | Keyframe mode enabled (0/1) |
| `keyframes` | `<base64>` | Full keyframe data as base64 JSON |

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
