import process from 'node:process';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cancelOffline,
  computeEffectiveOfflineBudget,
  flushOfflineOutbox,
  getOfflinePlaybackUrl,
  getOfflineState,
  getOfflineStorageSummary,
  isOffline,
  offlineAudioUrl,
  OFFLINE_AUDIO_CACHE,
  offlineStatusDetails,
  removeOffline,
  retryOffline,
  saveOffline,
  selectOfflineEvictions,
  setActiveOfflineSong,
  subscribeOffline,
} from './offlineService.js';

function storage({ failAudioPut = null, failMetaPut = null } = {}) {
  const stores = new Map();
  return {
    async open(name) {
      if (!stores.has(name)) {
        const entries = new Map();
        stores.set(name, {
          async match(key) { return entries.get(String(key))?.clone(); },
          async put(key, response) {
            if (name === OFFLINE_AUDIO_CACHE && failAudioPut) {
              const err = failAudioPut(String(key), entries);
              if (err) throw err;
            }
            if (name === 'sisic-offline-metadata-v1' && failMetaPut) {
              const err = failMetaPut(String(key), response, entries);
              if (err) throw err;
            }
            entries.set(String(key), response.clone());
          },
          async delete(key) { return entries.delete(String(key)); },
          async keys() { return [...entries.keys()]; },
        });
      }
      return stores.get(name);
    },
  };
}

function makeStreamResponse(chunks, headers = {}, status = 200) {
  let index = 0;
  const body = {
    getReader() {
      return {
        async read() {
          if (index >= chunks.length) return { done: true, value: undefined };
          const value = chunks[index++];
          return { done: false, value };
        },
        async cancel() {},
      };
    },
  };
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(headers),
    body,
    async blob() {
      return new Blob(chunks, { type: headers['Content-Type'] || 'audio/mpeg' });
    },
  };
}

test('eviction uses last playback, removes only enough songs, and never evicts protected songs', () => {
  const entries = [
    { driveFileId: 'a', bytes: 4, savedAt: 1, lastPlayedAt: 9 },
    { driveFileId: 'b', bytes: 3, savedAt: 2, lastPlayedAt: 3 },
    { driveFileId: 'c', bytes: 2, savedAt: 4, lastPlayedAt: 5 },
  ];
  assert.deepEqual(selectOfflineEvictions(entries, 4, 10).map(x => x.driveFileId), ['b']);
  assert.deepEqual(selectOfflineEvictions(entries, 6, 10).map(x => x.driveFileId), ['b', 'c']);
  assert.deepEqual(selectOfflineEvictions(entries, 1, 10), []);
  // Protected currently-playing 'b' (oldest) must be skipped so 'c' is evicted instead.
  assert.deepEqual(
    selectOfflineEvictions(entries, 3, 10, { protectedFileIds: ['b'] }).map(x => x.driveFileId),
    ['c'],
  );
});

test('offline lookup validates audio response, touches playback time, and rejects broken copies', async () => {
  const previous = globalThis.caches;
  globalThis.caches = storage();
  try {
    const song = { songKey: 'track', driveFileId: 'file /1' };
    const url = offlineAudioUrl(song.driveFileId);
    const audio = await caches.open(OFFLINE_AUDIO_CACHE);
    const metadata = await caches.open('sisic-offline-metadata-v1');
    await audio.put(url, new Response('abc', { headers: { 'Content-Type': 'audio/mpeg', 'Content-Length': '3' } }));
    const key = 'http://localhost/offline-metadata/file%20%2F1';
    await metadata.put(key, new Response(JSON.stringify({ songKey: 'track', driveFileId: song.driveFileId, bytes: 3, savedAt: 1, lastPlayedAt: 1, complete: true })));
    let changes = 0;
    const unsubscribe = subscribeOffline(() => changes++);
    assert.equal(await isOffline(song), true);
    assert.equal(await getOfflinePlaybackUrl(song), url);
    assert.ok((await (await metadata.match(key)).json()).lastPlayedAt > 1);
    await removeOffline(song);
    assert.equal(await isOffline(song), false);
    assert.equal(await getOfflinePlaybackUrl(song), null);
    assert.equal(changes, 1);

    // Truncated / incomplete copy must be rejected and cleaned up.
    await audio.put(url, new Response('ab', { headers: { 'Content-Type': 'audio/mpeg', 'Content-Length': '10' } }));
    await metadata.put(key, new Response(JSON.stringify({ songKey: 'track', driveFileId: song.driveFileId, bytes: 10, savedAt: 1, lastPlayedAt: 1, complete: false })));
    assert.equal(await isOffline(song), false);
    assert.equal(await audio.match(url), undefined);
    assert.equal(await metadata.match(key), undefined);
    unsubscribe();
  } finally {
    globalThis.caches = previous;
  }
});

