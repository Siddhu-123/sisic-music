/**
 * Pure policies governing playlist Drive sync snapshots and deletion tombstones.
 */

/**
 * Returns playlist keys that have an un-synced ('queued' or 'processing') deletion
 * record in `syncOutbox`. Completed ('done') deletion records have already been
 * flushed to Drive and must not shadow a recreated playlist.
 */
export function activeDeletedPlaylistKeys(syncOutbox = []) {
  const keys = new Set();
  for (const op of syncOutbox || []) {
    if (op?.entityType === 'playlist-delete' && op?.entityKey && op.status !== 'done') {
      keys.add(op.entityKey);
    }
  }
  return keys;
}

const samePlaylist = (one, other) => one.name === other.name && one.songs.size === other.songs.size && [...one.songs].every(key => other.songs.has(key));

/**
 * Playlists changed on two devices. `base` is what this device and the account last agreed on, so a song missing on one
 * side was either taken out there or never known there. Without a base nothing is taken out.
 * A playlist deleted on one device and changed on another since stays, with all its songs, whichever of them saves first.
 * `sent` was here and is on its way to the account, or arrived there with the answer lost: what is in it and not here
 * any more was taken out here.
 */
export function mergePlaylists(base, local, remote, sent) {
  const index = list => new Map((list || []).filter(item => item?.playlistKey && Array.isArray(item.songKeys)).map(item => [item.playlistKey, { ...item, songs: new Set(item.songKeys) }]));
  const known = index(base), here = index(local), there = index(remote), told = index(sent);
  const merged = [];
  for (const playlistKey of new Set([...there.keys(), ...here.keys()])) {
    const before = known.get(playlistKey), mine = here.get(playlistKey), theirs = there.get(playlistKey);
    const wasHere = key => Boolean(before?.songs.has(key) || told.get(playlistKey)?.songs.has(key));
    if (!mine && told.has(playlistKey) && theirs.songKeys.every(wasHere)) continue; // deleted here
    if (before && !(mine && theirs)) {
      const left = mine || theirs;
      if (samePlaylist(left, before)) continue;
      const { songs: _all, ...whole } = left;
      merged.push(whole);
      continue;
    }
    const added = mine ? mine.songKeys.filter(key => !theirs?.songs.has(key) && !before?.songs.has(key)) : [];
    const { songs: _songs, ...playlist } = theirs || mine;
    merged.push({
      ...playlist,
      name: mine && before && mine.name !== before.name ? mine.name : playlist.name,
      songKeys: [...(theirs ? theirs.songKeys.filter(key => !mine || mine.songs.has(key) || !wasHere(key)) : []), ...added],
    });
  }
  return merged;
}

/**
 * Builds the canonical Drive playlist index snapshot, preserving intentionally
 * empty playlists while excluding explicitly excluded or pending-delete keys.
 */
export function buildDrivePlaylistSnapshot(
  playlistsRaw = [],
  links = [],
  { excludePlaylistKeys = [], activeDeletedKeys = [] } = {},
) {
  const excluded = new Set(excludePlaylistKeys);
  for (const key of activeDeletedKeys) {
    if (key) excluded.add(key);
  }

  const linksByPlaylist = new Map();
  for (const link of links || []) {
    if (!link?.playlistKey || !link?.songKey || excluded.has(link.playlistKey)) continue;
    if (!linksByPlaylist.has(link.playlistKey)) linksByPlaylist.set(link.playlistKey, []);
    linksByPlaylist.get(link.playlistKey).push(link.songKey);
  }

  return (playlistsRaw || [])
    .filter(playlist => playlist?.playlistKey && String(playlist.name || '').trim() && !excluded.has(playlist.playlistKey))
    .map(playlist => ({
      playlistKey: playlist.playlistKey,
      name: String(playlist.name).trim(),
      source: playlist.source || 'sisic',
      songKeys: [...new Set(linksByPlaylist.get(playlist.playlistKey) || [])],
      updatedAt: playlist.updatedAt || new Date().toISOString(),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}
