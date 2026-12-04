/**
 * FlySight 2 SENSOR.CSV parser for the in-app ESKF.
 *
 * Re-implements sensor_fusion_viewer `src/csvParser.ts` + `parseTIMEEntries`
 * (commit dfd950e) with identical numeric parsing, but stores the IMU stream as
 * typed arrays (struct-of-arrays) instead of one object per sample, so a 20-min
 * 200 Hz recording can be parsed in a worker and transferred cheaply.
 *
 * Format: header lines ($FLYS, $VAR, $COL, $UNIT) up to `$DATA`, then
 * interleaved `$IMU`, `$MAG`, `$BARO`, `$HUM`, `$TIME`, `$VBAT` records.
 * `$IMU,time,wx,wy,wz,ax,ay,az,temperature[,q_w,q_x,q_y,q_z]` — gyro °/s,
 * accel g, sensor axes S (+X right, +Y toward LED, +Z out of the front face).
 * Device quaternion columns are optional; when declared (or appended on
 * headerless files) every IMU row must carry a finite, non-zero quaternion.
 */

export interface SensorTimeEntry {
  /** Sensor time of the PPS edge, s since boot. */
  sensorTime: number
  /** UTC-based GPS time of week, s. */
  tow: number
  week: number
}

export interface SensorRecording {
  firmwareVersion: string
  deviceId: string
  sessionId: string
  imuCount: number
  magCount: number
  baroCount: number
  /** IMU sample times, sensor s (file order). */
  time: Float64Array
  /** Raw gyro, °/s, interleaved [x, y, z] per sample. */
  gyroDps: Float64Array
  /** Raw accel, g, interleaved [x, y, z] per sample. */
  accelG: Float64Array
  /** Firmware ENU quaternion [w, x, y, z] per sample (NaN where absent), or null when no sample has one. */
  deviceQuat: Float64Array | null
  /** First / last IMU time, s (falls back to first / last reading when there is no IMU). */
  startTime: number
  endTime: number
  duration: number
  /** Rounded IMU rate, Hz (0 when unknown). */
  imuRate: number
  /** `$TIME` entries in file order. */
  timeEntries: SensorTimeEntry[]
}

/** Parse a SENSOR.CSV file. Throws on malformed device quaternion declarations or values. */
export function parseSensorCSV(content: string): SensorRecording {
  const lines = content.split(/\r?\n/)
  const cap = lines.length
  const time = new Float64Array(cap)
  const gyro = new Float64Array(cap * 3)
  const accel = new Float64Array(cap * 3)
  let quat: Float64Array | null = null
  const timeEntries: SensorTimeEntry[] = []

  let firmwareVersion = ''
  let deviceId = ''
  let sessionId = ''
  let n = 0
  let magCount = 0
  let baroCount = 0
  let firstReading: number | null = null
  let lastReading = NaN

  let inData = false
  let quaternionColumns: number[] | undefined

  for (let li = 0; li < lines.length; li++) {
    const trimmed = lines[li].trim()
    if (!trimmed) continue

    // $TIME is recognised anywhere in the file, as in the reference parser.
    if (trimmed.startsWith('$TIME,')) {
      const p = trimmed.split(',')
      if (p.length >= 4) {
        timeEntries.push({ sensorTime: parseFloat(p[1]), tow: parseFloat(p[2]), week: parseInt(p[3], 10) })
      }
    }

    if (!inData) {
      if (trimmed === '$DATA') { inData = true; continue }
      if (trimmed.startsWith('$COL,IMU,')) {
        const columns = trimmed.split(',').slice(2)
        const idx = ['q_w', 'q_x', 'q_y', 'q_z'].map(name => columns.indexOf(name))
        if (idx.some(i => i >= 0) && idx.some(i => i < 0)) {
          throw new Error(`Incomplete device quaternion columns at CSV line ${li + 1}`)
        }
        // Header columns omit the record tag, which occupies index 0 in data rows.
        quaternionColumns = idx.every(i => i >= 0) ? idx.map(i => i + 1) : []
      } else if (trimmed.startsWith('$VAR,')) {
        const p = trimmed.split(',')
        if (p.length >= 3) {
          if (p[1] === 'FIRMWARE_VER') firmwareVersion = p[2]
          else if (p[1] === 'DEVICE_ID') deviceId = p[2]
          else if (p[1] === 'SESSION_ID') sessionId = p[2]
        }
      }
      continue
    }

    const p = trimmed.split(',')
    if (p.length < 2) continue
    let ts: number | null = null
    switch (p[0]) {
      case '$IMU': {
        const qi = quaternionColumns ?? (p.length > 9 ? [9, 10, 11, 12] : [])
        let q: number[] | null = null
        if (qi.length > 0) {
          q = qi.map(i => {
            const v = p[i]?.trim()
            return v ? Number(v) : NaN
          })
          if (!q.every(Number.isFinite) || Math.hypot(...q) === 0) {
            throw new Error(`Invalid device quaternion at CSV line ${li + 1}`)
          }
        }
        if (p.length < 9) break
        ts = parseFloat(p[1])
        time[n] = ts
        gyro[3 * n] = parseFloat(p[2]); gyro[3 * n + 1] = parseFloat(p[3]); gyro[3 * n + 2] = parseFloat(p[4])
        accel[3 * n] = parseFloat(p[5]); accel[3 * n + 1] = parseFloat(p[6]); accel[3 * n + 2] = parseFloat(p[7])
        if (q) {
          if (!quat) quat = new Float64Array(cap * 4).fill(NaN)
          quat.set(q, 4 * n)
        }
        n++
        break
      }
      case '$MAG':
        if (p.length >= 6) { ts = parseFloat(p[1]); magCount++ }
        break
      case '$BARO':
        if (p.length >= 4) { ts = parseFloat(p[1]); baroCount++ }
        break
      case '$HUM':
        if (p.length >= 4) ts = parseFloat(p[1])
        break
    }
    if (ts !== null) {
      if (firstReading === null) firstReading = ts
      lastReading = ts
    }
  }

  let startTime = firstReading ?? NaN
  let endTime = lastReading
  if (n > 0) { startTime = time[0]; endTime = time[n - 1] }
  if (!Number.isFinite(startTime)) { startTime = 0; endTime = 0 }
  const duration = endTime - startTime

  return {
    firmwareVersion, deviceId, sessionId,
    imuCount: n, magCount, baroCount,
    time: time.slice(0, n),
    gyroDps: gyro.slice(0, 3 * n),
    accelG: accel.slice(0, 3 * n),
    deviceQuat: quat ? quat.slice(0, 4 * n) : null,
    startTime, endTime, duration,
    imuRate: n > 1 && duration > 0 ? Math.round(n / duration) : 0,
    timeEntries,
  }
}