test('computeEffectiveOfflineBudget clamps to smaller iPhone Safari quota and reserves headroom', () => {
  const mb = 1024 * 1024;
  // 500 MB device quota, 150 MB total usage (50 MB offline + 100 MB other IndexedDB/shell)
  // Reserve = min(32 MB, 50 MB) = 32 MB -> cap = 500 - 32 - 100 = 368 MB
  const effective = computeEffectiveOfflineBudget({
    budget: 2048 * mb,
    estimate: { quota: 500 * mb, usage: 150 * mb },
    offlineBytes: 50 * mb,
  });
  assert.equal(effective, 368 * mb);
  // Desktop large quota stays capped at 2 GB budget.
  assert.equal(
    computeEffectiveOfflineBudget({
      budget: 2048 * mb,
      estimate: { quota: 50000 * mb, usage: 500 * mb },
      offlineBytes: 100 * mb,
    }),
    2048 * mb,
  );
});

test('saveOffline streams with progress, deduplicates concurrent saves, and cleans up on abort or truncated download', async () => {
  const prevCaches = globalThis.caches;
  const prevFetch = globalThis.fetch;
  globalThis.caches = storage();
  try {
    const song = { songKey: 'k1', driveFileId: 'd1', size: 6 };
    let fetchCount = 0;
    const progressEvents = [];
    globalThis.fetch = async () => {
      fetchCount += 1;
      return makeStreamResponse(
        [new Uint8Array([1, 2]), new Uint8Array([3, 4, 5, 6])],
        { 'Content-Type': 'audio/mpeg', 'Content-Length': '6' },
      );
    };
    const p1 = saveOffline(song, {
      streamUrl: 'https://example.test/stream/d1',
      onProgress: info => progressEvents.push(info),
    });
    const p2 = saveOffline(song, { streamUrl: 'https://example.test/stream/d1' });
    await Promise.all([p1, p2]);
    assert.equal(fetchCount, 1);
    assert.equal(progressEvents.at(-1).loaded, 6);
    assert.equal(progressEvents.at(-1).total, 6);
    assert.equal(getOfflineState(song).status, 'saved');
    assert.equal(await isOffline(song), true);

    // Truncated stream leaves no cached copy and moves to failed state until retried.
    const song2 = { songKey: 'k2', driveFileId: 'd2' };
    globalThis.fetch = async () => makeStreamResponse(
      [new Uint8Array([1, 2])],
      { 'Content-Type': 'audio/mpeg', 'Content-Length': '10' },
    );
    await assert.rejects(saveOffline(song2, { streamUrl: 'https://example.test/stream/d2' }), /incomplete/i);
    assert.equal(getOfflineState(song2).status, 'failed');
    assert.equal(await isOffline(song2), false);

    globalThis.fetch = async () => makeStreamResponse(
      [new Uint8Array(10)],
      { 'Content-Type': 'audio/mpeg', 'Content-Length': '10' },
    );
    await retryOffline(song2, { streamUrl: 'https://example.test/stream/d2' });
    assert.equal(getOfflineState(song2).status, 'saved');

    // User cancellation via cancelOffline leaves no broken copy and returns to idle.
    const song3 = { songKey: 'k3', driveFileId: 'd3' };
    globalThis.fetch = async (_url, { signal }) => {
      let readCount = 0;
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'Content-Type': 'audio/mpeg', 'Content-Length': '10' }),
        body: {
          getReader() {
            return {
              async read() {
                if (readCount++ === 0) return { done: false, value: new Uint8Array([1, 2]) };
                await new Promise((_, reject) => {
                  signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
                });
                return { done: true, value: undefined };
              },
              async cancel() {},
            };
          },
        },
      };
    };
    const cancelPromise = saveOffline(song3, { streamUrl: 'https://example.test/stream/d3' });
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(getOfflineState(song3).status, 'saving');
    assert.equal(cancelOffline(song3), true);
    await assert.rejects(cancelPromise, err => err.name === 'AbortError');
    assert.equal(getOfflineState(song3).status, 'idle');
    assert.equal(await isOffline(song3), false);
  } finally {
    globalThis.caches = prevCaches;
    globalThis.fetch = prevFetch;
  }
});

