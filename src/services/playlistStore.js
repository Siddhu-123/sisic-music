import { getMyPlaylists, isUserDataApiAvailable, putMyPlaylists } from './userDataApi.js';

const MIGRATION_KEY = 'sisic_playlists_migrated_v1';
let migrationInFlight = null;

/**
 * Load the current user's playlists from the per-user API when available,
 * falling back to the shared Drive playlist index only when the API is absent.
 */
export async function loadMyPlaylists({ driveService, folderId }) {
  if (await isUserDataApiAvailable()) {
    const { playlists } = await getMyPlaylists();
    return { playlists: Array.isArray(playlists) ? playlists : [], source: 'api' };
  }
  const { playlists } = await driveService.readPlaylistIndex(folderId);
  return { playlists: Array.isArray(playlists) ? playlists : [], source: 'drive' };
}

/**
 * Persist the current user's playlists to the per-user API when available,
 * or to Drive otherwise; rejects on failure.
 */
export async function saveMyPlaylists({ driveService, folderId, playlists = [], baseUpdatedAt }) {
  if (await isUserDataApiAvailable()) {
    return putMyPlaylists(playlists, baseUpdatedAt);
  }
  return driveService.writePlaylistIndex(folderId, playlists);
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
