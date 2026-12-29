// The library index is 14 MB of JSON. Drive says with one small answer whether it has changed, so an unchanged
// one is read from here instead. Copies are kept packed (about a seventh of the size), on disk and in memory.
import { forAccount } from './accountStore.js';

const CACHE = 'sisic-index-copies-v1';
const copyUrl = fileId => new URL(`./index-copy/${encodeURIComponent(fileId)}`, globalThis.location?.href || 'http://localhost/').href;
const openCache = async () => (typeof caches === 'undefined' ? null : caches.open(forAccount(CACHE)).catch(() => null));

/** Text to a small Blob. Returns null where the browser cannot pack. */
export async function packText(text) {
  if (typeof CompressionStream !== 'function') return null;
  return new Response(new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'))).blob();
}
export const unpackText = blob => new Response(blob.stream().pipeThrough(new DecompressionStream('gzip'))).text();

export async function keepIndexCopy(fileId, version, packed) {
  if (!packed || !version) return;
  const cache = await openCache();
  await cache?.put(copyUrl(fileId), new Response(packed, { headers: { 'X-Index-Version': String(version) } })).catch(() => {}); // a full disk only costs the saving
}

/** The packed copy, only when it is exactly this version. */
export async function readIndexCopy(fileId, version) {
  const cache = await openCache();
  const kept = await cache?.match(copyUrl(fileId)).catch(() => null);
  return kept && kept.headers.get('X-Index-Version') === String(version) ? kept.blob() : null;
}

export const clearIndexCopies = async () => { if (typeof caches !== 'undefined') await caches.delete(forAccount(CACHE)).catch(() => {}); };
