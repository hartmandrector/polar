# Sensor Compensation, Wind and Deployment Swing — Plan

**Status:** Planning only. No code has been written for any step. Last updated 2026-12-07.
**Related:** [GPS-VIEWER.md](GPS-VIEWER.md), [ESKF-ATTITUDE.md](ESKF-ATTITUDE.md), [DEPLOYMENT-ESTIMATION.md](DEPLOYMENT-ESTIMATION.md), [HEAD-POSITION.md](HEAD-POSITION.md), [GPS-PROCESSING-PIPELINE.md](GPS-PROCESSING-PIPELINE.md). Predecessor: `SENSOR-MOUNTING-COMPENSATION-PLAN.md` in the `sensor_fusion_viewer` repo.

## Goal

The GPS viewer treats the helmet FlySight's velocity as the pilot's velocity, and ground velocity as air velocity. That causes three visible problems:

1. **Head motion looks like pilot motion.** Under canopy, head turns move the sensor by up to about 1 m/s, and the canopy is rendered moving with them.

Yes, we're using the GPS velocity And gps velocity derived acceleration With the GPS antenna mounted on the The helmet. The head movement definitely effects it when we look up to clear the toggles and down at the landing area the rotation and motion of the head sensor and motion under canopy Because the speeds aren't very fast to begin with. So definitely quick jerky head movements Affect the gps speeds breifly which affect the canopy decomposition Via the acceleration. So that's the main thing. We subtract gravity and pilots drag From the GPS acceleration to get the to get the canopy normal line But the Acceleration Was affected By the head movement. So the speeds are only a couple miles an hour.  but it's the acceleration. And the direction of that canopy normal that makes the canopy rendering move around, pitch, and roll. There really aren't that many body movements Aside from the deployment So we should be able to use the gyro to compensate In the velocity because the velocity is where All of the vectors come from  And if we remove it from the velocity then it will get removed from the acceleration too when we calculate the acceleration in the filter. So we can remove head motion. By correcting it with the gyro(head)body motion from deployment, And correcting via the GPS velocity which we use In our decompositions. Maybe it won't work exactly the way that I'm thinking because We're planning to use the already smooth velocities. I'm not sure if that will work or not. Maybe we could use the already smooth velocities and Subtract the acceleration. Before we do the decomposition??  I think we might have to subtract The false rotation induced velocities. Before doing the filtering In order to get the acceleration correct for our decomposition. 
Anyways, this is sort of the crux of our strategy, so we should talk about this one more time before we start implementing stuff. I may be wrong, so I'm really interested to get your feedback on this.


2. **Events are timed from smoothed GPS.** Push-off and line stretch come from 20 Hz GPS with about 1 s of smoothing, although the head IMU records them at 101 Hz.
3. **There is no wind.** Heading and aero angles come from ground velocity. During deployment the horizontal ground speed can fall to a few m/s or reverse, and the rendered canopy spins through turns that did not happen.

The plan has four parts: wind, IMU event timing, lever-arm compensation, and the deployment swing.

## Decisions so far

| Topic | Decision |
|---|---|
| Order | Wind plumbing goes in first, because it touches the most code and is hardest to retrofit. The wind estimator comes last. |
| Lever-arm compensation | Applied to the ESKF output as pure kinematics. `src/eskf` stays a verbatim copy and the parity test stays untouched. |
| Deployment swing | **Modelled as a pendulum, never replayed from a recording.** Deployments vary too much (opening speed, body twist, line twist, off-heading openings, a brief turn before things settle) for one recording to stand in for another. |
| Role of recordings | Head and belly recordings are calibration data: they tell us whether the modelled pendulum reproduces a real swing. They are not templates. |
| Head-only jumps | Head plus GPS cannot show body twist. GPS follows the centre of gravity well; the head sensor follows local head motion. The model must work without torso data. |
| Automatic vs manual wind | Leaning automatic. Manual keyframes as pins and as a fallback is proposed, not yet agreed. |