test('saveOffline never evicts currently playing song and handles QuotaExceededError by evicting or cleaning up', async () => {
  const prevCaches = globalThis.caches;
  const prevFetch = globalThis.fetch;
  const prevNavigator = globalThis.navigator;
  let putAttempts = 0;
  let failPut = false;
  globalThis.caches = storage({
    failAudioPut: () => {
      putAttempts += 1;
      if (failPut && putAttempts === 1) {
        return Object.assign(new Error('Quota exceeded'), { name: 'QuotaExceededError' });
      }
      return null;
    },
  });
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      storage: {
        estimate: async () => ({ quota: 12, usage: 10 }),
        persist: async () => true,
        persisted: async () => false,
      },
    },
  });

  try {
    const playing = { songKey: 'playing', driveFileId: 'playing-id' };
    const oldTrack = { songKey: 'old', driveFileId: 'old-id' };
    const newTrack = { songKey: 'new', driveFileId: 'new-id' };
    const audio = await caches.open(OFFLINE_AUDIO_CACHE);
    const metadata = await caches.open('sisic-offline-metadata-v1');

    // Seed playing (oldest) and oldTrack (newer) totalling 10 bytes inside 12-byte quota.
    await audio.put(offlineAudioUrl(playing.driveFileId), new Response(new Uint8Array(6), { headers: { 'Content-Type': 'audio/mpeg', 'Content-Length': '6' } }));
    await metadata.put('http://localhost/offline-metadata/playing-id', new Response(JSON.stringify({ songKey: 'playing', driveFileId: 'playing-id', bytes: 6, savedAt: 1, lastPlayedAt: 1, complete: true })));
    await audio.put(offlineAudioUrl(oldTrack.driveFileId), new Response(new Uint8Array(4), { headers: { 'Content-Type': 'audio/mpeg', 'Content-Length': '4' } }));
    await metadata.put('http://localhost/offline-metadata/old-id', new Response(JSON.stringify({ songKey: 'old', driveFileId: 'old-id', bytes: 4, savedAt: 2, lastPlayedAt: 5, complete: true })));

    setActiveOfflineSong(playing);
    globalThis.fetch = async () => makeStreamResponse(
      [new Uint8Array(4)],
      { 'Content-Type': 'audio/mpeg', 'Content-Length': '4' },
    );

    await saveOffline(newTrack, { streamUrl: 'https://example.test/stream/new-id' });
    assert.equal(await isOffline(playing), true);
    assert.equal(await isOffline(oldTrack), false);
    assert.equal(await isOffline(newTrack), true);

    // Trying to save 8 bytes when 6-byte playing track is protected must fail WITHOUT evicting newTrack!
    const huge = { songKey: 'huge', driveFileId: 'huge-id' };
    globalThis.fetch = async () => makeStreamResponse(
      [new Uint8Array(8)],
      { 'Content-Type': 'audio/mpeg', 'Content-Length': '8' },
    );
    await assert.rejects(
      saveOffline(huge, { streamUrl: 'https://example.test/stream/huge-id' }),
      /currently playing/i,
    );
    assert.equal(await isOffline(newTrack), true);
    assert.equal(await isOffline(playing), true);

    // Simulate QuotaExceededError on first audio.put: evicts remaining non-playing song and succeeds on retry.
    const another = { songKey: 'another', driveFileId: 'another-id' };
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        storage: {
          estimate: async () => ({ quota: 100, usage: 10 }),
          persist: async () => true,
          persisted: async () => true,
        },
      },
    });
    putAttempts = 0;
    failPut = true;
    globalThis.fetch = async () => makeStreamResponse(
      [new Uint8Array(5)],
      { 'Content-Type': 'audio/mpeg', 'Content-Length': '5' },
    );
    await saveOffline(another, { streamUrl: 'https://example.test/stream/another-id' });
    assert.equal(await isOffline(another), true);
    assert.equal(await isOffline(newTrack), false);
    assert.equal(await isOffline(playing), true);

    const summary = await getOfflineStorageSummary();
    assert.equal(summary.songCount, 2);
    assert.equal(summary.offlineBytes, 11);
    assert.equal(summary.budget, 100);
  } finally {
    setActiveOfflineSong(null);
    globalThis.caches = prevCaches;
    globalThis.fetch = prevFetch;
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: prevNavigator });
  }
});

