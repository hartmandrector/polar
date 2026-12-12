# Wind Estimator — Plan

Status: **planning**. This is step 6 of [SENSOR-COMPENSATION-PLAN.md](SENSOR-COMPENSATION-PLAN.md). Steps 1–5 are done; step 1 added the wind plumbing this builds on.

## 1. Why

Every aerodynamic quantity the viewer derives comes from **air** velocity:

- AoA, flight-path angle and heading;
- sustained speeds;
- canopy bank and heading;
- the control solver's inputs.

Today the air velocity is ground velocity plus a hand-entered `?wind=`, which is usually zero. In wind this distorts everything downstream.

Motivating cases:

| Jump | Symptom |
|---|---|
| 2026-11-23, 22:19.5 (just before landing) | A canopy 360 into the wind. At about 270° the canopy turns the wrong way for about 90°, then snaps back. The `blended`/`coordinated` roll methods use turn rate and ground-referenced acceleration. In wind, the turn circle is pushed so far off-centre that the decomposition goes wrong, like a hard-iron magnetometer error in 3D. `roll=aero` fixes it. Other 360s without much wind are fine. |
| Dome, 2026-11-22 | Strong wind, a canopy 360 on opening, and visible canopy compensation. `roll=aero` also looks better here. |

The source of the problem is airspeed. Removing the wind should re-centre the turn circle for every roll method. The `aero` method being robust here is also a hint for the default (§7).

## 2. Decisions (from the user)

1. **Automatic by default, editable by hand.** It runs automatically after load, like the ESKF. Manual keyframe edits override or bias the result. The full CloudBASE manual tool (map, GPU wind field) is not rebuilt here.
2. **Two-stage estimate.** Stage A gives a continuous wind from the gradient-descent estimator in `wingsuit-kalman-filter`. Stage B fits a sparse set of keyframes to it with a genetic/subdivision fitter. This matches real wind: segments of steady direction, lift near the mountain, more horizontal wind away from it.
3. **Mode-aware.** Each sample is judged against the polar for its flight mode: exit, wingsuit, deployment, canopy or ground.
4. **Wind first, then the control solver.** Remove the wind, then run the control fitting on wind-corrected data. Don't let the two fight.
   - **Wind before dirty (2026-12-09).** The estimator fits wind against the clean polar. It does not fit a dirty coefficient. Any dirty flying is absorbed as a little extra wind, usually a couple of mph. The user accepts that. The dirty fit runs afterwards, on the wind-corrected data.
5. **Keyframes are edited as speed, direction and inclination,** and interpolation must never swing the long way round through 180°/360°.
6. **UI goes in a new sidebar section,** not a popup.
7. **The timeline toggles between camera and wind keyframes,** and gets zoom. Wind keyframes can be added, selected, edited and erased.
8. **Roll methods stay switchable.**

## 3. Prior art (surveyed)

### `C:\dev\wingsuit-kalman-filter\src\kalman.ts`

`updateWindEstimation` and its objective are at about lines 918–1092.

**State.** A 3-D wind vector (N, E, D) that includes vertical wind. Air velocity = ground velocity + wind.

**Cost, per sample.**
- For a candidate wind, scan the polar (`polar.aoas` up to the stall point) for the AoA/coefficient pair that best matches the measured acceleration, at the current roll (`matchAerodynamicModel`).
- Cost = `100·|a_residual|² + 1·|w|²`.
- The knobs are `residualWeight = 100` and `windSpeedWeight = 1`.
- There is no smoothness term and no sustained-speed term.

**Optimiser.**
- Gradient by central differences (ε = 1e-4).
- Learning rate starts at 0.05. It grows ×1.1 up to 0.2 on improvement and halves on failure.
- At most 50 iterations, warm-started from the previous estimate.
- The result is fed as a **measurement into a small wind Kalman filter**, which provides the smoothing.

**Limits.**
- Wingsuit only: the `aurafivepolar` polar, with no mode handling.
- Up to 50 × 7 polar scans per sample.

### CloudBASE (`C:\dev\CloudBASE\app\assets\javascripts`)

**Keyframe model.**
- `WindPoint {millis, speed, direction, inclination}` (`types.ts:242`).
- Speed and inclination interpolate linearly. Direction interpolates wrap-aware (`saferoll`). The result converts to N/E/D (`tracks/trackdata-processing.ts:229–265`).
- Saved per track via `/trackwind/{id}`.

**Wind-adjusted sustained speeds.**
- `computewindadjustedsustainedspeeds` (`trackdata-processing.ts:417–465`).
- Add wind to velocity, project acceleration onto air velocity to get drag, then lift → CL/CD → `vxs`/`vys`.
- The polar wind layer plots these (`polarchartwindlayer.ts`).
- The time-chart layer plots keyframe speed.
- The editor (`speedpage-wind-editor.ts`) has add, edit-nearest and remove modes, plus a wind-cursor preview (`polarwindcursorfocus.ts`).

**Genetic optimiser.**
- `charts/layers/optimize.ts` is only a string-matching demo.
- The real GA is `optimizeflare.ts`:
  - population 100, ≤ 250 generations per subdivision level;
  - mutation and crossover probability 1, truncation 0.1;
  - genome refined from `kMin` to `kMax` subdivisions.