## Evidence from recordings

Times are pipeline seconds: seconds after the first fix of the head `TRACK.CSV`. The head-sensor numbers come from the first planning session's probe; its raw output was re-read but the script was not re-run. The belly numbers were measured in the second session.

### Head sensor, two jumps

The head IMU runs at 101 Hz with a steady 9.87 ms step. Acceleration reached 4.2–4.8 g without clipping, so the ±2 g limit mentioned in [DEPLOYMENT-ESTIMATION.md](DEPLOYMENT-ESTIMATION.md) does not apply to these files.

| Event | pormenaz | molaire |
|---|---|---|
| GPS push-off | 883.20 | 1196.00 |
| IMU end of leg drive (1.2→2.5 g, spike 3.9–4.8 g, then below 0.5 g) | ≈ 883.45 | ≈ 1195.70 |
| GPS line stretch | 911.70 | 1245.10 |
| IMU jolt (0.1 s, 2.5–4.3 g) | 917.1 | 1244.1 |
| IMU rotation (300–390°/s for about 0.3 s near 1 g) | 917.6–917.9 | 1244.7–1244.9 |
| IMU sustained 2–3 g load | 918.0–918.9 | 1245.0–1245.6 |

- **Push-off:** the GPS detector is 0.25 s early on one jump and 0.3 s late on the other.
- **Line stretch on pormenaz:** the GPS anchor sits inside the flare, about 5.4 s before the jolt. This was with the default pipeline config and still needs confirming in the viewer.
- **Lever-arm size**, assuming 0.2 m from sensor to neck pivot:
  - Wingsuit cruise: 0.2 m/s at the 95th percentile, which is negligible.
  - Canopy: 0.7 m/s at the 95th percentile, and above 0.3 m/s for 18–24% of the time, against 9–11 m/s of speed.
- **Low airspeed after opening:** both jumps dropped to 4.4 m/s horizontal ground speed.

### Head and belly together on Molaire

Molaire is the one jump so far with both sensors. Both clocks agree to within about 0.2 s using the plain `$TIME` median on each file.

| Time | Belly sensor (torso) | Head sensor |
|---|---|---|
| 1239.3–1241.0 | Flare: 2.2 g falling to 1.5 g, torso pitching up about 30° | Same load |
| 1241.4–1243.5 | Unloaded to 0.35–0.5 g, torso back to level | Lower too, with 0.3 s peaks of 0.9–1.5 g |
| 1244.1 | Torso starting to pitch head-up (30–80°/s) | Jolt, 2.5 g |
| 1244.7–1245.0 | Torso pitching head-up at about 220°/s (0.3 s average) | 300–390°/s, peak 3.8 g |
| 1245.3 | Swing peak: load direction about 70° past its steady-hang position | 3.2 g |
| 1245.6 | Peak load seen at 13 Hz: 2.2 g | 2.9 g |
| 1246–1251 | Back near the hang within about 1 s, then swings of up to 25° | — |
| after 1251 | Steady hang, load within 5–10° of the spine axis | — |

What this adds:

- **The fast rotation is the body swinging, not only the neck.** The first session read the 300–390°/s burst as mostly neck motion because the head stayed near 1 g. The belly shows the torso rotating in the same interval. Both fit a body rotating about a point near the shoulders, which is where the risers attach.
- **Net torso pitch from prone to hanging** is 84° by integrating the belly gyro, and 95–100° by the direction of the load. The existing model uses 80° (`HANG_PITCH_DEG`).
- **There was body twist on this jump.** Rotation about the body's long axis ranged over about 150° during the opening. Head and GPS data alone would not have shown it.
- These angles come from one axis of a 13 Hz gyro and from the load direction. They are indicative, not an attitude solution, and they describe one deployment.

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

### Axis transform

**Negate X and Y, keep Z.** That is one 180° turn about the sensor Z axis, and it is the same as a 180° turn about X followed by one about Y. In the ESKF's terms it is `axisRemap = { bodyX: '-X', bodyY: '-Y', bodyZ: '+Z' }`.

