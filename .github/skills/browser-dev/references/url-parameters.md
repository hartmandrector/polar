# URL Parameters (The Power Tool)

You can preload almost any scenario via the URL — far easier than driving the UI by hand.

## GPS Viewer Params (`/gps?...`)

| Param | Values | Effect |
|---|---|---|
| `track` | path to TRACK.CSV under `/public/` (no leading `/`) | Auto-loads flight, e.g. `track=07-29-25/TRACK.CSV` |
| `trim` | number (degrees) | Canopy trim offset |
| `roll` | `gps`, `blended`, `kalman`, etc. | Roll estimation method |
| `overlays` | `0` / `1` | Show/hide aero overlay arrows |
| `solver` | `0` / `1` | Enable Pass-2 control inversion solver |
| `axis` | `none`, `euler`, `body`, `both` | Axis-helper visibility |
| `kf` | `0` / `1` | Enable keyframe overrides |
| `sensor` | path to fused sensor CSV | Load this fused CSV (otherwise a fused CSV beside the track is auto-detected only when no ESKF head is available) |
| `eskfSensor` | path to raw SENSOR.CSV | Run the in-app ESKF from this file (default: `SENSOR.CSV` beside the track, auto-run only if it has device quaternions) |
| `headMotion` | `1` | Opt in to the head-motion (lever-arm) GNSS velocity correction after the ESKF runs. Off by default. |
| `gpsShift` | seconds (±5) | Manual ESKF GPS shift on top of the automatic `$TIME` sync (overrides the per-track saved value) |
| `wind` | `N,E,D` or `t@N,E,D;t@N,E,D` (m/s, "from" convention, `D` optional, `t` in pipeline seconds) | Constant or keyframed wind for the pipeline (default zero). Rising air is positive `D` (wind from below). Selects the `url` wind source; saved in capture sessions |
| `windSource` | `none` \| `url` \| `cloudbase` \| `filter` \| `polarfit` \| `auto` | Wind source dropdown. `auto` runs the continuous polar estimator in a browser worker (~3 s, any track); the others need a served track. `cloudbase` pulls the saved wind live from CloudBASE through the dev server (needs a CloudBASE sign-in in the same browser; falls back to the cached `cloudbase-wind.json`). `filter` / `polarfit` use `kf-wind.csv` / `polarfit-wind.json` beside the track, estimating them on the dev server (~10 s) when missing; ↻ re-pulls / re-estimates. Default: `url` if `wind` is given, else `none` |
| `cbTrack` | CloudBASE track id (uuid) | Track id for the `cloudbase` source (default: `trackwind_id` from a cached `cloudbase-wind.json`) |
| `head` | `fused` / `camera` / `eskf` | Head model source to select after loading (ignored if that source has no data) |
| `glb` | `0` / `1` | `0` = hide 3D model (and show wireframes if available), `1` = show model |
| `headingLock` | `0` / `1` | Lock inertial scene camera to flight heading |
| `keyframes` | base64-encoded keyframe JSON | Inject keyframe data |
| `session` | base64-encoded full session state | Restore complete capture session |
| `startTime` | number (seconds) | Capture start time override |
| `endTime` | number (seconds) | Capture end time override |
| `frameRate` | number (fps) | Capture frame rate override (default 60) |
| `totalFrames` | number | Total frame count override (normally auto-computed from time range + fps) |

**Recommended GPS test URL** (track loaded + sensible defaults):

```
http://localhost:5173/gps?track=07-29-25/TRACK.CSV&roll=blended&overlays=0&axis=none&kf=1
```

`window.__sessionReady` is set only after the in-app ESKF finishes (≈20–60 s for new-firmware recordings with `SENSOR.CSV` beside the track); wait for it before screenshots. The last ESKF result is on `window.__polarEskf`.

## Polar Visualizer Params

The polar viz currently has no documented URL params — drive it via UI sliders/dropdowns. If you add params later, update the skill.