- It optimises flare control inputs, not wind. **The CloudBASE GA has never fitted wind keyframes**, so the stage-B fitter is new work that reuses the subdivision idea.

### This repo

| Piece | Where |
|---|---|
| `WindField` (constant or `{t,wN,wE,wD}` keyframes, per-component linear, held at the ends); `windAt`; `parseWindField` | `src/gps/wind-model.ts` |
| Applied after smoothing: `air = ground + wind` | `src/gps/gps-pipeline.ts:133–165` |
| `air*` consumers | `canopy-estimator.ts`, `deploy-chain.ts`, `exit-pose.ts`, and `extractAero` in `src/gps/wse.ts` |
| Flight modes: `GROUND`, `PLANE`, `FREEFALL`, `WINGSUIT`, `DEPLOY`, `CANOPY`, `LANDING` (exit is a separate event) | `src/gps/flight-computer.ts` |
| Control solvers: they fit **moments from angular acceleration**, not sustained speeds. They take airspeed and AoA from the aero extraction, so they get wind through them. | `solveControlInputs`, `solveCanopyControls` in `control-solver.ts` |
| Fast polar evaluation | `getAllCoefficients(α, β, δ, polar, dirty)`, `coeffToSS`, `coeffToForces` in `src/polar/coefficients.ts` |
| Speed polar chart | `gps-charts.ts:201–379` |
| Camera keyframes and `#kf-timeline` markers (no zoom) | `keyframe-editor.ts`, `gps-main.ts:1681–1775` |
| Capture session serialisation | `capture-session.ts` |
| Roll methods: `aero`, `coordinated`, `full`, `blended` (default) | `canopy-estimator.ts:20–44` |
| Roll method switching: `#roll-method-select` → `recalcCanopy()` | `gps-main.ts:142–182` |

## 4. Data model

```ts
interface WindKeyframe {
  t: number;              // pipeline seconds
  speed: number;          // m/s, ≥ 0
  dir_deg: number;        // FROM direction, 0 = from north (meteorological)
  incl_deg: number;       // CloudBASE convention: + = from above (sink), − = from below (lift)
                          // wD = −speed·sin(incl) → + wD = rising air (matches WindPoint import losslessly)
  locked?: boolean;       // manual: the auto-fit must pass through / keep it
  source: 'auto' | 'manual';
}
```

Interpolation:

- **Evaluate in N/E/D.** The existing `windAt` stays the single evaluator.
  - The horizontal vector interpolates linearly, so a direction change takes the shortest path and never wraps backwards.
  - Speed dips only when direction swings a lot, which is physically reasonable.
- The polar fields are for **editing and display only**. Converting a keyframe to N/E/D and back is lossless.
- Optional, only if dips look wrong: interpolate speed linearly and direction with `wrapPi`/`saferoll` on the shortest arc.

The **continuous stage-A estimate** is stored as a per-sample `Float64Array ×3` with a confidence value. It can be shown as a faint trace next to the keyframed field.

`WindField` grows a `kind: 'constant' | 'keyframes' | 'continuous'` so the pipeline can run on either. `?wind=` keeps working.

**As built (W1, `src/gps/wind-model.ts`):**

- `WindField = WindVector | WindKeyframes | WindContinuous`. `windFieldKind()` tells them apart; a bare `{wN,wE,wD}` is constant.
- Keyframes carry N/E/D plus an optional authoritative `polar` (`WindPolar {speed, dir_deg, incl_deg}`), `locked` and `source` ('auto' | 'manual' | 'import'). Direction is undefined at zero speed or ±90° inclination, so imported CloudBASE points keep their polar values for lossless round-trips.
- `WindKeyframes` options: `interp: 'ned' | 'polar'` (polar = speed and inclination linear, direction on the shortest arc) and `outside: 'hold' | 'zero'`.
- Fields can be anchored with `epochMs`. `windAt(field, t, startEpochMs)` shifts pipeline time onto the field's clock, so a file exported for one trim of the track works on any other.
- Converters: `windToPolar`/`windFromPolar`, `windFieldFromCloudbase`/`windFieldToCloudbase` (CloudBASE `/trackwind` → polar interp, zero outside, matching CloudBASE), `parseWindSeriesCSV` (`epoch_ms,wN,wE,wD`, e.g. `scripts/kf-wind-export.ts` output → continuous).

**Viewer wind source** (sidebar, under Roll Method). Selecting a source fetches or computes the wind; it does not just read files that happen to exist:

| Option | What selecting it does |
|---|---|
| `None` | Zero wind |
| `URL (?wind=)` | The `?wind=` param (disabled without one) |
| `CloudBASE (pull)` | Pulls `/trackwind/<id>` live from CloudBASE via the dev server (`GET /api/cloudbase-wind`, forwarding the browser's cookies, so being signed in to CloudBASE in the same browser is enough; `CLOUDBASE_URL` overrides `http://localhost:9000`). Writes `cloudbase-wind.json` beside the track and falls back to it when the pull fails. The track id comes from the input under the dropdown, the `cbTrack=` param, or the cached file's `trackwind_id`. Every selection re-pulls (the wind may have been edited in CloudBASE) |
| `Kalman filter (estimate)` | `kf-wind.csv` beside the track; if missing, `POST /api/estimate-wind` runs `scripts/kf-wind-export.ts` (wingsuit-kalman-filter at `KF_SRC`) |
| `Polar fit, constant per phase (estimate)` | `polarfit-wind.json`; if missing, runs `scripts/wind-diag.ts --export` (the W0 constant-per-phase fit as keyframes) |
| `Polar estimator, continuous (auto)` | Stage A (§6.2) in a browser worker; no files and no dev-server API, so it also works for drag-and-drop tracks |

↻ re-pulls / re-estimates, ignoring the caches. The estimates take ~10 s alone, longer while the browser runs the ESKF. Results are memoised per source and track for the session. A failed source falls back to zero wind and the status line says why; the status line otherwise shows the source and the mean wind over the span it covers.

The pull and estimate sources need a track served from `public/` (not drag-and-drop). Changing the source re-runs the whole track (ESKF results are cached) and keeps the playhead. The selection is stored in capture sessions (`windSource`, `windParam`, `cbTrackId`) and as the `windSource=` / `cbTrack=` URL params.

The default is unchanged (`url` when `?wind=` is given, otherwise `none`) and stays undecided until we have experimented. Our own estimator (W3/W4) becomes further options.

## 5. Pipeline order

```
GNSS (+ step-4 head correction) → smoothing → flight modes / events
   → [A] continuous wind estimate (mode-aware polar)
   → [B] keyframe fit (+ manual keyframes)
   → air velocity = ground + wind(t)   ← existing step-1 plumbing
   → aero extraction, canopy decomposition (roll method), exit/deploy poses
   → control solvers (wingsuit + canopy)
```

The estimator **only uses translational data**: acceleration, velocity and the polar. The control solvers fit **moments**. That keeps the two mostly separate.

The remaining coupling is dirty flying. Lost efficiency (higher CD) can be read as sink or headwind.

**Decided (2026-12-09): fit the wind first, against the clean polar, then fit dirty.** The wind is allowed to absorb any dirty flying, typically a couple of mph. That is an acceptable solution. The estimator has no dirty knob. The existing dirty/control fit then runs on the wind-corrected data.

These still limit how far the wind can wander:

- `windSpeedWeight`, the magnitude prior;
- a smoothness prior in time;
- knobs that can be keyframed (§6.3).

The user notes the effect is usually small, and lifting air keeps the solutions distinct.

The first iteration does a **single pass** with no loop back from the control solver.

## 6. Estimator

### 6.1 Mode-aware residual

Each sample gets a mode from `FlightComputer`, plus the deployment window from the step-2 events. Wingsuit/freefall is held until line stretch (`holdModeUntilLineStretch`; see GPS-VIEWER.md, "Anchors and Timing"), so an early ground-speed switch at a windy opening doesn't tag the flare as canopy.

| Mode | Model | Notes |
|---|---|---|
| Wingsuit | Wingsuit polar: `getAllCoefficients` for α over [α₀, stall], clean (dirty = 0) | The main source of horizontal-wind observability, from turns. |
| Canopy | Canopy polar with brakes and risers swept | The best source of steady horizontal wind (long turns, low speed). |
| Freefall / exit | Wingsuit or slick polar, low weight | Short; mostly a vertical-wind constraint. |
| Deployment (PC → LS + settle) | **Excluded** (weight 0) | Chain dynamics aren't a polar. Bridge with the prior. |
| Ground / plane / landing | Excluded; on the ground wind is 0 | Pins the ends. |

Residual for a candidate wind **w**:

1. air velocity v = v_g + w;
2. measured specific force f = a − g;
3. drag and lift components relative to v;
4. CL and CD per sample;
5. distance to the nearest point on the polar curve.

Using CL/CD distance, the "sustained speed" form, instead of a full 3-D acceleration residual keeps roll out of the residual. Roll is not trustworthy in wind, which is the problem being fixed. The kalman.ts 3-D form, which uses roll, stays available as an option.

Lookup: precompute each mode's polar as a dense (CL, CD) table, about 200 points, with brake/riser variants (clean, no dirty variants). The nearest-point distance is then cheap.

**As built (W2, `src/gps/wind-residual.ts`):**

- `windPolarTables()` builds and caches the clean distance tables in sustained-speed space at ρ_ref = 1.0 (about 1.4 s):
  - wingsuit: `a5segments`, pitch throttle −1…+1, α 1–40°, 0.2 m/s cells;
  - canopy: `ibexul`, symmetric brakes 0–1 and front risers 0.5/1 (W3 added one-sided brakes and risers), α 0–25°, 0.05 m/s cells.
- `windSamples(points, { lineStretchTime })` tags samples by mode, using ground velocity (`vel*`), never `air*`:
  - wingsuit: weight 1, more than 3 s before line stretch, ground speed above 20 m/s;
  - freefall/exit: weight 0.2, scored on the wingsuit table, ground speed above 10 m/s;
  - canopy: weight 1, more than 6 s after line stretch;
  - ground, plane, landing and the deployment window are dropped.
- `sampleResidual` and `windCost` give the capped (6 m/s) weighted mean of squared distances. The wind is either constant or a per-sample function, ready for stage A.
- `fitConstantWind(tables, samples, { wD? })` searches a 1 m/s grid, then refines at 0.25 m/s. Setting `wD` pins the vertical wind, so `{ wD: 0 }` gives a horizontal-only solution.
- `scripts/wind-diag.ts` now uses this module. Its output is unchanged.
- `src/tests/wind-residual.test.ts` checks recovery to within 0.5 m/s, using synthetic canopy and wingsuit samples flown exactly on the polar with random bank and flight path. It also tests the horizontal-only pin and the sample tagging.

### 6.2 Stage A — continuous

- Port the per-sample gradient descent from kalman.ts:
  - warm start from the previous sample;
  - finite-difference gradient;
  - adaptive step;
  - knobs `residualWeight`, `windSpeedWeight`.
- Add a **windowed** variant, about 2–4 s: solve one wind per window across many samples. Within a window, turns make horizontal wind observable, which per-sample estimation doesn't give.
- Smooth with the small wind Kalman filter (as in kalman.ts) or a forward-backward RTS pass. Offline, so it can smooth both ways.
- Output: wind(t) and confidence(t). Confidence is low in straight flight, high in turns and spirals.
- Budget: < 1 s for a 5-minute track at 5–10 Hz GNSS, in a Web Worker like the ESKF.

**As built (W3, `src/gps/wind-estimator.ts`, wind source `Polar estimator, continuous (auto)`):**

- Sections and anchor:
  - Samples are split into sections: flight (exit + wingsuit) and canopy, also broken at gaps > 2 s.
  - Each section gets a constant-fit anchor (`fitConstantWind` on ≤ 300 decimated samples).
- **Canopy sections** (`fitSectionWindows`):
  - 3-D windows (`window` 4 s, every `step` 0.5 s) are each minimised by Nelder–Mead from the anchor, on `windCost` + `windSpeedWeight`·|w|².
  - Turns make the horizontal wind observable within a few seconds.
- **Flight sections** (`fitSectionSplit`), using split time scales:
  - The horizontal wind changes slowly, but wall/ridge lift changes within seconds.
  - In straight flight, lift and along-track wind are nearly degenerate. A single short 3-D window can't separate them, so it under-fits strong lift. On 26-05-24, lift was split into fake horizontal wind and the trail sat off the polar mid-flight.
  - The fit alternates `iterations` (3) passes:
    - **Vertical:** wD is fitted per `verticalSlice` (1 s), with the horizontal wind held fixed. It uses a 1-D scan plus golden-section search, then RTS smoothing (`verticalProcessNoise` 2 (m/s)²/s).
    - **Horizontal:** wN/wE are fitted on `horizontalWindow` (10 s) windows every `horizontalStep` (5 s), with each sample's wD held fixed. It uses 2-D Nelder–Mead, then RTS smoothing (`horizontalProcessNoise` 0.1 (m/s)²/s).
  - A section shorter than the window gets one horizontal window.
- Confidence:
  - A finite-difference Hessian of the window cost gives each window a variance. A straight window is poorly determined across track and gets a large variance.
  - The effective sample count is capped at 2 Hz × window, because GNSS samples are strongly correlated.
  - `conf = 1 − σ_h,max / 3 m/s`.
- Smoothing: a per-axis random-walk Kalman filter + RTS pass merges the windows (canopy `processNoise` 0.1 (m/s)²/s), so weak windows lean on their neighbours. Output is a `WindContinuous` with `conf` and `epochMs`.
- Split-model results (flight rms in m/s, old 3-D windows → split): 26-05-24 0.90 → 0.17 (lift about 6 m/s at 19–21 s), 08-17-2022 0.90 → 0.24, 05-04-2025-1 0.43 → 0.31, 06-07-2023 0.61 → 0.37, 2026-11-22 0.56 → 0.39. Most other jumps are equal or slightly better. 2026-11-23 (a 16 s flight) went 0.26 → 0.43: the short windows absorbed exit transients there. Canopy results are unchanged.
- Robustness: each fallback adds a warning, shown on the status line.
  - A section with implausible wind for > 2 s (> 25 m/s horizontal or > 12 m/s vertical) falls back to its constant fit, or to zero. The constant fit searches vertical wind −4…+12 m/s.
  - A section that doesn't beat zero wind by 20% goes to zero.
  - A section whose constant fit beats the continuous estimate by 10% uses the constant fit.
- Residual metric (`residual` option, default `'acceleration'`; A/B in the viewer with `?windResidual=sustained`):
  - `wse.ts` solves kl, kd and the aerodynamic roll exactly from air velocity and measured acceleration (round trip ~5e-9). Putting kl/kd on the polar with that roll leaves an acceleration error entirely in the lift/drag plane, of size g·v²·|Δk|. So an acceleration check is the polar distance with a different weight. Roll comes out of every solve, so the ESKF (head-mounted) attitude is never needed.
  - `'acceleration'` scales the polar distance d by (v/|vs|)²·v_ref/|vs| (v_ref 40 m/s wingsuit, 11 m/s canopy; capped at 4). Steady flight keeps weight ≈ 1, slow exit samples count less, and high-g pull-outs and flares count more.
  - Over 21 tracks (rms acceleration-equivalent m/s), flight went 0.297 → 0.281, canopy 0.356 → 0.313, and exit was unchanged (0.391 → 0.392). The exit problem is model validity (standing, push-off), not weighting.
  - Against the CloudBASE manual winds (2026-11-22/23), flight horizontal error improved slightly (3.74 → 3.46, 0.88 → 0.86 m/s), but canopy got slightly worse (4.97 → 6.15, 3.63 → 3.93). The manual canopy winds themselves sit 2–2.5 m/s off the polar, so this is not conclusive.
- The canopy table now also has one-sided brake and front-riser inputs (turning). This brought the Dome canopy rms from 0.30 to 0.18 m/s and its direction toward CloudBASE.
- Runs in `src/gps-viewer/wind-estimator-worker.ts`:
  - the zero-wind pipeline → `detectDeployment` → `windSamples` → `estimateWind`;
  - about 3 s per track including the polar tables;
  - memoised per track text;
  - works for drag-and-drop tracks too.
- Unit tests in `wind-residual.test.ts`: a ramping canopy wind is followed within 1.2 m/s; calm air stays < 0.7 m/s; horizontal-only pins wD.

First results (rms residual in m/s: estimate / constant per section / zero / CloudBASE):

| Jump | Flight | Canopy | Notes |
|---|---|---|---|
| Dome 2026-11-22 | 0.48 / 1.34 / 3.49 / 0.94 | 0.18 / 0.24 / 3.53 / 2.49 | Canopy mean 5.0 m/s from 181°, wD +1.9 (CloudBASE ~6.3 from 221–240°). In flight, the estimator puts the exit lift partly into horizontal wind |
| 2026-11-23 | 0.26 / 0.61 / 1.16 / 1.01 | 0.25 / 1.82 / 2.15 / 1.93 | Canopy 2–5 m/s, but the direction rotates 25°→127° through the 22:19.5 turn and wD swings ±3 |
| Others (11-03, molaire, pormenaz, 04-28-25) | mean 0.5–1.2 m/s | mean 1.6–2.6 m/s | Calm, as expected |
| 05-04-2025-1 | implausible for 3 s → constant 4.4 m/s | 1.8 m/s | — |

Known limits:

- In steep canopy turns, part of the polar misfit is still absorbed as a rotating wind. A slower vertical random walk only moved it around.
- The exit trades lift against horizontal wind.

Both are candidates for the §6.3 bias keyframes and for stage B.

### 6.3 Keyframable knobs

`residualWeight`, `windSpeedWeight` and smoothness can be overridden at manual "bias keyframes". Examples:

- force the vertical wind toward 0 here;
- bias this section toward a given horizontal wind (speed and direction from knowledge of the site), because the lowest-wind solution isn't always right;
- trust the polar less during this dirty segment.

These ride on the same wind timeline.

### 6.4 Stage B — keyframe fit (GA with subdivision)

The default fit is the user's design:

1. Start with keyframes at mode boundaries: exit, deploy start/end, landing.
2. Within each section, fit keyframe values to minimise the stage-A error (wind distance weighted by confidence) plus the raw polar residual.
3. Where the section's residual exceeds a threshold, **subdivide** (insert a keyframe at the worst point or the midpoint) and refit.
4. Stop at a minimum spacing of about 2 s or when the residual is below threshold.
5. Manual `locked` keyframes are fixed genes.

Optimiser: a small GA in the style of `optimizeflare.ts` (population about 50–100, truncation, Gaussian mutation on speed/dir/incl). Because the problem is low-dimensional per section, Nelder–Mead or least squares may be enough; use whichever is more robust. Tune against fixtures.

**Robustness rule (non-negotiable):** the estimate must never make a track worse than zero wind. If the fitted wind's total polar residual is not clearly below zero wind's, or the wind is implausible (more than 25 m/s, or |vertical| more than 12 m/s for a sustained period), fall back to zero or manual wind and show a warning in the panel.

## 7. Roll / decomposition methods

- The user found `roll=aero` fixes the 22:19.5 artifact and the Dome replay. It is bank from the aerodynamic normal force, not turn rate.
- With wind corrected, `coordinated` and `blended` should also centre properly: turn rate and speed become relative to air.
- Plan:
  1. After the wind estimate lands, compare all four methods on 2026-11-23 (22:19.5), the Dome 2026-11-22, and calm-day 360s.
  2. Choose the default from that comparison. `aero` is a candidate.
  3. Keep `#roll-method-select` and `?roll=`.
- **Open:** the agent survey found that changing the roll select already calls `recalcCanopy()`, and that ESKF completion also rebuilds the canopy with the current select value. The user had to re-run the ESKF for `aero` to take effect. Reproduce and fix: the select may be applied before the head-correction rebuild, or a cached state may be in use.
- **Heading lag damping (optional):** the decomposition points the canopy/wingsuit straight into the relative wind. If the relative wind direction changes faster than the vehicle could follow, low-pass the heading with a small time constant. Only add this if artifacts appear.

## 8. UI

### Sidebar "Wind" section

A new `.chart-row` in `gps.html`, wired in `gps-main.ts`.

- **Readout:** wind at the cursor (speed m/s / mph, FROM direction°, inclination° and vertical m/s), source (auto, manual or interpolated), and confidence.
- **Controls:**
  - Auto ON/OFF, and Re-estimate;
  - Clear manual;
  - knob sliders (`windSpeedWeight`, smoothness) with their keyframable flag;
  - a view toggle for the continuous trace vs keyframes.
- **Small chart:** wind speed, direction and inclination over time. Stage-A continuous is faint; keyframes are markers. Click to select a keyframe.
  - *Interim (built):* the middle time chart's dropdown has **Wind (speed, N/E/D)**. It plots the applied wind for any source, computed as `air* − vel*` per point: horizontal speed, wN, wE and wD (+ = lift), in m/s. Mouse-wheel zoom gets you to the jump.
  - *Wind flag (built):* the `#wind-flag-panel` row under the speed polar (`src/gps-viewer/wind-flag.ts`) draws the wind at the cursor:
    - a north-up compass with rings at 5 and 10 m/s;
    - a cyan flag streaming downwind, length ∝ speed, "+" when over 10 m/s;
    - a grey needle for the air heading;
    - a lift/sink bar at ±5 m/s.
    - The header text reads e.g. "Wind 8.0 m/s (18 mph) from 74° · lift 2.5 m/s".
    - It updates in `updateReadout`, so scrubbing, playback and frame capture all drive it. It shares the transparent `#speed-polar-group` wrapper with the speed polar, and the frame capture screenshots both as one image.
- **Keyframe editor:** fields for the selected keyframe's speed, direction and inclination; Add at cursor; Delete; Lock.

### Timeline

- A **mode toggle**, Camera ↔ Wind: `#kf-timeline` shows only that set of markers.
- **Zoom:** mouse wheel or +/− buttons to zoom the visible time range around the cursor; drag to pan. The scrubber thumb maps into the zoomed range. Markers stay usable even when keyframes are packed tightly around the jump.
- Click a marker to select it, drag it to move it in time, press Del to erase it, and Add to create one at the cursor.

### Speed polar chart

- Add a dataset for **wind-adjusted sustained speeds**. The current dataset is ground-based or uses manual wind. Show the two side by side, with the polar curve, so the track sits on the polar when the wind is right. This gives a "live polar" through wingsuit, deployment and canopy.
  - *Built:* the speed-polar trail and red cursor already use air velocity, so they are wind-corrected. An **orange ring** at the cursor shows the uncorrected sustained speed: the same `calculateWingsuitParameters` on ground velocity, with no wind. The gap from the red point to the ring is the wind's effect at that instant.
- Optionally add a wind-cursor preview: when editing a keyframe, show where the nearby samples would move.

### Persistence

- Wind keyframes and knobs go into the capture session (`capture-session.ts`).
- The `?wind=` URL param stays supported.
- Optionally, export/import CloudBASE `WindPoint` JSON, so existing manual work can be brought in.

## 9. Phases

| Phase | Content | Acceptance |
|---|---|---|
| W0 ✅ | Diagnostics script `scripts/wind-diag.ts`: the residual landscape against a constant wind grid per mode, on fixtures | See §9.1 |
| W1 ✅ | Data model (§4), polar ↔ NED conversion, `kind` on `WindField`, session persistence, wind-source dropdown (none / URL / CloudBASE live pull / filter and polar-fit estimates run on demand by the dev server) | tsc; existing `?wind=` behaviour unchanged; pull, estimate, ↻ and fallback checked in the browser on 2026-11-23 |
| W2 ✅ | Mode-aware residual and polar tables (§6.1) | Unit test: synthetic track with a known wind is recovered to within 0.5 m/s |
| W3 🔄 | Stage A continuous estimator in a worker, with confidence (§6.2) — built, tuning | Dome 2026-11-22 and 2026-11-23 turns re-centre. Calm jumps stay close to 0. Calm ✅; steep canopy turns still rotate the wind |
| W4 | Sidebar Wind section, readout and chart; wind-adjusted dataset on the speed polar | Visual check in the browser |
| W5 | Stage B keyframe fitter and fallback rule (§6.4) | Keyframes reproduce stage A within tolerance, with ≤ about 1 keyframe per 5 s on average |
| W6 | Timeline Camera/Wind toggle, zoom, keyframe editing; knob keyframes | Manual edit → re-run → view updates |
| W7 | Roll-method comparison and default decision (§7); fix the re-run-ESKF issue | 22:19.5 artifact gone under the chosen default |
| Later | Exit → wingsuit and wingsuit → line-stretch helper polars; wind into the bridle sim drag; wind-frame ↔ body-frame tools in `src/polar` | — |

Fixtures:

- 2026-11-23 (22:19.5 turn);
- Dome 2026-11-22;
- 2026-11-03/18-27-49;
- molaire;
- pormenaz;
- 04-28-25;
- 05-04-2025-1 (should be calm, or known).

### 9.1 W0 results (`npx tsx scripts/wind-diag.ts` → `scripts/results/wind-diag.html`)

**Method.**
- Constant wind per segment.
- Residual = distance (m/s) of the wind-corrected sustained speeds, scaled to ρ_ref = 1.0, from the polar family:
  - wingsuit: a5segments, pitch throttle −1…1;
  - canopy: ibexul, brakes 0…1 and front risers.
- The distance is looked up in a **precomputed distance-field table**: 0.2 m/s cells for the wingsuit, 0.05 for the canopy, built in about 1.5 s. A full grid search then costs about 0.5 s per jump. This is the fast polar lookup §6.1 needs.
- Canopy samples start at LS + 6 s. BASE canopy flights last only 15–35 s.

| Jump | Wingsuit wind (from), wD | rms best / zero | Canopy wind (from), wD | rms best / zero |
|---|---|---|---|---|
Joint 3-D search: horizontal ±15 m/s, vertical −4…+8 m/s (+ = rising air), then a joint 0.25 m/s refine.

| Jump | Wingsuit wind (from), wD | rms best / zero | Canopy wind (from), wD | rms best / zero |
|---|---|---|---|---|
| Dome 2026-11-21 | 7.6 m/s from 221°, +3.3 | 1.34 / 3.49 | 8.5 m/s from 156°, +4.3 (9 s) | 0.35 / 3.53 |
| 2026-11-22 | 1.5 from 351°, +1.5 | 0.19 / 1.07 | 2.6 from 73°, +0.3 (spread ±5/±4) | 1.83 / 2.15 |
| 2026-11-03 | 1.6 from 129°, +2.0 | 0.72 / 1.83 | 2.5 from 233°, 0 | 1.87 / 2.47 |
| molaire | 2.5 from 349°, +1.3 | 1.13 / 2.02 | 2.8 from 315°, +1.5 | 0.50 / 1.26 |
| pormenaz | 3.8 from 4°, +0.8 | 0.80 / 1.75 | 2.9 from 290°, +1.3 | 1.83 / 2.42 |
| 04-28-25 | 2.0 from 130°, +0.3 | 0.81 / 1.12 | 2.2 from 216°, 0 | 1.16 / 1.46 |
| 05-04-2025-1 | 4.4 from 156°, +2.0 | 1.45 / 2.53 | 2.3 from 257°, +1.0 | 1.11 / 1.63 |

Findings:

1. **Wind is clearly observable and helps on every jump.** The best-wind rms is below zero wind everywhere, by 3–9× on the Dome. Horizontal spread at the 1.25 × min-cost contour is ±1–3 m/s for wingsuit segments.
2. **Short windows without turning are unobservable.** Examples:
   - 04-28-25: 10 s canopy windows with about 100° of heading change jump to 14 m/s;
   - 2026-11-22: the canopy spread is ±5 m/s.

   This confirms the need for the magnitude/smoothness prior and a turn-based confidence. Windows over about 220° of heading change agree with the segment fit to within about 1–1.5 m/s and 30°.
3. **The wingsuit wD comes out at +0.3 to +3.3 m/s, which is rising air, on every jump.** (An earlier draft called this sink. That was a sign error: w = −air-mass velocity, so +wD = lift, the same as CloudBASE.) Slope lift on BASE jumps is plausible, and CloudBASE's manual Dome wind has +2.5 mean and +6–7 m/s just after exit. Some of it may still be polar optimism or dirty flying (the §5 coupling), so vertical wind needs its own prior rather than a free fit or a fixed zero.
4. **Steep canopy turns leave a 1.5–2.3 m/s residual even at the best wind**, against 0.2–0.5 in gentle turning. The diagnostic's canopy polar family only has symmetric brakes and risers, so it can't match a steep asymmetric turn here. That is a limit of the diag, not of the polar: sustained speeds and coefficients describe dynamic steep turns fine. Until the residual uses the control solver's actual inputs (W2), turns need lower weight. 2026-11-22's 22:19.5 turn is the worst: its windows give 5 m/s from 349° before the turn and 2.7 m/s from 34° during it.
5. Dome: the wingsuit and canopy winds differ in direction (221° vs 156°) and the canopy wD is +4.3. The canopy segment is only 9 s, so it's weakly determined.
6. **Dome comparison of three wind sources, all scored with the same residual.**
   - **CloudBASE:** manual wind in `public/2026-11-22/cloudbase-wind.json`, 19 WindPoints; the canopy part was re-fitted by hand on 2026-12-08. `wind-diag.ts` replays CloudBASE's interpolation.
   - **Filter:** the wingsuit-kalman-filter wind in `public/2026-11-22/kf-wind.csv`. It was exported headlessly with the filter's `FILTER_DEFAULTS`, which are identical to the live page settings: Kalman, WSE, wind Q 2.56 / R 9.92, baro off.

   | Segment | Fit | CloudBASE | Filter | Zero wind |
   |---|---|---|---|---|
   | Wingsuit, whole segment | 7.6 m/s from 221°, D +3.3; rms 1.34 | mean 5.2 from 217°, D +2.5; rms **0.92** | mean 0.6 from 245°, D +0.8; rms 1.22 | rms 3.49 |
   | Canopy, whole segment | 8.5 from 156°, D +4.3; rms 0.35 | mean 6.4 from 217°, D −0.5; rms 2.46 | mean 14.5 from 228°, D +10; rms 5.94 | rms 3.53 |

   - **Filter:**
     - Just after exit, the filter finds the same strong lift as CloudBASE: +7.8 and +6.6 in the first two 3 s windows.
     - After that its horizontal wind stays at 0.1–2.7 m/s, and its windowed rms goes as high as 2.17 at 1124 s.
     - Its kl/kd/roll states adapt continuously, so a steady wind can be absorbed into the coefficients instead of the wind state. This is the wind ↔ control coupling of §5 in its purest form. Stage A must keep the polar's freedom bounded (the mode polar plus limited controls), or the horizontal wind will be under-estimated in the same way.
     - It has no canopy model, so its canopy wind is meaningless, as expected.
   - **Re-fitted CloudBASE canopy:**
     - 1157 s window: CloudBASE 6.4 m/s from 217° (rms 0.49), the fit 6.2 from 223° (rms 0.15). They agree.
     - 1154 s window, right after the LS + 6 s settle: the fit wanders to 10.5 from 355°, and CloudBASE's rms is 2.08 there, against 0.98 for zero wind. The swing is still in the data.
     - So the whole-segment canopy disagreement (156° vs 217°) comes from the first window. Canopy samples need a longer settle, a pendulum-aware model, or lower weight while the swing is still decaying.
   - **Wingsuit:** the constant fit agrees with CloudBASE in direction. CloudBASE scores better overall because it varies in time, which is the argument for keyframes and stage B.
   - **3 s windows are under-determined.** Horizontal and vertical wind trade off against each other.
     - Just after exit, CloudBASE has 1–2 m/s horizontal with +6–7 lift. The fit finds 8 m/s with +4–5.
     - Later windows wander to 285–313° with *negative* wD, and both have lower rms than CloudBASE.

     Short windows need a smoothness and magnitude prior toward the segment solution; their raw rms cannot be trusted.
   - **Canopy:** the first CloudBASE canopy wind was a rough fit (rms 3.32, about the same as zero wind). The re-fitted one is above.
7. **Super G (`public/2026-11-23`, CloudBASE track `29fdcba6…`, 8 WindPoints): a light-wind jump.** CloudBASE has 2.5–3.8 m/s of pure lift for about 4 s after exit, then about 0.5–1.5 m/s from 84°, rising to 3.6 m/s at the end.

   | Segment | Fit | CloudBASE | Filter | Zero wind |
   |---|---|---|---|---|
   | Wingsuit, 1307–1320 s | 1.5 from 351°, D +1.5; rms 0.19 | 0.9 from 85°, D +0.8; rms 0.88 | 0.2 from 101°; rms 1.03 | rms 1.07 |
   | Canopy, 1329–1346 s | 2.6 from 73°; rms 1.83 | 1.3 from 84°; rms 1.92 | (no canopy model); rms 5.96 | rms 2.15 |

   - On a calm day all the sources are within about 1 m/s of zero, and the wingsuit residual is small for every one of them. The free 3 s window fits jump to 10–17 m/s. That confirms the windows need priors.
   - **The 22:19.5 turn (windows 1336–1340 s) keeps a residual of about 1.4–2.3 m/s with every wind source**, including the best constant wind (1.42) and CloudBASE (2.1–2.3). This is not because the polar can't describe the turn; sustained speeds and coefficients are made for dynamic steep turns. The residual comes from (a) the diag's symmetric-only control family and (b) the non-aero canopy decomposition, which doesn't use wind correctly: its heading and turn-rate based roll sees an off-centre circle in a drifting turn. Fixing that in the decomposition would need something like a wind turning radius and other wind-affected terms we don't know how to estimate. `roll=aero` (§7) uses the canopy normal instead and already fixes it, so that is the route. Stage A should still down-weight steep-turn samples until the residual uses the solver's real controls.

## 10. Open questions

1. Two tracks now have CloudBASE ground truth: the Dome (wingsuit and canopy, a windy day) and Super G (a calm day). See §9.1 findings 6–7. Are there other tracks with saved CloudBASE winds?
2. ~~Is a dirty-coefficient fit acceptable inside the estimator (§5), or should dirty be fixed per mode?~~ **Answered 2026-12-09:** wind first against the clean polar, then dirty. The wind may absorb a couple of mph of dirty flying; that is acceptable.
3. ~~Vertical wind: W0 finds lift (+wD) on every wingsuit segment, and CloudBASE agrees on the Dome. Should it be fitted with a prior that decays away from terrain, or as a free per-segment parameter?~~ **Answered 2026-12-09:** keep vertical wind free for now. Two things are needed as well:
   - a way to pin a horizontal-only solution (`wD` option, done in W2);
   - from W3 on, a way to bias a section toward a user-supplied horizontal estimate.

   Reason: the lowest-wind solution isn't always the right one. Coefficients can sit on the polar with no correction even when there is wind. Knowledge of the jump and the terrain should be able to steer the aerodynamic solution, so the estimator's output must be easy to inspect.
4. Is the speed-vs-direction dip from N/E/D interpolation acceptable (§4)?
5. Default roll method: decide after W7 data, or switch to `aero` now?