Raw belly axes are X toward the pilot's left, Y toward the feet, Z out through the back. After the remap they are X right, Y toward the head, Z up in flight, which is the mapping the `sensor_fusion_viewer` AoA export states in its header.

Evidence:

- **Accelerometer.** In wingsuit flight the load is on raw +Z (1.0–1.4 g, X and Y near zero). Standing at the exit and hanging under canopy it is on raw −Y (0.92–1.1 g).
- **Gyro.** A best-fit rotation from belly rates to head rates was computed for the wingsuit and deployment segments. In both it sits 40–44° from "X and Y negated", and at least 146° from identity or a single 180° turn about X or about Y. The 40° remainder is expected: the head sensor is tilted on the helmet and the head is not aligned with the torso.
- The gyro fit is loose (the head moves independently), so treat the accelerometer result as the proof and the gyro result as agreement.

### Limits

- **13 Hz** resolves the swing (period around 2 s) but not the 0.1 s jolt, and angular acceleration from it is poor.
- **No device quaternions**, so the in-app ESKF cannot seed from the device and will not auto-run. It needs the level-plus-heading seed and an explicit sensor path.
- **The axis remap is hard-coded to identity** in [eskf-pipeline.ts](../polar-visualizer/src/gps-viewer/eskf-pipeline.ts). Running the belly through the in-app ESKF needs a remap setting passed into `ImuCalibration.axisRemap`. That does not touch `src/eskf`.
- **Before the exit the two gyros are unrelated** (rotation-rate correlation 0.00 over 13 minutes), so ground data cannot be used to relate the sensors on this jump.

comments:  There are also issues with the GPS data from the belly sensor. Because it's. Facing down it doesn't get a lot of satellites in the GPS speed data is actually quite poor. It doesn't appear to affect the filter, but When I use the head GPS data and the sensor data from the belly I get A little bit better result it seems like.

The analysis is spot on Jolt rotation and load from the Molaire jump Is best. Seen from the center's point of view, just the way that you did it, you were spot on there. Umm the easiest way for me to do this is to put it into the polar project here and load up the video. I loaded the Belly AOA Edit video. And. Synced it in at.  -1194.47.  I'm not sure if I got the sync perfect.

### Existing AoA diagnostic

`bellySENSOR_fused_eskfaxisremapaoa_aoa_diagnostic.csv` (OneDrive, same folder) joins the GPS-derived aerodynamics with the belly ESKF attitude. Over the wingsuit window (1200–1239 s, 782 rows):

| Quantity | Mean | SD |
|---|---|---|
| Belly AoA | 16.3° | 5.5° |
| GPS-aero AoA | 12.5° | 4.3° |
| Belly − aero AoA | +3.9° | 4.7° (correlation 0.56) |
| Belly sideslip | +6.7° | 9.6° |

Belly sideslip starts at +23° just after exit and reaches about 0° by 1214 s. That looks like the filter's heading still converging after exit, since it has no device quaternion to start from, but a real sideslip cannot be ruled out from this file. The export assumed zero wind and zero mount offset.

## Work order

### 1. Wind plumbing, no estimator

A wind field maps (time, altitude) to a wind vector, with three sources: zero, constant, and manual keyframes.

- [wind-model.ts](../polar-visualizer/src/gps/wind-model.ts) is a placeholder already called by the pipeline with `zeroWind()`. It uses the meteorological "from" convention: airspeed = ground velocity + wind.
- Air-relative velocity feeds aero extraction and heading. Inertial acceleration still feeds forces.
- The first session counted about 20 files that read velocity or heading, and noted that [canopy-estimator.ts](../polar-visualizer/src/gps-viewer/canopy-estimator.ts) mixes ground velocity components with airspeed magnitude.
- **Acceptance:** zero wind reproduces today's output exactly.

### 2. IMU event timing (pass 1)

