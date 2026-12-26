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

let listRead = null; // once a session: the file changes when the Mac adds songs
/** The groove of a song as roughness 0–15, PLACES to a turn, or null when it has none. */
export async function readGroovePicture(fileId, seconds) {
  if (!fileId || typeof DecompressionStream !== 'function') return null;
  const fits = picture => Math.abs((picture.length / (seconds * PLACES * 0.75)) - 1) < 0.1; // 45 turns a minute
  const kept = (await db.metadata.get(pictureKey(fileId)))?.value;
  if (kept) return unpackPicture(kept);
  if (!driveService.isAuthenticated) return null;
  listRead ||= readList().catch(error => { listRead = null; throw error; });
  const pack = await listRead, place = pack && findPicture(pack.list, fileId);
  if (!place) return null;
  const bytes = await readRange(pack.fileId, place.from, place.to), picture = await unpackPicture(bytes).catch(() => null);
  if (!picture || !fits(picture)) { listRead = null; return null; } // the file was replaced meanwhile; the next song reads the new list
  await db.metadata.put({ key: pictureKey(fileId), value: bytes });
  return picture;
}