test('offlineStatusDetails formats saving progress, saved size, and failed retry labels', () => {
  assert.deepEqual(offlineStatusDetails({ status: 'idle' }), {
    status: 'idle', actionLabel: 'Save offline', badgeText: '', badgeTitle: '', busy: false, failed: false,
  });
  const saving = offlineStatusDetails({ status: 'saving', loaded: 512, total: 1024, progress: 50 });
  assert.equal(saving.actionLabel, 'Saving 50%');
  assert.equal(saving.busy, true);
  assert.match(saving.badgeTitle, /512 B \/ 1 KB/);
  const saved = offlineStatusDetails({ status: 'saved', bytes: 2048 });
  assert.equal(saved.actionLabel, 'Remove offline');
  assert.equal(saved.badgeText, 'Available offline');
  assert.match(saved.badgeTitle, /2 KB/);
  const failed = offlineStatusDetails({ status: 'failed', error: 'Quota full' });
  assert.equal(failed.actionLabel, 'Try offline again');
  assert.equal(failed.failed, true);
  assert.equal(failed.badgeTitle, 'Quota full');
});

test('flushOfflineOutbox defers offline, batches playback/imports/playlists, and stops on 401', async t => {
  process.env.VITE_USER_DATA_IN_DRIVE = '1';
  t.after(() => { delete process.env.VITE_USER_DATA_IN_DRIVE; });
  const outbox = [
    { opId: '1', entityType: 'playback-event', entityKey: 'e1', payload: { id: 'e1' }, status: 'queued', createdAt: '2026-01-01T00:00:01Z' },
    { opId: '2', entityType: 'playback-event', entityKey: 'e2', payload: { id: 'e2' }, status: 'queued', createdAt: '2026-01-01T00:00:02Z' },
    { opId: '3', entityType: 'song', entityKey: 's1', payload: { track: 'A' }, status: 'queued', createdAt: '2026-01-01T00:00:03Z' },
    { opId: '4', entityType: 'song', entityKey: 's2', payload: { track: 'B' }, status: 'queued', createdAt: '2026-01-01T00:00:04Z' },
    { opId: '5', entityType: 'playlist-index', entityKey: 'playlists', payload: {}, status: 'queued', createdAt: '2026-01-01T00:00:05Z' },
    { opId: '6', entityType: 'playlist-index', entityKey: 'playlists', payload: {}, status: 'queued', createdAt: '2026-01-01T00:00:06Z' },
  ];

  // Offline defers immediately without any Drive calls.
  let submitCalls = 0;
  const deferred = await flushOfflineOutbox({
    syncOutbox: outbox,
    isOnline: false,
    isAuthenticated: true,
    driveAuthenticated: true,
    driveFolderId: 'folder',
    playbackLogSyncer: { submit: async () => { submitCalls += 1; } },
  });
  assert.equal(deferred.deferred, true);
  assert.equal(submitCalls, 0);

  // Online batches 2 playback events -> 1 submit, 2 songs -> 1 mutateJsonIndex, 2 playlist-index -> 1 writePlaylistIndex.
  let mutateCalls = 0;
  let playlistWrites = 0;
  const updated = new Map();
  const result = await flushOfflineOutbox({
    syncOutbox: outbox,
    isOnline: true,
    isAuthenticated: true,
    driveAuthenticated: true,
    driveFolderId: 'folder',
    isSyncRetryReady: () => true,
    syncRetryDelayMs: () => 30_000,
    claimSyncOutbox: async opId => ({ ...outbox.find(o => o.opId === opId), claimId: `c-${opId}` }),
    updateSyncOutbox: async (opId, patch) => { updated.set(opId, patch); },
    updateSongPipelineStatus: async () => {},
    playbackLogSyncer: {
      submit: async events => {
        submitCalls += 1;
        assert.equal(events.length, 2);
      },
    },
    driveService: {
      isAuthenticated: true,
      mutateJsonIndex: async (_folder, _file, _key, _def, mutator) => {
        mutateCalls += 1;
        const rows = mutator([]);
        assert.equal(rows.length, 2);
      },
      writePlaylistIndex: async () => { playlistWrites += 1; },
    },
    getPlaylistSnapshotForDrive: async () => [],
  });
  assert.equal(result.flushed, 6);
  assert.equal(submitCalls, 1);
  assert.equal(mutateCalls, 1);
  assert.equal(playlistWrites, 1);
  for (const op of outbox) {
    assert.equal(updated.get(op.opId).status, 'done');
  }

  // Auth 401 stops early before sending later batches.
  let importAttempted = false;
  const authStop = await flushOfflineOutbox({
    syncOutbox: outbox,
    isOnline: true,
    isAuthenticated: true,
    driveAuthenticated: true,
    driveFolderId: 'folder',
    isSyncRetryReady: () => true,
    syncRetryDelayMs: () => 30_000,
    claimSyncOutbox: async opId => ({ ...outbox.find(o => o.opId === opId), claimId: `c-${opId}` }),
    updateSyncOutbox: async () => {},
    playbackLogSyncer: {
      submit: async () => { throw Object.assign(new Error('Unauthorized'), { status: 401 }); },
    },
    driveService: {
      isAuthenticated: true,
      mutateJsonIndex: async () => { importAttempted = true; },
    },
  });
  assert.equal(authStop.stoppedEarly, true);
  assert.equal(importAttempted, false);
});

