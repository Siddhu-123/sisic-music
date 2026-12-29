import { db } from '../db.js';
import { PLACES } from '../vinyl/disc.js';
import { driveService } from './GoogleDriveService.js';

// Every song's groove, drawn once on the Mac (mac-app/build_groove_pack.py) into one file on Drive. A device reads
// the list at the front of it (about 25 KB, once) and then only the 2 KB of a song that is on the record.
export const GROOVES_FILENAME = 'sisic-grooves.bin';
const DRIVE_FOLDER_ID = import.meta.env?.VITE_DRIVE_FOLDER_ID?.trim() || '';
const STATE_KEY = 'groovePictures';
const ENTRY = 6, FIRST_READ = 32 * 1024;
const pictureKey = fileId => `groove:${fileId}`;

export function shortCode(text) {
  let value = 2166136261;
  for (let i = 0; i < text.length; i += 1) value = Math.imul(value ^ text.charCodeAt(i), 16777619) >>> 0;
  return value;
}

/** Where one song's picture lies in the file: { from, to }, or null. */
export function findPicture(list, fileId) {
  const view = new DataView(list.buffer, list.byteOffset, list.length), code = shortCode(fileId);
  let from = 8 + list.length;
  for (let at = 0; at < list.length; at += ENTRY) {
    const length = view.getUint16(at + 4, true);
    if (view.getUint32(at, true) === code) return { from, to: from + length };
    from += length;
  }
  return null;
}

export async function unpackPicture(bytes) {
  const packed = new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer());
  const places = new Uint8Array(packed.length * 2);
  packed.forEach((pair, i) => { places[i * 2] = pair & 15; places[(i * 2) + 1] = pair >> 4; });
  return places;
}

async function readRange(fileId, from, to) {
  const response = await driveService.authorizedFetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true`, { headers: { Range: `bytes=${from}-${to - 1}` } }, 'Groove picture');
  if (response.status !== 206) { response.body?.cancel(); throw new Error(`Groove picture failed: ${response.status}`); } // never the whole file
  return new Uint8Array(await response.arrayBuffer());
}

async function readList() {
  const kept = (await db.metadata.get(STATE_KEY))?.value;
  const file = await driveService.findJsonIndexFile(DRIVE_FOLDER_ID, GROOVES_FILENAME, { forceRefresh: true });
  if (!file) return null;
  if (kept?.fileId === file.id && kept.modifiedTime === file.modifiedTime) return kept;
  let head = await readRange(file.id, 0, FIRST_READ);
  const view = new DataView(head.buffer);
  if (view.getUint32(0) !== 0x53475231) throw new Error('Not a groove file.'); // "SGR1"
  const end = 8 + (view.getUint32(4, true) * ENTRY);
  if (end > head.length) head = await readRange(file.id, 0, end);
  const value = { fileId: file.id, modifiedTime: file.modifiedTime, list: head.slice(8, end) };
  await db.metadata.put({ key: STATE_KEY, value });
  return value;
}

let listRead = null, listReadAt = 0; // once a session: the file changes when the Mac adds songs
const LIST_AGE = 10 * 60 * 1000;
const reads = new Map(); // the last few, so the next song's groove is there before its record is
/** The groove of a song as roughness 0–15, PLACES to a turn, or null when it has none. Ask ahead: it needs no sound. */
export function readGroovePicture(fileId) {
  if (!fileId || typeof DecompressionStream !== 'function') return Promise.resolve(null);
  if (!reads.has(fileId)) {
    const read = readPicture(fileId);
    reads.set(fileId, read);
    if (reads.size > 8) reads.delete(reads.keys().next().value);
    read.catch(() => null).then(picture => { if (!picture && reads.get(fileId) === read) reads.delete(fileId); });
  }
  return reads.get(fileId);
}
/** Whether a picture is as long as the song it is for. */
export const fitsSong = (picture, seconds) => Math.abs((picture.length / (seconds * PLACES * 0.75)) - 1) < 0.1; // 45 turns a minute
/** For a picture that turned out to be another song's: the file was replaced since its list was read. */
export async function forgetGroovePicture(fileId) {
  listRead = null;
  reads.delete(fileId);
  await db.metadata.bulkDelete([pictureKey(fileId), STATE_KEY]);
}

const versionOf = list => `${list.fileId} ${list.modifiedTime}`;

const drawnFrom = new WeakMap(); // the version of the file each picture came from

/** For a page he comes back to: the song's picture if the file was made again since the one that is `shown`, else null. */
export async function newerGroovePicture(fileId, shown) {
  if (!fileId || !listRead || !driveService.isAuthenticated) return null;
  let list;
  if (Date.now() - listReadAt < LIST_AGE) list = await listRead;
  else {
    listReadAt = Date.now();
    list = await readList();
    if (list) listRead = Promise.resolve(list);
  }
  if (!list || (shown && drawnFrom.get(shown) === versionOf(list))) return null;
  reads.delete(fileId);
  const picture = await readGroovePicture(fileId);
  return picture && shown && drawnFrom.get(picture) === drawnFrom.get(shown) ? null : picture;
}

/** A picture is kept with the version of the file it came from, so one that was drawn again is read again. */
async function readPicture(fileId) {
  const kept = (await db.metadata.get(pictureKey(fileId)))?.value;
  const last = kept?.bytes || kept; // it was kept bare before
  const from = (picture, version) => { if (picture) drawnFrom.set(picture, version); return picture; };
  const own = async () => last ? from(await unpackPicture(last), kept.pack || '') : null;
  if (!driveService.isAuthenticated) return own();
  // The list kept on the device answers at once, and the file's present one, asked for once a session, puts it right
  // for the next time. Only a song the kept one does not place waits for that.
  if (!listRead) listReadAt = Date.now();
  const present = listRead ||= readList().catch(error => { listRead = null; throw error; });
  const known = (await db.metadata.get(STATE_KEY))?.value;
  if (known) present.then(list => { if (list && versionOf(list) !== versionOf(known)) reads.delete(fileId); }, () => {});
  try {
    for (const pack of [known, present]) {
      const list = await pack, place = list && findPicture(list.list, fileId);
      if (!place) continue;
      if (kept?.pack === versionOf(list)) return own();
      const bytes = await readRange(list.fileId, place.from, place.to), picture = await unpackPicture(bytes).catch(() => null);
      if (!picture) continue; // the file was replaced meanwhile
      await db.metadata.put({ key: pictureKey(fileId), value: { pack: versionOf(list), bytes } });
      return from(picture, versionOf(list));
    }
  } catch (error) { if (!last) throw error; }
  return own();
}
