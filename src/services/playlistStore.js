import { applyPlaylistChanges, getPlaylistSnapshotForDrive, readPlaylistBase, writePlaylistBase } from '../db.js';
import { mergePlaylists } from './playlistSyncPolicy.js';
import { getMyPlaylists, isUserDataApiAvailable, putMyPlaylists } from './userDataApi.js';

const MIGRATION_KEY = 'sisic_playlists_migrated_v1';
let migrationInFlight = null;
const deviceCopy = { snapshot: getPlaylistSnapshotForDrive, apply: applyPlaylistChanges, readBase: readPlaylistBase, writeBase: writePlaylistBase };

// One at a time, so each starts from what the one before left behind.
let last = Promise.resolve();
const inTurn = work => { const run = last.then(work); last = run.catch(() => {}); return run; };

// An account that never saved anything has nothing to say about what was deleted.
const merge = (base, here, there) => mergePlaylists(there.updatedAt == null ? null : base?.playlists, here, there.playlists);

/** Brings the account's playlists to this device, with what other devices added and took out. */
export const bringInMyPlaylists = (device = deviceCopy) => inTurn(async () => {
  const there = await getMyPlaylists();
  const here = await device.snapshot();
  await device.apply(here, merge(await device.readBase(), here, there));
  await device.writeBase(there);
});

/**
 * Persist the current user's playlists to the per-user API when available,
 * or to Drive otherwise; rejects on failure. What another device saved in the meantime is kept.
 * `snapshot` reads this device's playlists when it is this save's turn; `deletedKey` is a playlist just deleted here.
 */
export async function saveMyPlaylists({ driveService, folderId, snapshot, deletedKey, device = deviceCopy }) {
  if (await isUserDataApiAvailable()) {
    return inTurn(async () => {
      const playlists = await snapshot();
      const base = await device.readBase();
      let there = base, wanted = playlists;
      for (let round = 0; ; round += 1) {
        if (!there) {
          there = await getMyPlaylists();
          wanted = merge(base, playlists, there).filter(item => item.playlistKey !== deletedKey);
        }
        try {
          const { updatedAt } = await putMyPlaylists(wanted, there.updatedAt);
          await device.apply(playlists, wanted);
          await device.writeBase({ playlists: wanted, updatedAt });
          return;
        } catch (error) {
          if (error.status !== 409 || round === 3) throw error;
          there = null;
        }
      }
    });
  }
  return driveService.writePlaylistIndex(folderId, await snapshot());
}

async function migrateLegacyPlaylists({ driveService, folderId }) {
  if (!await isUserDataApiAvailable()) return;
  try {
    if (globalThis.localStorage?.getItem(MIGRATION_KEY) === '1') return;
  } catch { /* Storage may be disabled. API playlists still prevent reimporting. */ }
  const existing = await getMyPlaylists();
  if ((Array.isArray(existing?.playlists) && existing.playlists.length > 0) || existing?.updatedAt != null) {
    return;
  }
  if (!await driveService.isFolderOwnedByMe(folderId)) return;
  const { playlists } = await driveService.readPlaylistIndex(folderId);
  if (Array.isArray(playlists) && playlists.length > 0) {
    await putMyPlaylists(playlists);
  }
  try {
    globalThis.localStorage?.setItem(MIGRATION_KEY, '1');
  } catch { /* Successful migration must not block playlist loading. */ }
}

/**
 * One-time owner-only migration from the legacy Drive playlist index into
 * the per-user API, deduplicating concurrent calls within the tab.
 */
export async function migrateLegacyPlaylistsOnce(options) {
  if (!migrationInFlight) {
    migrationInFlight = migrateLegacyPlaylists(options).finally(() => {
      migrationInFlight = null;
    });
  }
  return migrationInFlight;
}