test('isOffline serializes with saveOffline so checking between audio write and final metadata write does not delete the audio', async () => {
  const prevCaches = globalThis.caches;
  const prevFetch = globalThis.fetch;
  let releaseFinalMeta;
  const finalMetaBlocked = new Promise(resolve => { releaseFinalMeta = resolve; });
  let notifyFinalMetaReached;
  const finalMetaReached = new Promise(resolve => { notifyFinalMetaReached = resolve; });

  const base = storage();
  globalThis.caches = {
    async open(name) {
      const store = await base.open(name);
      if (name !== 'sisic-offline-metadata-v1') return store;
      return {
        match: key => store.match(key),
        delete: key => store.delete(key),
        keys: () => store.keys(),
        async put(key, response) {
          const parsed = await response.clone().json().catch(() => null);
          if (parsed?.status === 'saved') {
            notifyFinalMetaReached();
            await finalMetaBlocked;
          }
          return store.put(key, response);
        },
      };
    },
  };

  try {
    const song = { songKey: 'race', driveFileId: 'race-id' };
    globalThis.fetch = async () => makeStreamResponse(
      [new Uint8Array([1, 2, 3, 4])],
      { 'Content-Type': 'audio/mpeg', 'Content-Length': '4' },
    );

    const savePromise = saveOffline(song, { streamUrl: 'https://example.test/stream/race-id' });
    await finalMetaReached;

    // Audio is written while metadata still has status='saving'; isOffline must wait for the write lock.
    const checkPromise = isOffline(song);
    await new Promise(resolve => setTimeout(resolve, 15));
    releaseFinalMeta();

    const [_, offlineNow] = await Promise.all([savePromise, checkPromise]);
    assert.equal(offlineNow, true);
    const audio = await base.open(OFFLINE_AUDIO_CACHE);
    assert.ok(await audio.match(offlineAudioUrl(song.driveFileId)));
  } finally {
    globalThis.caches = prevCaches;
    globalThis.fetch = prevFetch;
  }
});

