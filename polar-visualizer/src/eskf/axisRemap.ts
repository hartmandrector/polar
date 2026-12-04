/**
 * Local definition of the sensor_fusion_viewer `AxisRemap` type (src/types.ts at
 * dfd950e), the only external dependency of the copied ESKF sources.
 */
export type AxisSpec = '+X' | '-X' | '+Y' | '-Y' | '+Z' | '-Z';

export interface AxisRemap {
  bodyX: AxisSpec;  // Which sensor axis corresponds to body X
  bodyY: AxisSpec;  // Which sensor axis corresponds to body Y
  bodyZ: AxisSpec;  // Which sensor axis corresponds to body Z
}
