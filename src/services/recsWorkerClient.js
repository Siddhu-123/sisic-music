import { fitAndEvaluatePersonalRanker } from './personalRankerCompute.js';
import { buildUpNextRecommendations } from './contextualRecommendationService.js';
import { buildTasteDeck } from './tasteDeck.js';
import { buildTastePassport } from './tastePassportService.js';
import { buildExploreMixes } from './exploreService.js';

let worker;
let workerFactory;
let nextRequestId = 1;
let syncedLibrary;
let syncedVectors;
let syncedRevision;
let syncedEvents = [];
let syncedOptions = {};
const pending = new Map();
const WORKER_CATALOG_THRESHOLD = 300;

function defaultCreateWorker() {
  return new Worker(new URL('../workers/recsRanker.worker.js', import.meta.url), { type: 'module' });
}

function clearWorker() {
  worker?.terminate?.();
  worker = undefined;
  workerFactory = undefined;
  syncedLibrary = undefined;
  syncedVectors = undefined;
  syncedRevision = undefined;
  syncedEvents = [];
  syncedOptions = {};
}

function failPending(error) {
  const requests = [...pending.values()];
  pending.clear();
  clearWorker();
  requests.forEach(({ reject }) => reject(error));
}

function getWorker(createWorker) {
  const factory = createWorker || defaultCreateWorker;
  if (worker && workerFactory === factory) return worker;
  if (worker) clearWorker();

  const instance = factory();
  worker = instance;
  workerFactory = factory;
  instance.onmessage = event => {
    const reply = event.data || {};
    const request = pending.get(reply.requestId);
    if (!request) return;
    pending.delete(reply.requestId);
    if (reply.error) request.reject(new Error(reply.error));
    else request.resolve(request.mode ? reply.result : (reply.items || []));
  };
  instance.onerror = event => {
    event.preventDefault?.();
    failPending(event.error || new Error(event.message || 'Recommendations worker failed'));
  };
  instance.onmessageerror = () => failPending(new Error('Could not read recommendations worker response'));
  return instance;
}

function stripNonCloneables(params = {}) {
  const { signal: _signal, getEmbedding: _getEmbedding, sessionSteer: _steer, ...serializable } = params;
  return serializable;
}


export function prepareRecommendationPayload(params, previous = {}) {
  const { librarySongs, gemmaVectors, libraryRevision, playbackEvents = [], currentSong, manualQueue, ...options } = stripNonCloneables(params);
  const previousOptions = previous.options || {};
  const changedOptions = Object.fromEntries(Object.entries(options).filter(([key, value]) => !Object.is(value, previousOptions[key])));
  const removedOptions = Object.keys(previousOptions).filter(key => !Object.hasOwn(options, key));
  const oldEvents = previous.events || [];
  const prefixMatches = oldEvents.length <= playbackEvents.length && oldEvents.every((event, index) => {
    const next = playbackEvents[index];
    return event === next || (event?.id != null && event.id === next?.id && JSON.stringify(event) === JSON.stringify(next));
  });
  return {
    payload: { currentSong, manualQueue },
    sync: {
      options: changedOptions, removedOptions,
      ...(previous.library !== librarySongs || previous.libraryRevision !== libraryRevision ? { librarySongs } : {}),
      ...(previous.vectors !== gemmaVectors || previous.libraryRevision !== libraryRevision ? { gemmaVectors } : {}),
      eventsReset: !prefixMatches,
      events: prefixMatches ? playbackEvents.slice(oldEvents.length) : playbackEvents,
    },
  };
}

