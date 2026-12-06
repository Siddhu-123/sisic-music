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
  assert.equal(failed.actionLabel, 'Retry offline');
  assert.equal(failed.failed, true);
  assert.equal(failed.badgeTitle, 'Quota full');
});

test('flushOfflineOutbox defers offline, batches playback/imports/playlists, and stops on 401', async () => {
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
