import { fitAndEvaluatePersonalRanker } from './personalRankerCompute.js';
import { buildUpNextRecommendations } from './contextualRecommendationService.js';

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
    else request.resolve(request.mode === 'fit-personal-ranker' ? reply.result : (reply.items || []));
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

export async function fitPersonalRankerAsync(payload, { createWorker } = {}) {
  try {
    if (typeof Worker === 'undefined' && !createWorker) throw new Error('Worker unavailable');
    const instance = getWorker(createWorker);
    const requestId = nextRequestId++;
    return await new Promise((resolve, reject) => {
      pending.set(requestId, { resolve, reject, mode: 'fit-personal-ranker' });
      try { instance.postMessage({ requestId, mode: 'fit-personal-ranker', payload }); }
      catch (error) { failPending(error); }
    });
  } catch {
    return new Promise((resolve, reject) => {
      const run = () => { try { resolve(fitAndEvaluatePersonalRanker(payload)); } catch (error) { reject(error); } };
      if (typeof requestIdleCallback === 'function') requestIdleCallback(run, { timeout: 2000 });
      else setTimeout(run, 0);
    });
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