/** Learning from a long history takes many seconds, so it gets a worker of its own and nothing else waits behind it. */
export async function fitPersonalRankerAsync(payload, { createWorker = defaultCreateWorker } = {}) {
  let instance;
  try {
    if (typeof Worker === 'undefined' && createWorker === defaultCreateWorker) throw new Error('Worker unavailable');
    instance = createWorker();
    return await new Promise((resolve, reject) => {
      instance.onmessage = ({ data }) => (data?.error ? reject(new Error(data.error)) : resolve(data?.result));
      instance.onerror = event => { event.preventDefault?.(); reject(event.error || new Error(event.message || 'Recommendations worker failed')); };
      instance.onmessageerror = () => reject(new Error('Could not read recommendations worker response'));
      instance.postMessage({ mode: 'fit-personal-ranker', payload });
    });
  } catch {
    return new Promise((resolve, reject) => {
      const run = () => { try { resolve(fitAndEvaluatePersonalRanker(payload)); } catch (error) { reject(error); } };
      if (typeof requestIdleCallback === 'function') requestIdleCallback(run, { timeout: 2000 });
      else setTimeout(run, 0);
    });
  } finally {
    instance?.terminate?.();
  }
}

/**
 * Compute up-next recommendations off the main thread in a dedicated Web Worker when the
 * catalog is large enough to justify worker messaging overhead (>= 300 tracks).
 */
export async function computeUpNextRecommendationsAsync(params = {}, { createWorker } = {}) {
  const catalogSize = params?.librarySongs?.length || 0;
  const canUseWorker = (typeof Worker !== 'undefined' || Boolean(createWorker))
    && catalogSize >= WORKER_CATALOG_THRESHOLD
    && typeof params?.getEmbedding !== 'function'
    && !params?.sessionSteer;

  if (!canUseWorker) {
    return buildUpNextRecommendations(params);
  }

  const requestId = nextRequestId++;
  try {
    const instance = getWorker(createWorker);
    const items = await new Promise((resolve, reject) => {
      pending.set(requestId, { resolve, reject });
      try {
        const message = prepareRecommendationPayload(params, { library: syncedLibrary, vectors: syncedVectors, libraryRevision: syncedRevision, events: syncedEvents, options: syncedOptions });
        instance.postMessage({ requestId, mode: 'up-next', ...message });
        syncedLibrary = params.librarySongs;
        syncedVectors = params.gemmaVectors;
        syncedRevision = params.libraryRevision;
        syncedEvents = (params.playbackEvents || []).slice();
        const { librarySongs: _library, gemmaVectors: _vectors, libraryRevision: _revision, playbackEvents: _events, currentSong: _current, manualQueue: _queue, ...options } = stripNonCloneables(params);
        syncedOptions = options;
      } catch (error) {
        if (worker === instance) failPending(error);
        else {
          pending.delete(requestId);
          reject(error);
        }
      }
    });
    return Array.isArray(items) ? items : [];
  } catch {
    return buildUpNextRecommendations(params);
  }
}

// Runs one job on the songs, vectors and history the worker already holds; only what changed is sent again.
async function runOnSyncedLibrary(mode, { songs = [], gemmaVectors, playbackEvents = [], ...payload }, runHere, createWorker) {
  try {
    if (typeof Worker === 'undefined' && !createWorker) throw new Error('Worker unavailable');
    const instance = getWorker(createWorker);
    const requestId = nextRequestId++;
    return await new Promise((resolve, reject) => {
      pending.set(requestId, { resolve, reject, mode });
      try {
        const { sync } = prepareRecommendationPayload({ librarySongs: songs, gemmaVectors, playbackEvents, libraryRevision: syncedRevision },
          { library: syncedLibrary, vectors: syncedVectors, libraryRevision: syncedRevision, events: syncedEvents });
        instance.postMessage({ requestId, mode, payload, sync });
        syncedLibrary = songs;
        syncedVectors = gemmaVectors;
        syncedEvents = playbackEvents.slice();
      } catch (error) { failPending(error); }
    });
  } catch {
    return runHere();
  }
}

/** What Home shows about your taste. */
export const computeTasteDeckAsync = (inputs, { createWorker } = {}) =>
  runOnSyncedLibrary('taste-deck', inputs, () => buildTasteDeck(inputs), createWorker);

export const buildTastePassportAsync = (inputs, { createWorker } = {}) =>
  runOnSyncedLibrary('taste-passport', inputs, () => buildTastePassport(inputs), createWorker);

export const buildExploreMixesAsync = ({ songs, ...options }, { createWorker } = {}) =>
  runOnSyncedLibrary('explore-mixes', { songs, ...options }, () => buildExploreMixes(songs, options), createWorker);
