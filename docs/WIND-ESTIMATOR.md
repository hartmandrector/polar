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
  incl_deg: number;       // + = rising air (lift), − = sink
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

The remaining coupling is dirty flying. Lost efficiency (higher CD) can be read as sink or headwind. Mitigations:

- `windSpeedWeight`, the magnitude prior;
- a smoothness prior in time;
- a `dirty` coefficient the estimator may also fit inside a bounded range;
- knobs that can be keyframed (§6.3).

The user notes the effect is usually small, and lifting air keeps the solutions distinct.

The first iteration does a **single pass** with no loop back from the control solver.

## 6. Estimator

### 6.1 Mode-aware residual

Each sample gets a mode from `FlightComputer`, plus the deployment window from the step-2 events.

| Mode | Model | Notes |
|---|---|---|
| Wingsuit | Wingsuit polar: `getAllCoefficients` for α over [α₀, stall], dirty within a range | The main source of horizontal-wind observability, from turns. |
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

Lookup: precompute each mode's polar as a dense (CL, CD) table, about 200 points, with brake/riser/dirty variants. The nearest-point distance is then cheap.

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

### 6.3 Keyframable knobs

`residualWeight`, `windSpeedWeight`, smoothness and the dirty range can be overridden at manual "bias keyframes". Examples:

- force the vertical wind toward 0 here;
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

**Robustness rule (non-negotiable):** the estimate must never make a track worse than zero wind. If the fitted wind's total polar residual is not clearly below zero wind's, or the wind is implausible (more than 25 m/s, or |vertical| more than 6 m/s for a sustained period), fall back to zero or manual wind and show a warning in the panel.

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
  - knob sliders (`windSpeedWeight`, smoothness, dirty range) with their keyframable flag;
  - a view toggle for the continuous trace vs keyframes.
- **Small chart:** wind speed, direction and inclination over time. Stage-A continuous is faint; keyframes are markers. Click to select a keyframe.
- **Keyframe editor:** fields for the selected keyframe's speed, direction and inclination; Add at cursor; Delete; Lock.

### Timeline

- A **mode toggle**, Camera ↔ Wind: `#kf-timeline` shows only that set of markers.
- **Zoom:** mouse wheel or +/− buttons to zoom the visible time range around the cursor; drag to pan. The scrubber thumb maps into the zoomed range. Markers stay usable even when keyframes are packed tightly around the jump.
- Click a marker to select it, drag it to move it in time, press Del to erase it, and Add to create one at the cursor.

### Speed polar chart

- Add a dataset for **wind-adjusted sustained speeds**. The current dataset is ground-based or uses manual wind. Show the two side by side, with the polar curve, so the track sits on the polar when the wind is right. This gives a "live polar" through wingsuit, deployment and canopy.
- Optionally add a wind-cursor preview: when editing a keyframe, show where the nearby samples would move.

### Persistence

- Wind keyframes and knobs go into the capture session (`capture-session.ts`).
- The `?wind=` URL param stays supported.
- Optionally, export/import CloudBASE `WindPoint` JSON, so existing manual work can be brought in.

## 9. Phases

| Phase | Content | Acceptance |
|---|---|---|
| W0 | Diagnostics script `scripts/wind-diag.ts`: the residual landscape against a constant wind grid per mode, on fixtures | Each jump has a clear minimum in canopy turns. Report it in HTML. |
| W1 | Data model (§4), polar ↔ NED conversion, `kind` on `WindField`, session persistence | tsc; existing `?wind=` behaviour unchanged |
| W2 | Mode-aware residual and polar tables (§6.1) | Unit test: synthetic track with a known wind is recovered to within 0.5 m/s |
| W3 | Stage A continuous estimator in a worker, with confidence (§6.2) | Dome 2026-11-22 and 2026-11-23 turns re-centre. Calm jumps stay close to 0. |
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

## 10. Open questions

1. Do any jumps have a known wind (a forecast, a windsock, or a CloudBASE manual fit) to use as ground truth? Importing the CloudBASE `winddata` for the same tracks would be the best validation.
2. Is a dirty-coefficient fit acceptable inside the estimator (§5), or should dirty be fixed per mode?
3. Should vertical wind be fitted in the wingsuit, or only horizontal, with vertical allowed only where the knobs permit (near terrain)?
4. Is the speed-vs-direction dip from N/E/D interpolation acceptable (§4)?
5. Default roll method: decide after W7 data, or switch to `aero` now?
