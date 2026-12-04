/**
 * SENSOR.CSV parser and $TIME median sync for the in-app ESKF.
 * Cases follow sensor_fusion_viewer tests/csvParser.test.mjs and
 * tests/timestampSync.test.mjs @ dfd950e, adapted to the struct-of-arrays API.
 */
import { describe, expect, it } from 'vitest'
import { parseSensorCSV } from '../gps/sensor-csv'
import { assertSensorGnssOverlap, computeSensorTimeSync, gpsWeekTowToUnixMs } from '../gps/time-sync'

const columns = '$COL,IMU,time,wx,wy,wz,ax,ay,az,temperature'
const imu = '$IMU,10,-16.296,6.042,20.019,0.00683,0.32812,0.63574,33.96'
const mag = '$MAG,10,0.259,0.073,-0.438,33.0'
const quaternionColumns = `${columns},q_w,q_x,q_y,q_z`

describe('parseSensorCSV', () => {
  it('parses legacy recordings: metadata, IMU arrays, counts, $TIME and no device quaternion', () => {
    const r = parseSensorCSV([
      '$FLYS,1', '$VAR,FIRMWARE_VER,legacy', '$VAR,DEVICE_ID,device',
      '$VAR,SESSION_ID,session', columns, '$DATA', mag, imu,
      '$BARO,10,97936.72,32.44', '$HUM,10,45,33',
      '$TIME,10,123,2400', '$VBAT,10,4.1', imu.replace(',10,', ',11,'),
    ].join('\r\n'))
    expect(r.firmwareVersion).toBe('legacy')
    expect(r.deviceId).toBe('device')
    expect(r.sessionId).toBe('session')
    expect(r.imuCount).toBe(2)
    expect(r.magCount).toBe(1)
    expect(r.baroCount).toBe(1)
    expect([r.startTime, r.endTime, r.duration, r.imuRate]).toEqual([10, 11, 1, 2])
    expect(Array.from(r.time)).toEqual([10, 11])
    expect(Array.from(r.gyroDps.subarray(0, 3))).toEqual([-16.296, 6.042, 20.019])
    expect(Array.from(r.accelG.subarray(0, 3))).toEqual([0.00683, 0.32812, 0.63574])
    expect(r.deviceQuat).toBeNull()
    expect(r.timeEntries).toEqual([{ sensorTime: 10, tow: 123, week: 2400 }])
  })

  it('preserves firmware quaternions without normalization or sign changes', () => {
    const r = parseSensorCSV([quaternionColumns, '$DATA', mag, `${imu},-0.6396,0.0840,0.0224,0.7637`].join('\n'))
    expect(Array.from(r.deviceQuat!)).toEqual([-0.6396, 0.084, 0.0224, 0.7637])
    expect(r.gyroDps[0]).toBe(-16.296)
    expect(r.magCount).toBe(1)
  })

  it('follows the IMU column declaration for quaternion component order', () => {
    const r = parseSensorCSV([`${columns},extra,q_z,q_y,q_w,q_x`, '$DATA', `${imu},123,0.4,0.3,0.8,0.2`].join('\n'))
    expect(Array.from(r.deviceQuat!)).toEqual([0.8, 0.2, 0.3, 0.4])
  })

  it('supports headerless legacy and appended-quaternion IMU records', () => {
    const r = parseSensorCSV(['$DATA', imu, `${imu},1,0,0,0`].join('\n'))
    expect(Array.from(r.deviceQuat!.subarray(0, 4)).every(Number.isNaN)).toBe(true)
    expect(Array.from(r.deviceQuat!.subarray(4, 8))).toEqual([1, 0, 0, 0])
  })

  it('does not mistake unrelated extra columns for quaternions', () => {
    expect(parseSensorCSV([`${columns},status`, '$DATA', `${imu},123`].join('\n')).deviceQuat).toBeNull()
  })

  it('reports partial quaternion declarations and invalid quaternion values with line numbers', () => {
    expect(() => parseSensorCSV(`${columns},q_w,q_x\n$DATA\n${imu},1,0`)).toThrow(/Incomplete device quaternion columns at CSV line 1/)
    for (const suffix of ['', ',1,0,0', ',1,,0,0', ',NaN,0,0,0', ',Infinity,0,0,0', ',1bad,0,0,0', ',0,0,0,0']) {
      expect(() => parseSensorCSV(`${quaternionColumns}\n$DATA\n${imu}${suffix}`), suffix).toThrow(/Invalid device quaternion at CSV line 3/)
    }
  })
})

describe('computeSensorTimeSync', () => {
  // Pattern from the 2026-11-21 recording: the first PPS entry is ~963 ms off the rest.
  const entries = [{ sensorTime: 66.266034, tow: 583962, week: 2445 }]
  for (let k = 1; k <= 20; k++) entries.push({ sensorTime: 67.229053 + k + k * 2e-6, tow: 583962 + k, week: 2445 })

  it('ignores a first $TIME entry mislabelled by a whole second (median, never the first entry)', () => {
    const sync = computeSensorTimeSync(entries)
    const expected = gpsWeekTowToUnixMs(2445, 583963) - 68.229055 * 1000
    expect(Math.abs(sync.offsetMs - expected)).toBeLessThan(1)
    // Using the first entry would be ~963 ms off — this is what the median must reject.
    expect(sync.firstEntryOffsetMs - sync.offsetMs).toBeGreaterThan(900)
    expect(sync.outlierCount).toBe(1)
    expect(sync.entryCount).toBe(21)
  })

  it('uses UTC-based TOW with no leap-second correction', () => {
    expect(gpsWeekTowToUnixMs(0, 0)).toBe(Date.UTC(1980, 0, 6))
    expect(new Date(gpsWeekTowToUnixMs(2445, 583962)).toISOString()).toBe('2026-11-21T18:12:42.000Z')
  })

  it('rejects missing $TIME and non-overlapping GNSS', () => {
    expect(() => computeSensorTimeSync([])).toThrow(/No \$TIME entries/)
    const sync = computeSensorTimeSync(entries)
    const utc = (t: number) => t * 1000 + sync.offsetMs
    expect(() => assertSensorGnssOverlap(sync, 60, 100, [utc(70), utc(80)])).not.toThrow()
    expect(() => assertSensorGnssOverlap(sync, 60, 100, [utc(200), utc(300)])).toThrow(/does not overlap/)
    expect(() => assertSensorGnssOverlap(sync, 60, 100, [])).toThrow(/No GNSS/)
  })
})