test('saveOffline protects songs playing in other tabs and songs started during eviction', async () => {
  const prevCaches = globalThis.caches;
  const prevFetch = globalThis.fetch;
  const prevNavigator = globalThis.navigator;
  const prevLocalStorage = globalThis.localStorage;

  const lsMap = new Map();
  globalThis.localStorage = {
    getItem: key => (lsMap.has(key) ? lsMap.get(key) : null),
    setItem: (key, value) => lsMap.set(key, String(value)),
    removeItem: key => lsMap.delete(key),
  };

  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      storage: {
        estimate: async () => ({ quota: 100, usage: 10 }),
        persist: async () => true,
        persisted: async () => true,
      },
    },
  });

  try {
    const otherTabSong = { songKey: 'tab-b', driveFileId: 'tab-b-id' };
    const track1 = { songKey: 't1', driveFileId: 't1-id' };
    const track2 = { songKey: 't2', driveFileId: 't2-id' };
    const track3 = { songKey: 't3', driveFileId: 't3-id' };
    const incoming = { songKey: 'in', driveFileId: 'in-id' };

    const base = storage();
    let triggerMidEviction = false;
    globalThis.caches = {
      async open(name) {
        const store = await base.open(name);
        if (name !== OFFLINE_AUDIO_CACHE) return store;
        return {
          match: key => store.match(key),
          put: (key, response) => store.put(key, response),
          keys: () => store.keys(),
          async delete(key) {
            const deleted = await store.delete(key);
            if (triggerMidEviction && key.endsWith('/t1-id')) {
              triggerMidEviction = false;
              // Simulate playback starting on track2 mid-eviction (via current tab or another tab).
              setActiveOfflineSong(track2);
            }
            return deleted;
          },
        };
      },
    };

    const audio = await base.open(OFFLINE_AUDIO_CACHE);
    const metadata = await base.open('sisic-offline-metadata-v1');
    const seed = async (song, bytes, lastPlayedAt) => {
      await audio.put(offlineAudioUrl(song.driveFileId), new Response(new Uint8Array(bytes), {
        headers: { 'Content-Type': 'audio/mpeg', 'Content-Length': String(bytes) },
      }));
      await metadata.put(`http://localhost/offline-metadata/${encodeURIComponent(song.driveFileId)}`, new Response(JSON.stringify({
        songKey: song.songKey,
        driveFileId: song.driveFileId,
        bytes,
        savedAt: lastPlayedAt,
        lastPlayedAt,
        complete: true,
      })));
    };

    // Total seeded = 15 bytes, budget = 10 bytes, incoming = 4 bytes -> need to evict 9 bytes.
    // otherTabSong (oldest, 4B) is playing in another tab via localStorage, so it must survive.
    // Initially eviction plans track1 (4B) + track2 (4B) + track3 (3B)... wait: 4+4+4+3=15, minus track1(4) - track2(4) = 7 + 4 = 11 > 10.
    // Let's seed: otherTabSong=3 (oldest), track1=4, track2=4, track3=4 -> total 15. Budget=11, incoming=4 -> need <=7 remaining (3+4=7).
    // Without mid-eviction change, it plans [track1, track2]. When track1 is deleted, track2 becomes active so track3 must be evicted instead!
    await seed(otherTabSong, 3, 1);
    await seed(track1, 4, 2);
    await seed(track2, 4, 3);
    await seed(track3, 4, 4);

    globalThis.localStorage.setItem('sisic-offline-active-songs', JSON.stringify({
      'other-tab': { fileId: otherTabSong.driveFileId, updatedAt: Date.now() },
    }));

    triggerMidEviction = true;
    globalThis.fetch = async () => makeStreamResponse(
      [new Uint8Array(4)],
      { 'Content-Type': 'audio/mpeg', 'Content-Length': '4' },
    );

    await saveOffline(incoming, { budget: 11, streamUrl: 'https://example.test/stream/in-id' });
    assert.equal(await isOffline(otherTabSong), true, 'other-tab playing song must be protected');
    assert.equal(await isOffline(track1), false, 'oldest idle song should be evicted');
    assert.equal(await isOffline(track2), true, 'song started during eviction must not be deleted');
    assert.equal(await isOffline(track3), false, 'remaining non-playing song should be evicted instead');
    assert.equal(await isOffline(incoming), true);
  } finally {
    setActiveOfflineSong(null);
    globalThis.caches = prevCaches;
    globalThis.fetch = prevFetch;
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: prevNavigator });
    if (prevLocalStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prevLocalStorage;
  }
});

