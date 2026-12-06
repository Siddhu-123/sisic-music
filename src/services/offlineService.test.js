import test from 'node:test';
import assert from 'node:assert/strict';
import { selectOfflineEvictions, isOffline, getOfflinePlaybackUrl, removeOffline, offlineAudioUrl, OFFLINE_AUDIO_CACHE, subscribeOffline } from './offlineService.js';

function storage() {
  const stores = new Map();
  return { async open(name) {
    if (!stores.has(name)) {
      const entries = new Map();
      stores.set(name, {
        async match(key) { return entries.get(String(key))?.clone(); },
        async put(key, response) { entries.set(String(key), response.clone()); },
        async delete(key) { return entries.delete(String(key)); },
        async keys() { return [...entries.keys()]; },
      });
    }
    return stores.get(name);
  } };
}

test('eviction uses last playback and removes only enough songs to fit', () => {
  const entries = [
    { driveFileId: 'a', bytes: 4, savedAt: 1, lastPlayedAt: 9 },
    { driveFileId: 'b', bytes: 3, savedAt: 2, lastPlayedAt: 3 },
    { driveFileId: 'c', bytes: 2, savedAt: 4, lastPlayedAt: 5 },
  ];
  assert.deepEqual(selectOfflineEvictions(entries, 4, 10).map(x => x.driveFileId), ['b']);
  assert.deepEqual(selectOfflineEvictions(entries, 6, 10).map(x => x.driveFileId), ['b', 'c']);
  assert.deepEqual(selectOfflineEvictions(entries, 1, 10), []);
});

test('offline lookup touches playback time and removal updates subscribers', async () => {
  const previous = globalThis.caches;
  globalThis.caches = storage();
  try {
    const song = { songKey: 'track', driveFileId: 'file /1' };
    const url = offlineAudioUrl(song.driveFileId);
    const audio = await caches.open(OFFLINE_AUDIO_CACHE);
    const metadata = await caches.open('sisic-offline-metadata-v1');
    await audio.put(url, new Response('abc', { headers: { 'Content-Type': 'audio/mpeg' } }));
    const key = 'http://localhost/offline-metadata/file%20%2F1';
    await metadata.put(key, new Response(JSON.stringify({ songKey: 'track', driveFileId: song.driveFileId, bytes: 3, savedAt: 1, lastPlayedAt: 1 })));
    let changes = 0;
    const unsubscribe = subscribeOffline(() => changes++);
    assert.equal(await isOffline(song), true);
    assert.equal(await getOfflinePlaybackUrl(song), url);
    assert.ok((await (await metadata.match(key)).json()).lastPlayedAt > 1);
    await removeOffline(song);
    assert.equal(await isOffline(song), false);
    assert.equal(await getOfflinePlaybackUrl(song), null);
    assert.equal(changes, 1);
    unsubscribe();
  } finally {
    globalThis.caches = previous;
  }
});
