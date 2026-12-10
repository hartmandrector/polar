# Sensor Compensation, Wind and Deployment Swing — Plan

**Status:** Steps 1–5 done (wind plumbing, IMU event timing, lever arms, head-motion correction, modelled deployment swing). Head-motion correction is **disabled by default** after testing (opt in with `?headMotion=1`, see step 4). Step 6 (wind estimator) planned in [WIND-ESTIMATOR.md](WIND-ESTIMATOR.md).
**Related:** [GPS-VIEWER.md](GPS-VIEWER.md), [ESKF-ATTITUDE.md](ESKF-ATTITUDE.md), [DEPLOYMENT-ESTIMATION.md](DEPLOYMENT-ESTIMATION.md), [HEAD-POSITION.md](HEAD-POSITION.md), [GPS-PROCESSING-PIPELINE.md](GPS-PROCESSING-PIPELINE.md). Predecessor: `SENSOR-MOUNTING-COMPENSATION-PLAN.md` in the `sensor_fusion_viewer` repo. The version with the reviewer's inline comments is in git history (commit `2d950e9`).

## Goal

The GPS viewer treats the helmet FlySight's velocity as the pilot's velocity, and ground velocity as air velocity. That causes three visible problems:

1. **Head motion moves the canopy.** The decomposition subtracts gravity and pilot drag from GPS-derived acceleration to get the canopy line direction. Under canopy the speeds are low, so quick head movements (looking up to clear the toggles, down at the landing area) briefly change the GPS velocity by up to about 0.5 m/s. That shows up in the derived acceleration and makes the rendered canopy pitch and roll. Apart from deployment there is little real body rotation under canopy, so the head gyro can remove it.
2. **Events are timed from smoothed GPS.** Push-off and line stretch come from GPS with about 1 s of smoothing, although the head IMU records them at 101 Hz. On pormenaz the GPS line stretch landed 5.4 s early, inside the flare (fixed in step 2).
3. **There is no wind.** Wingsuit and canopy align with the airspeed, not the ground speed. In wind, the swing at deployment can cancel the ground speed or reverse it while the airspeed is still well forward, and the viewer renders the canopy flying backwards. That is the source of the deployment spins. Adding wind has fixed them in other projects.

The plan has four parts: wind, IMU event timing, head-motion correction, and a modelled deployment swing.

## Decisions

| Topic | Decision |
|---|---|
| Order | Wind plumbing first, because it touches the most code. The wind estimator comes last. |
| General-purpose input | Everything must work from GPS plus one head sensor. Belly and other sensors are calibration data. |
| Head-motion correction | Subtract the head-rotation velocity from the **raw GPS velocity before smoothing**, so the derived acceleration is corrected too. The ESKF runs unchanged; `src/eskf` stays a verbatim copy. |
| Reference point | The neck pivot. Correcting sensor → neck is exact with the head gyro. Neck → CG needs torso rate, which the head sensor does not measure. |
| Deployment swing | **Modelled as a pendulum, never replayed from a recording.** Deployments vary too much (opening speed, body twist, line twist, off-heading openings, a brief turn before settling). |
| Body twist | Zero for now. Later possibly a bounded twist (20–30° at most) tied to off-heading openings, or measured when a second sensor is supported. Head data cannot separate body twist from line twist or a turned head. |
| Manual deployment overrides | The existing timing overrides are enough. Off-heading already shows in GPS because the canopy flies where it points. |
| Wind parameterization | **By time**, not altitude. BASE wind is dominated by terrain (valley winds, lift up the slopes, mechanical turbulence), not horizontal layers. |
| Wind components | **Three, including vertical.** Lifting air is one of the strongest signals. |
| Crab angle from head heading | **Not used.** The pilot can look off to one side for a whole jump. |
| Belly mount offset | 4° nose-up default when a belly sensor is used. |

## Evidence from recordings

Times are pipeline seconds: seconds after the first fix of the head `TRACK.CSV`. Video times are from the viewer timeline (mm:ss.s → seconds).

### Deployment sequence

Line stretch comes just before the opening shock and causes it. A tightly packed or slow canopy can hesitate; otherwise it catches air at line stretch. The shock is sometimes light, but deceleration always swings the pilot feet-to-earth, which is why the sensor data is useful.

