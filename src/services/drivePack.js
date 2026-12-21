import { useSyncExternalStore } from 'react';
import { db } from '../db.js';

/**
 * One whole-library JSON file on Drive ({ songs: { <driveFileId or songKey>: entry } }), written by a Mac script.
 * Downloaded only when the Drive file changes, kept in IndexedDB, read from memory afterwards.
 */
export function createDrivePack({ filename, stateKey }) {
  let pack = null;
  const listeners = new Set();
  const set = next => { pack = next?.songs ? next : null; listeners.forEach(listener => listener()); };
  const subscribe = listener => { listeners.add(listener); return () => listeners.delete(listener); };
  const getSnapshot = () => pack;

  const loadCached = async () => {
    if (pack) return pack;
    const cached = (await db.metadata.get(stateKey))?.value;
    if (cached?.songs) set(cached);
    return pack;
  };

  return {
    filename,
    set,
    get: getSnapshot,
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

export const entryForSong = (songs, song) => (song && songs ? songs[song.driveFileId] || songs[song.songKey] || null : null);