test('cancelOffline after download finishes aborts while waiting for storage lock and rolls back interrupted writes', async () => {
  const prevCaches = globalThis.caches;
  const prevFetch = globalThis.fetch;

  try {
    // Part A: Cancel while waiting for the storage lock must not evict existing songs or save.
    let releaseLock;
    const lockHeld = new Promise(resolve => { releaseLock = resolve; });
    let lockEntered;
    const onLockEntered = new Promise(resolve => { lockEntered = resolve; });

    const base = storage();
    let holdOpen = false;
    let cancelDuringAudioPut = false;
    let cancelledSongRef = null;

    globalThis.caches = {
      async open(name) {
        if (holdOpen) {
          lockEntered();
          await lockHeld;
        }
        const store = await base.open(name);
        if (name !== OFFLINE_AUDIO_CACHE) return store;
        return {
          match: key => store.match(key),
          delete: key => store.delete(key),
          keys: () => store.keys(),
          async put(key, response) {
            await store.put(key, response);
            if (cancelDuringAudioPut && cancelledSongRef) {
              cancelOffline(cancelledSongRef);
            }
          },
        };
      },
    };

    const existing = { songKey: 'existing', driveFileId: 'existing-id' };
    const audio = await base.open(OFFLINE_AUDIO_CACHE);
    const metadata = await base.open('sisic-offline-metadata-v1');
    await audio.put(offlineAudioUrl(existing.driveFileId), new Response(new Uint8Array(6), {
      headers: { 'Content-Type': 'audio/mpeg', 'Content-Length': '6' },
    }));
    await metadata.put('http://localhost/offline-metadata/existing-id', new Response(JSON.stringify({
      songKey: 'existing',
      driveFileId: 'existing-id',
      bytes: 6,
      savedAt: 1,
      lastPlayedAt: 1,
      complete: true,
    })));

    const songA = { songKey: 'wait-lock', driveFileId: 'wait-lock-id' };
    let lockHolder = null;
    let downloadDone;
    const downloaded = new Promise(resolve => { downloadDone = resolve; });
    globalThis.fetch = async () => {
      // Acquire the storage lock while songA is downloading so saveA finishes downloading and queues on the lock.
      holdOpen = true;
      lockHolder = getOfflinePlaybackUrl(existing);
      await onLockEntered;
      return makeStreamResponse(
        [new Uint8Array(6)],
        { 'Content-Type': 'audio/mpeg', 'Content-Length': '6' },
      );
    };

    const saveA = saveOffline(songA, {
      budget: 8,
      streamUrl: 'https://example.test/stream/wait-lock-id',
      onProgress: info => { if (info.loaded === 6) downloadDone(); },
    });
    await downloaded;
    // Give saveA a microtask turn to queue behind lockHolder on serialized().
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(cancelOffline(songA), true);
    holdOpen = false;
    releaseLock();
    await lockHolder;

    await assert.rejects(saveA, err => err.name === 'AbortError');
    assert.equal(getOfflineState(songA).status, 'idle');
    assert.equal(await isOffline(existing), true, 'cancelled save must not evict existing songs');
    assert.equal(await isOffline(songA), false, 'cancelled save must not persist in cache');

    // Part B: Cancel during audio.put rolls back the partial/pending cache write.
    const songB = { songKey: 'mid-write', driveFileId: 'mid-write-id' };
    cancelledSongRef = songB;
    cancelDuringAudioPut = true;
    globalThis.fetch = async () => makeStreamResponse(
      [new Uint8Array(6)],
      { 'Content-Type': 'audio/mpeg', 'Content-Length': '6' },
    );
    await assert.rejects(
      saveOffline(songB, { budget: 8, streamUrl: 'https://example.test/stream/mid-write-id' }),
      err => err.name === 'AbortError',
    );
    assert.equal(getOfflineState(songB).status, 'idle');
    assert.equal(await audio.match(offlineAudioUrl(songB.driveFileId)), undefined);
    assert.equal(await metadata.match('http://localhost/offline-metadata/mid-write-id'), undefined);
    assert.equal(await isOffline(existing), true, 'cancelled write must preserve previously saved copies');
  } finally {
    globalThis.caches = prevCaches;
    globalThis.fetch = prevFetch;
  }
});

