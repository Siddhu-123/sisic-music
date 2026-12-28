import { createDrivePack, entryForSong } from './drivePack.js';

// YouTube's most-replayed 30 s of each song, written by `mac-app/best_part_backfill.py`.
export const BEST_PART_SECONDS = 30;
export const BEST_PART_FILENAME = 'sisic-best-part.json';
const bestPartPack = createDrivePack({ filename: BEST_PART_FILENAME, stateKey: 'bestPartPack', part: 'bestPart' });

/** Start of the best part in seconds, or null when unknown, when YouTube's copy is a different length, or past the end. */
export function bestPartStart(entry, duration) {
  if (!entry || entry.miss || entry.durationMismatch) return null;
  const start = Number(entry.startSec);
  if (!Number.isFinite(start) || start < 0) return null;
  if (Number.isFinite(duration) && duration > 0 && start >= duration - 5) return null;
  return start;
}

export const useBestPartStart = (song, duration) => bestPartStart(entryForSong(bestPartPack.useSongs(), song), duration);
export const loadCachedBestParts = bestPartPack.loadCached;
export const syncBestPartsFromDrive = options => bestPartPack.syncFromDrive(options);
export const setBestPartsPack = bestPartPack.set;