- Detect the end of the leg drive for push-off.
- Detect the deployment sequence (jolt → rotation → load) as a template, with flare rejection so the pre-deployment flare is not mistaken for opening.
- Results feed the existing deploy anchors as `detected`. The GPS detectors stay as the fallback when there is no `SENSOR.CSV`.
- Do not set thresholds until the events are named from video (see open questions).

### 3. One lever-arm profile, in metres

Sensor → neck pivot → riser attachment (shoulders) → centre of gravity, defined once and used by compensation, rendering and the pendulum.

- The profile is editable and records whether each value is measured or estimated.
- Each recording has 15–20 minutes of ground head-turning that can fit sensor-to-neck as a cross-check on ruler measurements.
- The first session reported shoulder-to-CG as 0.30 m in the model, against a 1.0 m pendulum in [deploy-pose.ts](../polar-visualizer/src/gps-viewer/deploy-pose.ts). These need not conflict: a swinging body behaves like a simple pendulum of length `(I/m + d²)/d`, where `d` is pivot-to-CG and `I` the inertia about the CG, which is of order 1 m for `d` = 0.30 m. Step 5 should compute it from the mass model instead of a hand-set constant.

### 4. Reference-point transfer (pass 2)

With `r` the vector from the reference point O to the sensor I in body axes, `ω` the body rate and `α` its derivative:

```text
v_O = v_I − R (ω × r)
a_O = a_I − R (α × r + ω × (ω × r))
```

- Applied to the ESKF output, after the filter.
- Sensor → neck is exact with the head gyro. Neck → CG needs torso rate, which the head sensor does not measure.
- Under canopy the riser attachment is close to the neck pivot, so referencing there needs only head rotation. This is where compensation pays off most.
- The transferred 100 Hz velocity and acceleration can replace the 1 s smoothed GPS acceleration during deployment.

### 5. Modelled deployment swing

The pilot's swing during and after opening comes from a pendulum model on every jump. A measured swing is never replayed.

- **Starting point:** [deploy-pose.ts](../polar-visualizer/src/gps-viewer/deploy-pose.ts) already runs a damped, pitch-only pendulum from line stretch, driven by the canopy estimator's line direction and load (`PENDULUM_LENGTH_M` 1.0, `ZETA_DEPLOY` 0.4, `HANG_PITCH_DEG` 80).
- **Per-jump inputs:** line-stretch time from step 2, airspeed and flight path at line stretch, wind from step 1, line direction and load from the canopy estimator.
- **Parameters from the polar project:** pivot at the riser attachment, mass and inertia from the pilot mass model, damping, and optionally pilot aerodynamic drag during the swing.
- **Calibration:** compare the model's `swing` series against the belly-derived torso pitch on Molaire, matching the timing and size of the first swing and the decay, not sample by sample. Re-check on the next jump that has both sensors.
- **Head data during deployment** gives timing and a loose check on pitch. It does not give body twist, so twist is not rendered from head data.  
Yes, you're. Observation earlier that the head and body sort of rotate together on deployment. Is spot on. 
- **Possible extensions**, only if calibration shows the need: twist about the long axis, off-heading openings, a short turn before settling, riser-attachment geometry, and a two-body canopy-plus-pilot pendulum. The forward deployment sim in `src/sim/deploy-*.ts` is available for this.

### 6. Wind estimator

- Parameterise wind by altitude, not time, so canopy turns constrain the low layers.

It's a good idea, but ultimately. Wouldn't quite work for us, so this works great for skydiving where. You have this horizontal layers of wind. They go up an altitude Base jumping is quite different though. Where the wind is usually dominated by the terrain So you have mountains and valley winds, a lot of lifting air coming up the mountains at the beginning and Horizontal wind At deployment and on landing. Really dominated by mechanical lift From the terrain So ultimately a spatial map. With terrain Would really. Help to parameterize the wind. But That is hard too, because we don't have any terrain maps or anything like that. To help make sense of things so Time trend is really. The best that we can do, and we sort of. Can do it the same way that a drone Senses the wind