| Event | pormenaz video | pormenaz head IMU | molaire video | molaire head IMU | molaire belly IMU |
|---|---|---|---|---|---|
| GPS push-off | — | 883.20 (GPS) | — | 1196.00 (GPS) | — |
| End of leg drive (1.2→2.5 g, spike, then < 0.5 g) | — | ≈ 883.45 | — | ≈ 1195.70 | — |
| Pilot chute grab | — | — | 1242.3 | — | — |
| Pilot chute release | 915.0 | — | 1242.5 | — | — |
| Bridle stretch (pin release) | — | — | 1243.3 | — | — |
| GPS line stretch | — | 911.70 (GPS, before step 2) | — | 1245.10 (GPS, before step 2) | — |
| Line stretch | 916.1 | jolt 917.1 (0.1 s, 2.5–4.3 g) | 1244.0 | jolt 1244.1 | head-up pitch starts, 30–80°/s |
| Load, start of swing | 916.4 | — | 1244.2 | — | — |
| Fast rotation | — | 917.6–917.9 (300–390°/s) | — | 1244.7–1244.9 | 1244.7–1245.0, about 220°/s |
| Max swing (belly up) | 917.3 | — | 1245.4 | — | 1245.3, load 70° past hang |
| Sustained 2–3 g | — | 918.0–918.9 | — | 1245.0–1245.6 | peak 2.2 g at 1245.6 |

Video sync: pormenaz −880.49 (`edit-VID_20260919_114038_00_0745904-9606`), molaire −1194.47 (`bellyaoaedit0481-6000.mp4`).

- **Molaire agrees.** Video and IMU line stretch differ by 0.1 s, and max swing by 0.1 s. GPS line stretch is 1.1 s late.
- **Pormenaz video labels are about 1 s early; the IMU timing is right.** The saved capture URL (`public/pormenaz/address.txt`) needed `lsOffset=5.5` on top of the old GPS line stretch: 911.7 + 5.5 = 917.2, matching the IMU jolt at 917.1. Fused vs in-app ESKF makes no difference, because line stretch was GPS-derived. The root cause was the GPS detector picking the flare (see step 2).
- **Pormenaz** had a hard flare and climbed into near 0 g at very low airspeed before deploying, so line stretch carried little force.
- **Molaire** had a light opening shock, then some twisting and an off-heading. The load was the clearest signal.
- **The fast rotation is the body swinging.** The belly shows the torso rotating in the same interval as the head, so head and body rotate together at deployment.
- **Swing timing fits a pendulum.** Load to max swing is 1.2 s on molaire and 0.9 s on pormenaz (see step 5).
- **Net torso pitch** from prone to hanging is 84° from the belly gyro and 95–100° from the load direction. The model uses 80° (`HANG_PITCH_DEG`).
- **Body twist on molaire:** about 150° of rotation range about the long axis during opening.

### Size of the head-motion effect

- Sensor → neck is 0.17 m (measured, see step 3).
- A 3 rad/s head turn moves the sensor about 0.5 m/s. After smoothing this still leaves around 1 m/s² of false acceleration, which tilts the canopy line direction by about 6° against roughly 9.8 m/s² of canopy load.
- From the head probe (0.2 m arm): under canopy 0.7 m/s at the 95th percentile and above 0.3 m/s for 18–24% of the time; in wingsuit flight 0.2 m/s at the 95th percentile.
- Both jumps dropped to 4.4 m/s horizontal ground speed after opening.

## Belly sensor data (Molaire)

Files are in `polar-visualizer/public/molaire/belly/` (`SENSOR.CSV`, `TRACK.CSV`; git-ignored like the other sensor CSVs), copied from `OneDrive/Wingsuit Science/europe 2026/Molaire/belly`. Attach individual files from that OneDrive folder to a chat, never the folder: it holds 5.9 GB in about 20,000 files.

| Property | Belly | Head |
|---|---|---|
| Firmware | v2026.03.06.develop | v2026.05.13.develop-43 |
| IMU rate | 13.3 Hz (75 ms step) | 101 Hz (9.87 ms step) |
| Device quaternions in `$IMU` | No | Yes |
| Peak acceleration | 3.1 g, no flat-topping | 4.8 g |
| Recording span | 369–1784 s | −11–1303 s |
| `$TIME` whole-second split | 45% / 53% / 2% | 48% / 44% / 8% |