test('retryOffline retries a failed removal', async () => {
  const prevCaches = globalThis.caches;
  const prevFetch = globalThis.fetch;
  const base = storage();
  let failRemoval = false;
  globalThis.caches = {
    async open(name) {
      if (failRemoval && name === OFFLINE_AUDIO_CACHE) {
        failRemoval = false;
        throw new Error('temporary removal failure');
      }
      const cache = await base.open(name);
      if (name !== OFFLINE_AUDIO_CACHE) return cache;
      return {
        match: key => cache.match(key),
        put: (key, response) => cache.put(key, response),
        keys: () => cache.keys(),
        delete: key => cache.delete(key),
      };
    },
  };
  try {
    const song = { songKey: 'retry-remove', driveFileId: 'retry-remove-id' };
    let downloads = 0;
    globalThis.fetch = async () => {
      downloads += 1;
      return makeStreamResponse([new Uint8Array(4)], { 'Content-Type': 'audio/mpeg', 'Content-Length': '4' });
    };
    await saveOffline(song, { streamUrl: 'https://example.test/retry-remove' });
    failRemoval = true;
    await assert.rejects(removeOffline(song), /temporary removal failure/);
    assert.equal(getOfflineState(song).status, 'failed');
    await retryOffline(song);
    assert.equal(await isOffline(song), false);
    assert.equal(getOfflineState(song).status, 'idle');
    assert.equal(downloads, 1);
  } finally {
    globalThis.caches = prevCaches;
    globalThis.fetch = prevFetch;
  }
});

test('saveOffline records failed state and notifies subscribers when Cache Storage is unavailable', async () => {
  const prevCaches = globalThis.caches;
  globalThis.caches = undefined;
  const events = [];
  const unsubscribe = subscribeOffline(fileId => events.push(fileId));
  try {
    const song = { songKey: 'no-cache', driveFileId: 'no-cache-id' };
    await assert.rejects(saveOffline(song), /unavailable/i);
    const state = getOfflineState(song);
    assert.equal(state.status, 'failed');
    assert.match(state.error, /unavailable/i);
    assert.ok(events.includes('no-cache-id'));
  } finally {
    unsubscribe();
    globalThis.caches = prevCaches;
  }
});

test('a playlist change made without a connection waits, is tried again after a failure, and is sent as it is then', async t => {
  process.env.VITE_USER_DATA_IN_DRIVE = '1';
  t.after(() => { delete process.env.VITE_USER_DATA_IN_DRIVE; });
  const kept = { opId: '1', entityType: 'playlist-index', entityKey: 'playlists', payload: {}, status: 'queued', attempts: 0, createdAt: '2026-01-01T00:00:01Z' };
  const sent = [];
  let playlists = [{ playlistKey: 'a' }], down = true;
  const flush = isOnline => flushOfflineOutbox({
    syncOutbox: [{ ...kept }], isOnline, isAuthenticated: true, driveAuthenticated: true, driveFolderId: 'folder',
    isSyncRetryReady: () => true, syncRetryDelayMs: () => 30_000,
    claimSyncOutbox: async () => ({ ...kept, claimId: 'c' }),
    updateSyncOutbox: async (_, patch) => { Object.assign(kept, patch); },
    driveService: { isAuthenticated: true, writePlaylistIndex: async (_, rows) => { if (down) throw new Error('no answer'); sent.push(rows); } },
    getPlaylistSnapshotForDrive: async () => playlists,
  });
  await flush(false);
  assert.deepEqual([kept.status, kept.attempts, sent.length], ['queued', 0, 0]);
  await flush(true);
  assert.deepEqual([kept.status, kept.attempts, sent.length], ['queued', 1, 0]);
  playlists = [{ playlistKey: 'a' }, { playlistKey: 'b' }]; down = false;
  await flush(true);
  assert.deepEqual([kept.status, sent], ['done', [playlists]]);
});
