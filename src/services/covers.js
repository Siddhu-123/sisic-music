import { createDrivePack } from './drivePack.js';

// Real album covers for the whole library, matched once by the Mac (`mac-app/covers_backfill.py`):
// { songs: { <driveFileId>: '<Deezer image id>' } }.
export const COVERS_FILENAME = 'sisic-covers.json';
const coversPack = createDrivePack({ filename: COVERS_FILENAME, stateKey: 'coversPack', part: 'cover' });

export function coverUrl(imageId, size = 500) {
  return /^[0-9a-f]{32}$/.test(String(imageId || '')) ? `https://cdn-images.dzcdn.net/images/cover/${imageId}/${size}x${size}-000000-80-0-0.jpg` : '';
}

export const packCoverFor = (song, songs = coversPack.get()?.songs) => coverUrl(songs?.[song?.driveFileId]);
export const usePackCover = song => packCoverFor(song, coversPack.useSongs());
export const setCoversPack = coversPack.set;
export const loadCachedCovers = coversPack.loadCached;
export const syncCoversFromDrive = options => coversPack.syncFromDrive(options);
