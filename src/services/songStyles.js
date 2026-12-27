import { createDrivePack } from './drivePack.js';

// What every song measurably is, worked out from its audio and lyrics by `mac-app/build_style_pack.py`:
// { songs: { <driveFileId>: [[styles], [feel], language, [x, y, z]] } }. The last is its place in the Galaxy (galaxyMap.js).
const stylesPack = createDrivePack({ filename: 'sisic-styles.json', stateKey: 'stylesPack', part: 'style' });

export const setStylesPack = stylesPack.set;
export const useStyles = stylesPack.useSongs;
export const loadCachedStyles = stylesPack.loadCached;
export const syncStylesFromDrive = options => stylesPack.syncFromDrive(options);

/** The same list until the pack has something for it, so nothing downstream recomputes for no reason. */
export function withStyles(songs, styles) {
  if (!styles || !songs?.length) return songs;
  return songs.map(song => {
    const entry = song.driveFileId && styles[song.driveFileId];
    return Array.isArray(entry) ? { ...song, styles: entry[0] || [], feel: entry[1] || [], language: entry[2] || '', place: entry[3] } : song;
  });
}