- Use ESKF head heading: mean head heading minus ground track gives crab angle directly. This needs a mount-yaw offset and robust handling of the pilot looking around.

Yeah, I don't think that would work there sometimes when you're always looking off to the left, the whole jump. Because your landing's over there. And it has nothing to do with Your Yaw angle So the head you can consider it sort of in the same direction as the Airspeed, but not you cant Do a crab angle based on that. If you had a belly sensor all of the time, then we could do it like that Possibly Uh, but the wingsuit is flexible body and. The rigid wind techniques haven't worked in the past. Maybe when I build the sensor suit. With 15 Imus. Then we'll be able to tell a little bit better And maybe be able to build a sensor to Track the crabbing and the Yaw. 

- For 10–20 smooth parameters, batch least squares with manual keyframe pins. A genetic optimizer is only worth it if the cost turns out non-smooth.
- Prior art to draw on: the gradient-descent estimator in `wingsuit-kalman-filter/src/kalman.ts`, the manual keyframe system in `CloudBASE/app/assets/javascripts/charts/speedpage-wind.ts`, and the genetic optimizer in CloudBASE.

## Subtleties

- **The ESKF itself will not improve.** IMU and antenna are in the same device, so the filter is already consistent at the helmet. The gain is downstream: the pipeline stops treating helmet motion as pilot motion. This differs from the predecessor plan, which moved the filter's reference point and therefore had to change the GPS measurement model too.
- **Do not subtract a sensor-to-CG lever arm using helmet gyro rates.** Head and torso are not one rigid body.
- **Wind observability is thin.** Zero wind already explains every sample's three acceleration components exactly. The only redundancy is that (CL, CD) must lie on the polar, which is one scalar per sample. Along-track wind is confounded with mass, density and polar scale in straight flight, and crosswind is invisible to GPS plus polar.



- **Wind alone will not cure the deployment spins.** When horizontal airspeed is small, heading from velocity is ill-conditioned whatever the wind. Carrying heading through that window on the gyro fixes it.
In my other projects, uh, you can fix the deployments by adding a little bit of wind. The reason that this is the case is because we're using the GPS velocity to for the heading and the pitch. You know, we're so reliant on the GPS velocity. And. When the wind is strong it the airspeed differs significantly in direction. From the GPS speed. The wingsuit and canopy aligned to the airspeed. The swing under canopy. Can be enough to cancel out the. Airspeed on deployment when it's windy. And the ground speed actually does move backwards. Even though there is significant forward airspeed. So the polar project. Will render the canopy flying The other direction, and that's the source of the spins. So yes. Adding wind will fix the spins it always has. I'm sure you could do it with the gyro too. But once again, we have issues with head motion And rotation. Being confused with the. Body rotation. 
- **Whole-second `$TIME` ambiguity affects both files.** The belly file needs the same `resolveWholeSecondSync` treatment as the head file before sub-second comparisons are trusted.

## Open questions

1. **Video labels.** Which of jolt, rotation and load is bag-out, line stretch and opening shock on pormenaz and Molaire? Needed before any detector thresholds.

