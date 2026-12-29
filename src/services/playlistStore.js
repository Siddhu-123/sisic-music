import { applyPlaylistChanges, getPlaylistSnapshotForDrive, readPlaylistBase, withPlaylists, writePlaylistBase } from '../db.js';
import { accountStorage } from './accountStore.js';
import { mergePlaylists } from './playlistSyncPolicy.js';
import { getMyPlaylists, getMyTaste, isUserDataInDrive, putMyPlaylists, putMyTaste } from './userDataApi.js';

const MIGRATION_KEY = 'sisic_playlists_migrated_v1';
const EXPORT_LINKED_KEY = 'sisic_export_linked_v1';
let migrationInFlight = null;
const deviceCopy = { snapshot: getPlaylistSnapshotForDrive, apply: applyPlaylistChanges, readBase: readPlaylistBase, writeBase: writePlaylistBase, atOnce: withPlaylists };

// One at a time, so each starts from what the one before left behind.
let last = Promise.resolve();
const inTurn = work => { const run = last.then(work); last = run.catch(() => {}); return run; };

// An account that never saved anything has nothing to say about what was deleted.
const merge = (base, here, there) => mergePlaylists(there.updatedAt == null ? null : base?.playlists, here, there.playlists);

/** Another tab of this browser has agreed on something newer with the account while this answer was on its way. */
const isOlder = (answer, base) => Number(answer.updatedAt) < Number(base?.updatedAt);

/** Brings the account's playlists to this device, with what other devices added and took out. */
export const bringInMyPlaylists = (device = deviceCopy) => inTurn(async () => {
  const there = await getMyPlaylists();
  await device.atOnce(async () => {
    const base = await device.readBase();
    if (isOlder(there, base)) return;
    const here = await device.snapshot();
    await device.apply(here, merge(base, here, there));
    await device.writeBase(there);
  });
});

const fromExport = playlists => (playlists || []).some(item => String(item.source).startsWith('spotify'));

/** Notes in the account that the Spotify export is in its playlists, which stays true when all of those are deleted. */
async function noteExportLinked() {
  try {
    if (accountStorage()?.getItem(EXPORT_LINKED_KEY) === '1') return;
    const settings = await getMyTaste();
    if (!settings?.exportLinked) await putMyTaste({ ...settings, exportLinked: true });
    accountStorage()?.setItem(EXPORT_LINKED_KEY, '1');
  } catch { /* the next save tries again; until then the imported playlists themselves say it */ }
}

/**
 * Persist the current user's playlists to their account, or to Drive in a build that keeps them there; rejects on failure. What another device saved in the meantime is kept.
 * `snapshot` reads this device's playlists when it is this save's turn; `deletedKey` is a playlist just deleted here.
 */
export async function saveMyPlaylists({ driveService, folderId, snapshot, deletedKey, device = deviceCopy }) {
  if (isUserDataInDrive()) return driveService.writePlaylistIndex(folderId, await snapshot());
  return inTurn(async () => {
    const { playlists, base } = await device.atOnce(async () => ({ playlists: await snapshot(), base: await device.readBase() }));
    let there = base, wanted = playlists;
    for (let round = 0; ; round += 1) {
      if (!there) {
        there = await getMyPlaylists();
        // Without a base for it, only the deletion itself says that it was here.
        wanted = merge(base, playlists, there).filter(item => item.playlistKey !== deletedKey || base?.playlists.some(known => known.playlistKey === deletedKey));
      }
      try {
        const { updatedAt } = await putMyPlaylists(wanted, there.updatedAt);
        await device.atOnce(async () => {
          if (isOlder({ updatedAt }, await device.readBase())) return; // that tab's save was made from this one
          await device.apply(playlists, wanted);
          await device.writeBase({ playlists: wanted, updatedAt });
        });
        if (fromExport(wanted) || fromExport(base?.playlists)) await noteExportLinked();
        return;
      } catch (error) {
        if (error.status !== 409 || round === 3) throw error;
        there = null;
      }
    }
  });
}

async function migrateLegacyPlaylists({ driveService, folderId }) {
  if (isUserDataInDrive()) return;
  try {
    if (accountStorage()?.getItem(MIGRATION_KEY) === '1') return;
  } catch { /* Storage may be disabled. API playlists still prevent reimporting. */ }
  const existing = await getMyPlaylists();
  if ((Array.isArray(existing?.playlists) && existing.playlists.length > 0) || existing?.updatedAt != null) {
    return;
  }
  if (!await driveService.isFolderOwnedByMe(folderId)) return;
  const { playlists } = await driveService.readPlaylistIndex(folderId);
  if (Array.isArray(playlists) && playlists.length > 0) {
    // Saved only as the account's first playlists. Another device may have made some since they were asked for.
    let wanted = playlists, base = null;
    for (let round = 0; ; round += 1) {
      try {
        await putMyPlaylists(wanted, base);
        break;
      } catch (error) {
        if (error.status !== 409 || round === 3) throw error;
        const there = await getMyPlaylists();
        wanted = mergePlaylists(null, playlists, there.playlists);
        base = there.updatedAt;
      }
    }
  }
  try {
    accountStorage()?.setItem(MIGRATION_KEY, '1');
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

/**
 * Whether the playlists of the Spotify export are this account's, and in its playlists already. The account has a note
 * of that; one from before the note has imported playlists. Playlists made in the app say nothing. When it is not known whose export it is, or what the account has, they
 * wait for the next sync.
 */
export async function exportRights({ isOwner, knowsImportedLinks }) {
  const none = { ownsSpotifyExport: false, alreadyLinked: false };
  try {
    if (!await isOwner()) return none;
    const ask = !isUserDataInDrive() && !await knowsImportedLinks();
    return { ownsSpotifyExport: true, alreadyLinked: ask && (Boolean((await getMyTaste())?.exportLinked) || fromExport((await getMyPlaylists()).playlists)) };
  } catch { return none; }
}