- **Belly GPS is poor.** The unit faces down and sees few satellites. Head GPS with belly IMU gives slightly better results.
- **Clocks** agree to within about 0.2 s using the plain `$TIME` median on each file. The belly file needs the same `resolveWholeSecondSync` treatment as the head file before sub-second comparisons are trusted.
- **13 Hz** resolves the swing but not the 0.1 s jolt.
- **No device quaternions**, so the in-app ESKF needs a level-plus-heading seed. The axis remap is hard-coded to identity in [eskf-pipeline.ts](../polar-visualizer/src/gps-viewer/eskf-pipeline.ts); a belly run needs a remap setting passed into `ImuCalibration.axisRemap`, outside `src/eskf`.
- **Before the exit the two gyros are unrelated** (correlation 0.00 over 13 minutes).

### Axis transform

**Negate X and Y, keep Z**: `axisRemap = { bodyX: '-X', bodyY: '-Y', bodyZ: '+Z' }`, a 180° turn about Z (equal to 180° about X then 180° about Y). Raw belly axes are X left, Y toward the feet, Z out through the back; after the remap X right, Y toward the head, Z up in flight.

- **Accelerometer (proof):** wingsuit load on raw +Z (1.0–1.4 g); standing and canopy hang on raw −Y (0.92–1.1 g).
- **Gyro (agreement):** the best-fit belly→head rotation sits 40–44° from this transform and at least 146° from the alternatives. The remainder is helmet tilt and head posture.

### AoA diagnostic

`bellySENSOR_fused_eskfaxisremapaoa_aoa_diagnostic.csv` (OneDrive, same folder), wingsuit window 1200–1239 s:

| Quantity | Mean | SD |
|---|---|---|
| Belly AoA | 16.3° | 5.5° |
| GPS-aero AoA | 12.5° | 4.3° |
| Belly − aero AoA | +3.9° | 4.7° (correlation 0.56) |
| Belly sideslip | +6.7° | 9.6° |

The +3.9° is consistent with a sternum mount sitting about 4° above the polar estimate; every part of the suit likely has its own small AoA offset. Belly sideslip starts at +23° after exit and reaches about 0° by 1214 s, most likely the filter's heading converging without a device quaternion. The export assumed zero wind.

## Work order

### 1. Wind plumbing, no estimator ✅

A wind field maps time to a 3-D wind vector (north, east, down), with three sources: zero, constant, and manual keyframes in time.

**Done:**
- [wind-model.ts](../polar-visualizer/src/gps/wind-model.ts) has `WindField` (a constant `WindVector` or keyframes), `windAt(field, t)` (linear between keyframes, held at the ends) and `parseWindField`. "From" convention: airspeed = ground velocity + wind; rising air is positive `wD` (w = −air-mass velocity, identical to CloudBASE `wvn/wve/wvd`).
- The pipeline evaluates the field per point and stores air-relative velocity as `airN/airE/airD` on each processed point, beside the inertial `velN/velE/velD`.
- Switched to air velocity: the canopy estimator's lift/drag split and pilot-drag direction, the exit pose's path pitch, and the deploy chain's trailing direction. Inertial velocity is kept for forces, positions, the bridle sim's initial velocity, the heading-lock camera and the ground-speed chart.
- Viewer: `?wind=N,E,D` or `?wind=t@N,E,D;t@N,E,D` (pipeline seconds).
- **Acceptance met:** on the molaire head track, zero wind gives identical output on all 26,052 points, with air velocity equal to ground velocity.

**Not yet:** a wind UI and keyframe editor, saving wind in capture sessions, and wind in the bridle sim's drag.

### 2. IMU event timing ✅

**IMU signatures** (raw |specific force| in g, |gyro| in °/s), consistent on all 13 stored jumps:

- **Exit:** leg drive at 1.3–6 g ends abruptly in a float below 0.6 g. Push-off is the end of the leg drive.
- **Deploy:** flare (sustained 1.5–2.8 g, low rotation) → ballistic float below 0.6 g (this is what trips the flight computer's deploy mode, so the mode transition comes 1–2.5 s before line stretch) → PC toss (gyro spike 130–170°/s, |f| < 2 g) → line-stretch jolt (> 2 g with > 150°/s) → opening load and the feet-to-earth swing.

**GPS root causes fixed** in [deploy-detector.ts](../polar-visualizer/src/gps-viewer/deploy-detector.ts) and [exit-detector.ts](../polar-visualizer/src/gps-viewer/exit-detector.ts):

- **The flare was captured.** The peak search ran ±10 s around the mode transition, so a hard flare could win (pormenaz, 04-28-25, 05-04-2025-1). The search now starts at the pre-deployment float (|a − g| < 5 m/s² within 3 s of the transition), falling back to −10 s.
- **Sample rate from the first two points.** Both detectors took the rate from `points[1].t − points[0].t`. 04-28-25 starts at 4 Hz, which shrank the deploy window to ±2 s and missed the opening. The deploy detector now uses the median dt near the transition; the exit detector is time-based.
- **Push-off lead changed from 1.3 s to 1.0 s** before velD > 11 m/s. GPS push-off ran about 0.3 s ahead of the IMU on every jump; it now agrees within 0.15 s.

**IMU refinement** in [imu-event-detector.ts](../polar-visualizer/src/gps-viewer/imu-event-detector.ts):

- Push-off: within ±1.5 s of the GPS value, the last drive sample (≥ 1.3 g) within 0.3 s before a held float (< 0.9 g for 0.4 s).
- Line stretch: the last float (0.3 s-smoothed < 0.7 g) in the 6 s before the GPS opening-load peak, load peak (0.5 s-smoothed ≥ 1.5 g) within 6 s of that float, then the first |f| > 1.8 g within 2 s before the peak.
- Runs once the in-app ESKF finishes, so it applies to new-firmware tracks (101 Hz and approximately 200 Hz with quaternions). Results replace the GPS estimates with `lineStretchSource` / `pushOffSource = 'imu'`. The GPS detectors remain the fallback.
- **Rule: the IMU refines, the speeds decide.** A deployment is identified from the GPS speed change (opening deceleration), never from an IMU pattern. Flares, low-g floats and clean jolts only appear on good jumps; a PC thrown straight off exit, a jump with no flare, or a turn can look different. The IMU may only move the GPS line stretch by up to `MAX_LINE_STRETCH_SHIFT_S` (1.5 s; observed shifts are 0.5–0.75 s). Beyond that the GPS time is kept and a warning is logged. A wrong refinement is worse than none.
- **Dome flare regression fixed:** the mode transition can occur during the flare, not just during the deployment float. Taking the first low-g dip near that transition selected the flare and ended the IMU load search before the actual opening. The GPS opening peak now anchors the float search. On the recording served under `2026-11-22` (the November 21 Dome reference, 203 Hz), IMU line stretch moves from 1140.00 s to 1145.79 s, while the actual opening-load peak is 1147.28 s. This is unrelated to head-motion compensation: raw and corrected GPS give the same IMU result. Squaw Peak, pormenaz and Molaire retain their previous IMU line-stretch times.

| Jump | Line stretch, GPS before → after | IMU | Push-off, GPS | IMU |
|---|---|---|---|---|
| pormenaz | 911.70 → 917.85 | 917.10 | 883.50 | 883.47 |
| molaire head | 1245.10 → 1244.60 | 1244.13 | 1195.65 | 1195.77 |
| 2026-11-03 | 615.90 | 615.66 | 563.70 | 563.83 |
| 04-28-25 | 1562.90 → 1568.20 | 1567.60 | 1444.55 | 1444.58 |
| 05-04-2025-1 | 688.50 → 694.52 | 694.00 | 584.12 | 584.02 |

IMU line stretch matches the video/IMU labels on pormenaz (917.1) and molaire (1244.1). GPS line stretch stays 0.1–0.6 s late because it anchors on the load peak.

**Not yet:** an IMU path for old-firmware tracks (13 Hz, no quaternions; needs a light parse with median sync and whole-second resolution), PC-toss detection from the gyro spike, and load-onset as a separate anchor.

### 3. Lever-arm profile ✅

Implemented in [lever-arms.ts](../polar-visualizer/src/gps-viewer/lever-arms.ts): segments with measured/estimated flags, `standing`/`canopy` postures, mount tilt (33.7° from the standing gravity reading), `neckToSensorArm()` in sensor axes for step 4 and `riserToCgDistance()` for step 5. The head-motion correction now consumes the sensor-axis arm.

**Ground cross-check.** Rigid-body fit of `Rᵀa = ([α]× + [ω]×²) r + b` on pre-exit ground head turns (GPS speed < 0.4 m/s, |ω| > 0.8 rad/s, Huber IRLS). Neck → sensor in sensor axes [right, up, back]:

| Source | r (m) | \|r\| |
|---|---|---|
| Ruler + 33.7° tilt | [0.000, 0.085, 0.152] | 0.174 |
| pormenaz (8829 samples) | [−0.004, 0.085, 0.180] | 0.199 |
| 2026-11-03 (4487) | [−0.005, 0.064, 0.179] | 0.191 |
| molaire head (2714) | [−0.013, 0.035, 0.162] | 0.166 |

The ruler arm is confirmed to within ~3 cm; the fits put the pivot slightly lower/further back (fit picks up some torso motion). The ruler value is kept as the default.

Measured with a ruler, in head/body axes (forward, right, down):

| Segment | Forward | Right | Down | Notes |
|---|---|---|---|---|
| Sensor (back of head) → neck pivot | 0.08 m | 0 | 0.155 m | |
| Neck pivot → riser attachment | 0.08 m | 0 | 0.21 m | 0.16–0.20 m when loaded |
| Riser attachment → CG | −0.08 m* | 0 | 0.37 m | *standing posture only |

- **Measurement posture:** head upright, body estimated for canopy flight. Under load the body settles lower in the harness and the risers sit about 5 cm higher.
- **Riser → CG forward is posture-dependent.** −0.08 m is standing: risers on the front of the chest give a feet-forward tilt for landing. Seated under canopy the knees bend and the CG hangs directly under the attachment point, so forward ≈ 0 with no swing.
- **Helmet mount rotation:** keep the current estimate from ground and flight data; it already looks right. More measurements are optional.
- Defined once, used by the head-motion correction, rendering and the pendulum. Editable, and records whether each value is measured or estimated.
- The ESKF needs `r` in **sensor** axes, so the helmet mount rotation (sensor axes → head axes) is applied from the existing estimate.
- Each recording has 15–20 minutes of ground head-turning that can fit sensor → neck as a cross-check.

### 4. Head-motion correction — implemented, disabled by default

**Disabled (2026-12-09)** after extensive testing on the stored jumps: the rigid head-on-a-fixed-neck model is not sophisticated enough yet, and the correction introduced more artifacts than it removed. The code is kept; `?headMotion=1` re-enables it for experiments. Revisit once there is a better head/neck/torso model (e.g. separate head and torso rotation, validated arm lengths).

With `r` the arm from the sensor to the neck pivot in sensor axes, `ω` the head gyro rate and `R` the ESKF attitude:

```text
v_neck = v_sensor − R (ω × r)
```

1. Run the ESKF unchanged on the raw data. It is already consistent at the helmet.
2. Evaluate `R (ω × r)` from the ESKF output at each GPS timestamp.
3. Subtract it from the raw GPS velocity.
4. Run the existing pipeline unchanged: SG smoothing (windows 21, 11, 7) and the 21-point least-squares slope in [gps-pipeline.ts](../polar-visualizer/src/gps/gps-pipeline.ts).

Implemented in [head-motion-correction.ts](../polar-visualizer/src/gps-viewer/head-motion-correction.ts), called when the in-app ESKF completes. It interpolates attitude and bias-corrected gyro rate at each GPS timestamp, rotates the lever-arm velocity into NED, and corrects raw GNSS velocity before the existing pipeline runs. It skips out-of-coverage, uninitialized, unhealthy, and non-device-seeded ESKF samples; the ESKF itself is unchanged. The viewer rebuilds charts, scenes, replay, and capture data from the corrected track.

Both filters are linear, so correcting before smoothing also corrects the derived acceleration consistently. Subtracting an unfiltered correction from smoothed values would be wrong.

- Nothing feeds back into the ESKF, so there is no loop.
- Using the full head rate is exact for a rigid head on a fixed neck. It also holds during deployment, because head and body rotate together.
- Clock sync matters: a 0.1 s error against a 0.3 s head movement leaves a visible remainder.
- A zero-arm path returns the exact input velocities; focused tests cover that, NWU→NED signs, attitude interpolation, and uncovered/pre-initialization samples.
- Live viewer check: correction ran on 21,464/21,465 pormenaz fixes and 26,051/26,052 Molaire-head fixes, with no runtime errors. Canopy changes were small in the sampled intervals (pitch standard deviation improved by about 0.14° on pormenaz and 0.20° on Molaire; bank was essentially unchanged). This confirms the correction is active, but does **not** show a clear visual steadiness improvement yet; revisit the arm/tuning if stronger observable improvement is required.

### 5. Modelled deployment swing — implemented

The pilot's swing during and after opening comes from a pendulum model on every jump, driven by GPS alone.

**How the speeds drive the swing** (pilot's description):

- A large, fast drop in **horizontal** speed causes the swing. The canopy stops and the pilot keeps going, then swings forward. With strong deceleration the pilot is almost completely belly up at the peak.
- A drop in **vertical** speed causes little swing. It loads the lines along the hang direction and keeps the pilot near vertical.
- Less deceleration gives less swing, so the size of the swing can be estimated from how quickly each speed component changes.

In pendulum terms, the pilot hangs along the specific force `f = a − g`. The GPS is on the pilot's head, so `f` is the pilot's own acceleration: during the opening it points almost along the risers, because line tension dwarfs the pilot's drag. Horizontal deceleration tilts `f` and starts the swing. Vertical deceleration only changes `|f|`, which stiffens the pendulum without tilting it. `f` is inertial, so no wind input is needed.

**Model** ([deploy-pose.ts](../polar-visualizer/src/gps-viewer/deploy-pose.ts)), from line stretch, in the canopy's symmetry plane:

```text
Θ'' = −ω² sin(ρ − ρline) − 2ζω ρ'        ρ = Θ − Φ  (pilot pitch relative to the canopy)
ρline = pitch of f in canopy body axes  (canopyFrameLine; π/2 − θcanopy for 1 g, level canopy)
Φ     = canopy in-plane attitude, integrated from its body pitch rate
ω²    = clamp(|f|, 3, 40 m/s²) / L
```

- `L` = `PENDULUM_LENGTH_M` 0.5 m, `ζ` = `ZETA_DEPLOY` 0.2 until full flight, easing to `ZETA_FLIGHT` 0.3 over 3 s.
- Θ is inertial, so the pilot lags canopy pitching. Damping acts on the rate relative to the canopy, so a steady turn rotates the whole system without loading the swing.
- **Guards** (the user's rule: never create artifacts): canopy pitch rates above `MAX_CANOPY_RATE` (3 rad/s, estimator jumps) carry the pilot rigidly with the canopy, and the swing from the line is hard-limited to `MAX_SWING_DEG` (100°), so the pilot can never loop.
- **Visible change:** in steady canopy flight the pilot now hangs along `f` (about vertical), instead of a fixed 80° relative to the canopy attitude, which left the pilot about 20° behind vertical. `HANG_PITCH_DEG` 80 remains only as the nominal pose when there is no deploy timeline.

**Bug found and fixed (2026-11-23, 22:19.5 ≈ t 1339.5 s):** the first f-driven version measured `f` in the canopy heading's vertical plane and worked in Euler pitch. In a steep, fast turn at the end of a 360 (bank −80°, Euler pitch −76°, heading rate ~100°/s), the heading-plane tilt flipped from +27° to −46° in 0.5 s and the pilot's pitch relative to the canopy went 100° → 195° → 92°, i.e. over the top of the canopy. Head-motion correction was not involved (identical with raw GPS). The canopy-frame form above keeps it at 98–126° through that turn. Across every test jump, from LS + 5 s to landing, the pilot's relative pitch now stays within 59–126° with relative rates ≤ 84°/s. A first canopy-frame version without the guards looped on 04-28-25 at ζ 0.3 (canopy attitude jump at line stretch); the guards removed that.

**Remaining artifact, same turn (canopy, not pilot):** at about 270° into that 360 the rendered canopy reverses for about 90°, then snaps back. It comes from the canopy decomposition in the default `blended` roll method, which leans on turn rate; the turn into strong wind makes the ground-referenced acceleration circle far off-centre (like a hard-iron magnetometer error). `roll=aero` (bank from the aerodynamic normal force), followed by re-running the ESKF, removes it, also on the windy Dome canopy replay. Other 360s under canopy don't show it. Deferred to the wind estimator ([WIND-ESTIMATOR.md](WIND-ESTIMATOR.md)), with the default roll method to be revisited there.

**Diagnostics and calibration:** `npx tsx scripts/deploy-swing-diag.ts [jumpId…]` (from `polar-visualizer/`) runs the real `buildDeployPoseSeries`, grid-searches `L` × `ζ_deploy` and writes `scripts/results/deploy-swing.html`.

- Angles are the lean from vertical in the canopy heading plane (+ = swung forward, 0 = hanging upright); times are seconds after line stretch. The model's lean is reported as ρ + θcanopy − 90°.
- Head = ESKF head up-axis (33.7° mount tilt). Molaire belly = gyro pitch integral, peak minus settled.
- Cost per jump = `(Δt_peak / 0.2 s)² + (Δt_backswing / 0.3 s)² + (Δbackswing / 15°)²` against the head's first swing. The head peak angle is not scored, because the head looks up at the canopy and over-rotates the body by roughly 40–50°.
- The Dome jump is reported but not scored: its 360° opening spin makes the heading-plane comparison meaningless.

| Jump | IMU Hz | ΔvH | ΔvD | f tilt peak | Model (L 0.5, ζ 0.2) peak / backswing | Head peak / backswing | Belly excursion |
|---|---|---|---|---|---|---|---|
| Dome 2026-11-21 (not scored) | 203 | 9.9 | 1.5 | 50° @ 0.65 | 58° @ 0.85, −24° @ 1.45 | 24° @ 1.10, −120° @ 1.35 | – |
| 2026-11-22 | 203 | 12.1 | −5.8 | 75° @ 0.35 | 42° @ 1.10, −30° @ 3.05 | 111° @ 1.10, −30° @ 2.85 | – |
| 2026-11-03 | 101 | 10.9 | 0.8 | 58° @ 0.25 | 53° @ 1.10, −34° @ 3.60 | 87° @ 1.00, −52° @ 3.10 | – |
| molaire | 101 | 14.8 | 1.2 | 73° @ 0.40 | 37° @ 1.15, −28° @ 3.00 | 119° @ 1.25, −52° @ 3.70 | 59° |
| pormenaz | 101 | 12.8 | −5.5 | 82° @ 0.40 | 108° @ 0.80, −20° @ 2.65 | 122° @ 1.20, −54° @ 3.20 | – |
| 04-28-25 | 13 | 12.4 | 3.1 | 78° @ 0.40 | 36° @ 1.15, −28° @ 3.80 | 106° @ 1.10, −38° @ 3.05 | – |
| 05-04-2025-1 | 13 | 13.2 | 2.5 | 65° @ 0.20 | 55° @ 1.10, −26° @ 2.70 | 109° @ 1.00, −38° @ 3.70 | – |

The original canopy-attitude + 80° model barely swung (−15° to 16°) and settled about 20° behind vertical. Δv is over LS − 1 → LS + 3 s, with the swing plane on the canopy heading.

Calibration cost (sum over the six scored jumps):

| L \ ζ_deploy | 0.05 | 0.1 | 0.2 | 0.3 | 0.4 | 0.6 |
|---|---|---|---|---|---|---|
| 0.25 m | 56 | 85 | 82 | 48 | 50 | 48 |
| 0.40 m | 41 | 49 | 59 | 43 | 44 | 51 |
| 0.50 m | 47 | 41 | **44** | 43 | 44 | 53 |
| 0.75 m | 72 | 41 | 46 | 50 | 68 | 75 |
| 1.00 m | 62 | 58 | 64 | 75 | 80 | 82 |
| 2.00 m | 110 | 98 | 93 | 93 | 111 | 124 |

Findings:

- **The pilot lags the force by about 0.8 s.** `f` tilt peaks 0.2–0.4 s after line stretch; the head peaks at 1.0–1.25 s. The calibrated pendulum reproduces this (0.8–1.15 s).
- **The f tilt ranks the swings; ΔvH alone does not.** The Dome jump's strong vertical deceleration (10.8 m/s²) kept `f` nearer vertical, matching the pilot's description.
- **Size is plausible.** The model peaks at 36–58° on most jumps (molaire 37° against a 59° belly excursion), so it errs small. Pormenaz reaches 108° because the pilot follows that canopy's fast pitching at opening (head 122°).
- **The cost surface is flat** around L 0.4–0.75 m, ζ 0.1–0.4 (41–59). ζ 0.2 sits in the middle of it.
- **The effective length is shorter than the mass-model estimate.** `(I/m + d²)/d` gives 0.8–1.1 m, but 0.5 m fits the timing best. `L` is an effective constant that also absorbs the ~1 s GPS smoothing of the opening impulse and the canopy-pilot coupling, so it stays hand-set rather than computed from the mass model.
- **Settled lean** is −3° to 5° on every jump, close to the head average.
- **Post-swing ringing** (lean std over LS + 5…12 s) is 7–11° with `ZETA_FLIGHT` 0.3, well below the head's 10–42°, which includes looking around. Damping changes it only modestly, because the ringing is forced by wiggles in the GPS `f`.
**Test jumps:**

- `2026-11-22`, the November 21 Dome jump: strong wind and a 360° turn on opening. **Known limitation:** the heading during and after the 360° (air-relative canopy heading, wind drift) is left for the wind estimator (step 6); revisit this jump once it exists.
- molaire: belly pitch reference.
- pormenaz: hard flare and a low-force opening.
- `2026-11-23`, 2026-11-03, 04-28-25, 05-04-2025-1.

**Not done, only if needed later:**

- Reshaping the GPS deceleration in time with the IMU load (keeping the GPS Δv). The timing already matches without it.
- Bounded body twist tied to off-heading, a short turn before settling, riser geometry, and a two-body canopy-plus-pilot pendulum. The forward deployment sim in `src/sim/deploy-*.ts` is available for this.
- Re-check on future two-sensor jumps.

### 6. Wind estimator

> **Detailed plan: [WIND-ESTIMATOR.md](WIND-ESTIMATOR.md)** (two-stage continuous → keyframe fit, mode-aware polar residual, sidebar/timeline UI, phases W0–W7). The notes below are the original sketch.

Estimate wind the way a drone does: the difference between the air velocity the polar implies from the measured aerodynamic force and the GPS ground velocity.

- Parameterise wind as a smooth function of time, in three components including vertical.
- Vertical wind shows as sink rate that differs from what the polar predicts. A constant offset looks like polar scale error, but lift that changes over time is distinctive.
- Horizontal wind is observed through heading changes (turns), especially under canopy where airspeed is close to trim.
- For 10–20 smooth parameters, batch least squares with manual keyframe pins. A genetic optimizer only if the cost turns out non-smooth.
- Prior art: the gradient-descent estimator in `wingsuit-kalman-filter/src/kalman.ts`, the manual keyframe system in `CloudBASE/app/assets/javascripts/charts/speedpage-wind.ts`, and the genetic optimizer in CloudBASE.

## Subtleties

- **The ESKF itself will not improve.** IMU and antenna are in the same device. The gain is downstream, where the pipeline stops treating helmet motion as pilot motion.
- **Do not subtract a sensor-to-CG lever arm using helmet gyro rates.** Head and torso are not one rigid body, except during the deployment swing.
- **Crosswind in straight flight is weakly observable.** Each sample gives one scalar constraint (lift and drag coefficients must lie on the polar), so horizontal wind relies on turns and on smoothness in time.
- **A gyro heading hold is not a substitute for wind at deployment.** It would confuse head rotation with body rotation.

## Open questions

None open. The four earlier questions (pormenaz timing, riser → CG asterisk, measurement posture, helmet mount) are answered in steps 2 and 3.

- **Saved captures:** URLs made with `lsOffset` to correct the old GPS line stretch (pormenaz used 5.5) are now about that much too late. Set `lsOffset` to 0; `pcLead` is unaffected.

## Future work

- More two-sensor jumps, both at high rate with device quaternions.
- Support for the new firmware that runs the ESKF on the device (different CSV and Bluetooth output).
- Treating the belly unit as a real sensor in the model rather than a calibration source.
- A sensor suit with about 15 IMUs to measure flex, yaw and crab directly.