Let me talk about the. Opening sequence so Line stretch comes slightly before opening shock and causes the opening shock Sometimes there is a slight delay if the. Canopy. Is sort of tightly packed. Or doesn't inflate it can hesitate slightly. And the Main force can come from as soon as it catches some air. Or sometimes immediately. As soon as it hits line stretch it catches air immediately and. You get the opening shock that causes the load and rotation. So in this Molaire it was sort of a Very light opening shock it was hard to see from the video and then. As soon as it inflated there was some twisting and the load Was the main thing that was visible in the data. I believe this is the main reason it's pretty hard to detect the exact timing is because it's not always the same every time. You always get. Opening shock and decelleration. Sometimes the shock is quite light, but deceleration always puts you. Feet to earth And that's why the sensor data is quite useful. I'll just go through and name all of the times from the video as closely as I can I'm using the Polar project (http://localhost:5173/gps?track=molaire/head/TRACK.CSV and SENSOR.CSV(same folder) and video bellyaoaedit0481-6000.mp4) for this. times are the bottom timeline from start of track data 
molaire: 
pilot chute grab(video): 20:42.3
pilot chute release(video): 20:42.5
Bridal Stretch (pin release(video)) 20:43.3
line stretch (video): 20:44.0
load (from head sensor)20:44.2 (beginning of pendulum swing)
max swing (belly up)at 20:45.4 from sensor rotation then some body twists and a bit of an off heading 

Pormenaz:
This one had a very powerful flare So a lot of G's and climbed a lot before deployment So it was in sort of a 0G at the top of the climb When it Deployed and it was at very low airspeed So because of the low air speed There wasn't much force from The lines stretch. And maybe that's why it was hard to detect, I'm not sure. Anyways. It's pretty obvious from the sensor data When you get the line stretch and rotations
edit-VID_20260919_114038_00_0745904-9606 
video sync -880.49
pilot chute release: 15:15.0
line stretch: 15:16.1
load: 15:16.4 begining of rotation
max swing 15:17.3


2. **Vertical wind.** Proposed: fix it at zero, since it cannot be told apart from polar error.

Vertical wind is actually the strongest signal that we have. Lifting air is not ambiguous at all. all my wind estimation uses vertical As well as horizontal wind

3. **Belly mount pitch offset.** Belly AoA reads 3.9° above the GPS-aero AoA on average. Is that a mount angle, wind, or the polar?
As far as the Belly Mount offset goes It doesn't move around too much. I could see 4 degrees being a Pretty good guess.  Maybe a sensor on the sternum would be 4 degrees above the polar estimate. I expect all sections of the suit would have a slight offset in the AOA. Once we get all this stuff in, it might be nice to build another section that actually takes the belly mount As an actual sensor instead of just estimating it. But the thing is, it's pretty hard to jump with two sensors, and. I'm thinking about building a project with a whole bunch of IMU sensors all over the suit so we could know exactly what's going on. But for general purpose, being able to analyze jumps, we need to be able to estimate. Everything from the GPS and one sensor on the head. 

4. **Lever arms.** Ruler measurements for sensor → neck pivot, neck pivot → riser attachment, and riser attachment → CG.
ok here are the measurements:
sensor(back of head)->neck
forward: 8cm, right: 0cm, down: 15.5cm
neck->riser
forward: 8cm, right: 0cm, down: 21cm (16-20 when loaded)
riser->CG
forward: -8cm*, right: 0cm, down: 37cm

5. **Manual overrides for deployment.** Which variable parts (off-heading, line twist, body twist) should be adjustable per jump by keyframe?

I think we have a pretty good system already for the manual overrides for deployment Umm, right now we just have, uh, timing. Overrides. We already get the off heading pretty well from the GPS data because uh, if the parachute turns then it sort of flies in that direction. And you can tell. It's hard to disambiguate line twists from body twists. With only the head sensor, you know And sometimes you can deploy with your head. To one side. Even though you shouldn't. So the head sensor can't really be used for body twists, so we'll just uh. We could do some sort of. Body twisting if there's an off heading Just as sort of part of the simulation for the lever But I don't think we need a manual override for it And it shouldn't be more than, you know, 20, 30 degrees or something Or we could just do zero body twists for now. And then later when we add functionality to add the second sensor, we might add some body twist

6. **More two-sensor jumps.** Are there others besides Molaire? One deployment is not enough to tune a model meant for all of them.

It's true I. Need to record some more two sensor jumps I'll make sure they're both high speed sensor data and we can get some good data next time.

7. **Belly firmware.** Can the belly unit record at the head unit's rate and with device quaternions on future jumps?
Yes, we will make sure That everything is High rate The next time I record with two sensors. I recently did the ESKF on my fly site device(instead if the on device ekf). And it has a slightly different CSV and Bluetooth Output. So we might need to add support for this new firmware in the future If you really want the device quaternion
