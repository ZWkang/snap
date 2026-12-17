export const MIC_DBFS_FLOOR = -60;

export interface MicLevelMetrics {
  /** True RMS level in dBFS clamped to (MIC_DBFS_FLOOR, 0], or null below noise floor. */
  readonly dbfs: number | null;
  /** Perceptual normalized meter fill in [0, 1] mapped linearly across [-60 dBFS, 0 dBFS]. */
  readonly level: number;
}

/**
 * Converts raw linear time-domain RMS in [0, 1] to true dBFS and a normalized
 * [-60 dBFS, 0 dBFS] meter level.
 */
export function computeMicLevelMetrics(rawRms: number): MicLevelMetrics {
  if (!Number.isFinite(rawRms) || rawRms <= 0) {
    return { dbfs: null, level: 0 };
  }
  const rawDbfs = 20 * Math.log10(rawRms);
  if (!Number.isFinite(rawDbfs) || rawDbfs <= MIC_DBFS_FLOOR) {
    return { dbfs: null, level: 0 };
  }
  const dbfs = Math.min(0, rawDbfs);
  const span = Math.abs(MIC_DBFS_FLOOR);
  const level = Math.max(0, Math.min(1, (dbfs - MIC_DBFS_FLOOR) / span));
  return { dbfs, level };
}

/**
 * Formats a dBFS reading cleanly without `-0 dB` artifacts.
 */
export function formatMicDbfs(dbfs: number | null): string {
  if (dbfs === null || !Number.isFinite(dbfs) || dbfs <= MIC_DBFS_FLOOR) {
    return "-∞ dB";
  }
  const rounded = Math.round(Math.min(0, dbfs));
  return rounded >= 0 ? "0 dB" : `${rounded} dB`;
}
