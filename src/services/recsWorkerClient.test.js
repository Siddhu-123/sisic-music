import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareRecommendationPayload } from './recsWorkerClient.js';

test('recommendation messages sync changed library and vectors and send event deltas', () => {
  const library = [{ songKey: 'a' }];
  const vectors = new Map([['a', [1]]]);
  const event = { id: 1, eventType: 'playback-start' };
  const params = { librarySongs: library, gemmaVectors: vectors, playbackEvents: [event], currentSong: library[0] };
  const first = prepareRecommendationPayload(params);
  assert.equal(first.sync.librarySongs, library);
  assert.deepEqual(first.sync.events, [event]);
  const nextEvent = { id: 2, eventType: 'user-skip' };
  const next = prepareRecommendationPayload({ ...params, playbackEvents: [event, nextEvent] }, { library, vectors, events: [event] });
  assert.equal('librarySongs' in next.sync, false);
  assert.equal('gemmaVectors' in next.sync, false);
  assert.deepEqual(next.sync.events, [nextEvent]);
  assert.equal(next.sync.eventsReset, false);
  assert.equal(prepareRecommendationPayload({ ...params, playbackEvents: [nextEvent] }, { library, vectors, events: [event] }).sync.eventsReset, true);
});

test('worker produces the same fit and recommendations as the pure computations', async () => {
  const { fitAndEvaluatePersonalRanker } = await import('./personalRankerCompute.js');
  const { buildUpNextRecommendations } = await import('./contextualRecommendationService.js');
  const messages = [];
  const previousSelf = globalThis.self;
  globalThis.self = { postMessage: message => messages.push(message) };
  try {
    await import('../workers/recsRanker.worker.js');
    const fitInput = { songs: [{ songKey: 'a' }], playbackEvents: [], now: 12345 };
    await globalThis.self.onmessage({ data: { requestId: 1, mode: 'fit-personal-ranker', payload: fitInput } });
    assert.deepEqual(messages.pop().result, fitAndEvaluatePersonalRanker(fitInput));
    const librarySongs = Array.from({ length: 4 }, (_, i) => ({ songKey: String(i), track: `Track ${i}`, artist: 'Artist', driveFileId: `f${i}` }));
    const payload = { currentSong: librarySongs[0], manualQueue: [], now: 12345, limit: 2 };
    await globalThis.self.onmessage({ data: { requestId: 2, mode: 'up-next', payload, sync: { librarySongs, gemmaVectors: null, events: [], eventsReset: true } } });
    assert.deepEqual(messages.pop().items, await buildUpNextRecommendations({ ...payload, librarySongs, gemmaVectors: null, playbackEvents: [] }));
  } finally {
    globalThis.self = previousSelf;
  }
});

test('personal fit falls back at idle when worker is unavailable or fails', async () => {
  const { fitPersonalRankerAsync } = await import('./recsWorkerClient.js');
  const { fitAndEvaluatePersonalRanker } = await import('./personalRankerCompute.js');
  const payload = { songs: [{ songKey: 'a' }], playbackEvents: [], now: 123 };
  let idleCalls = 0;
  const old = globalThis.requestIdleCallback;
  globalThis.requestIdleCallback = callback => { idleCalls++; setTimeout(callback, 0); };
  try {
    assert.deepEqual(await fitPersonalRankerAsync(payload), fitAndEvaluatePersonalRanker(payload));
    assert.deepEqual(await fitPersonalRankerAsync(payload, { createWorker: () => { throw Error('failed'); } }), fitAndEvaluatePersonalRanker(payload));
    assert.deepEqual(await fitPersonalRankerAsync(payload, { createWorker: () => ({ postMessage() { this.onerror({ preventDefault() {} }); }, terminate() {} }) }), fitAndEvaluatePersonalRanker(payload));
    assert.equal(idleCalls, 3);
  } finally { globalThis.requestIdleCallback = old; }
});

test('explicit revision resyncs mutated library and vectors', () => {
  const library = [{ songKey: 'a' }], vectors = new Map();
  const sync = prepareRecommendationPayload({ librarySongs: library, gemmaVectors: vectors, libraryRevision: 2 }, { library, vectors, libraryRevision: 1 }).sync;
  assert.equal(sync.librarySongs, library); assert.equal(sync.gemmaVectors, vectors);
});
