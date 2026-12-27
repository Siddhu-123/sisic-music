import { useSyncExternalStore } from 'react';
import { db } from '../db.js';

/**
 * One whole-library JSON file on Drive ({ songs: { <driveFileId or songKey>: entry } }), written by a Mac script.
 * Downloaded only when the Drive file changes, kept in IndexedDB, read from memory afterwards.
 * `part`: the name under which newSongsPack carries the same thing for songs added since.
 */
export function createDrivePack({ filename, stateKey, part }) {
  let pack = null;
  let shown = null; // the file plus the songs added since
  const listeners = new Set();
  const show = () => {
    const added = part ? Object.entries(newSongsPack.get()?.songs || {}).filter(([, song]) => song[part]).map(([id, song]) => [id, song[part]]) : [];
    shown = pack && added.length ? { ...pack, songs: { ...Object.fromEntries(added), ...pack.songs } } : pack;
    listeners.forEach(listener => listener());
  };
  const set = next => { pack = next?.songs ? next : null; show(); };
  const subscribe = listener => { listeners.add(listener); return () => listeners.delete(listener); };
  const getSnapshot = () => shown;
  if (part) newSongsPack.subscribe(show);

  const loadCached = async () => {
    if (pack) return shown;
    const cached = (await db.metadata.get(stateKey))?.value;
    if (cached?.songs) set(cached);
    return shown;
  };

  return {
    filename,
    set,
    get: getSnapshot,
    subscribe,
    useSongs: () => useSyncExternalStore(subscribe, getSnapshot, getSnapshot)?.songs,
    loadCached,
    /** Returns true when a new copy was downloaded. */
    async syncFromDrive({ driveService, folderId }) {
      if (!folderId) return false;
      await loadCached();
      const file = await driveService.findJsonIndexFile(folderId, filename, { forceRefresh: true });
      if (!file) return false;
      if (pack?.fileId === file.id && pack.modifiedTime === file.modifiedTime) return false;
      const body = await driveService.readJsonFile(file.id, filename);
      if (!body?.songs || typeof body.songs !== 'object') throw new Error(`Drive ${filename} has no songs map.`);
      const next = { fileId: file.id, modifiedTime: file.modifiedTime, songs: body.songs };
      await db.metadata.put({ key: stateKey, value: next });
      set(next);
      return true;
    },
  };
}

/**
 * What the Mac worked out for songs added since the whole-library files were last sent, so one new song costs a few KB
 * and not a new copy of every file: { songs: { <driveFileId>: { lyrics, cover, bestPart, style } } }.
 */
export const newSongsPack = createDrivePack({ filename: 'sisic-new-songs.json', stateKey: 'newSongsPack' });

export const entryForSong = (songs, song) => (song && songs ? songs[song.driveFileId] || songs[song.songKey] || null : null);
