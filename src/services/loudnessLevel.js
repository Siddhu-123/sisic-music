// Loudness levelling: turns loud songs down so every song plays at about the same level.
// Only cuts, never boosts: a boost needs the Web Audio path, which iOS pauses in the background.
export const LEVEL_TARGET_LUFS = -14;
const MAX_CUT_DB = 12;

/** Volume factor (0–1) that brings a song measured at `lufs` down to the target. 1 when unknown or already quiet. */
export function levelFactor(lufs, target = LEVEL_TARGET_LUFS) {
  const value = Number(lufs);
  if (lufs == null || lufs === '' || !Number.isFinite(value)) return 1;
  const cutDb = Math.max(-MAX_CUT_DB, Math.min(0, target - value));
  return 10 ** (cutDb / 20);
}
