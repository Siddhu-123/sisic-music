import { getSongKey } from '../songIdentity.js';
import { getSongEmbedding } from './tasteEmbeddingService.js';
import { getSongGenres, getSongMoods } from './exploreService.js';
import {
  calibrateRawCosineFallback,
  createPercentileRanker,
  formatPercentile,
  parseFiniteNumber,
  percentileRankFromSorted,
} from './matchCalibration.js';
import {
  GALAXY_MAX_CLUSTERS,
  appendClusterDetail,
  buildGalaxy,
  chooseGalaxySpace,
  clusterVectors,
  computeGalaxyTasteOverlay,
  computeGalaxyWorkerRaw,
  cosine,
  createGalaxyWorkerHandler,
  energyLabel,
  frameCoordinates,
  getSourceSong,
  hydrateGalaxyFromWorker,
  labelCluster,
  labelClusters,
  packSongsForWorker,
  packVectorsForWorker,
  projectTo3D,
  resolveSongAudioVector,
} from './galaxyCompute.js';

export {
  GALAXY_MAX_CLUSTERS,
  appendClusterDetail,
  buildGalaxy,
  chooseGalaxySpace,
  clusterVectors,
  computeGalaxyTasteOverlay,
  computeGalaxyWorkerRaw,
  createGalaxyWorkerHandler,
  frameCoordinates,
  getSourceSong,
  hydrateGalaxyFromWorker,
  labelCluster,
  labelClusters,
  packSongsForWorker,
  packVectorsForWorker,
  projectTo3D,
};

const GENERIC_LABELS = new Set(['Open format', 'Discovery']);
const NULL_CACHE_KEY = Object.freeze({});

// Module-level caches across ConstellationView unmounts.
let galaxyCache = new WeakMap();
let tasteOverlayCache = new WeakMap();
const songIndexMapCache = new WeakMap();

const vectorsIdMap = new WeakMap();
const songsIdMap = new WeakMap();
let nextSyncId = 1;

let worker;
let workerFactory;
let nextRequestId = 1;
let syncedVectorsId = 0;
let syncedSongsId = -1;
const pending = new Map();
const inflightRequests = [];

function getVectorsKey(gemmaVectors) {
  return gemmaVectors && typeof gemmaVectors === 'object' ? gemmaVectors : NULL_CACHE_KEY;
}

function getRevisionLength(songs) {
  return Array.isArray(songs) ? songs.length : 0;
}

function getVectorsSize(gemmaVectors) {
  return gemmaVectors?.size ?? 0;
}

function readVariantMap(outerMap, keyA, keyB) {
  const byVectors = outerMap.get(keyA);
  if (!byVectors) return null;
  return byVectors.get(keyB) || null;
}

function writeVariantEntry(outerMap, keyA, keyB, variantKey, entry) {
  let byVectors = outerMap.get(keyA);
  if (!byVectors) {
    byVectors = new WeakMap();
    outerMap.set(keyA, byVectors);
  }
  let byVariant = byVectors.get(keyB);
  if (!byVariant) {
    byVariant = new Map();
    byVectors.set(keyB, byVariant);
  }
  if (byVariant.size >= 8 && !byVariant.has(variantKey)) {
    byVariant.delete(byVariant.keys().next().value);
  }
  byVariant.set(variantKey, entry);
}

/**
 * Looks up a cached galaxy result across unmounts, keyed by the identity of
 * (songs array, gemmaVectors, spacePreference) plus cheap length/size revisions.
 */
export function getCachedGalaxy(songs, { preference = 'auto', gemmaVectors = null, cacheKeyContext = null } = {}) {
  if (!Array.isArray(songs)) return null;
  const vecKey = getVectorsKey(gemmaVectors);
  const vectorsSize = getVectorsSize(gemmaVectors);

  const directMap = readVariantMap(galaxyCache, songs, vecKey);
  const direct = directMap?.get(preference);
  if (direct && direct.songsLength === songs.length && direct.vectorsSize === vectorsSize) {
    return direct.result;
  }

  const sourceSongs = cacheKeyContext?.sourceSongs;
  if (Array.isArray(sourceSongs) && sourceSongs !== songs) {
    const sourceMap = readVariantMap(galaxyCache, sourceSongs, vecKey);
    const variantKey = `${preference}|${cacheKeyContext.filterMode || 'all'}|${cacheKeyContext.cappedTailKey || ''}`;
    const entry = sourceMap?.get(variantKey);
    if (entry && entry.songsLength === sourceSongs.length && entry.vectorsSize === vectorsSize) {
      return entry.result;
    }
  }
  return null;
}

export function setCachedGalaxy(songs, { preference = 'auto', gemmaVectors = null, cacheKeyContext = null } = {}, result) {
  if (!Array.isArray(songs) || !result) return result;
  const vecKey = getVectorsKey(gemmaVectors);
  const vectorsSize = getVectorsSize(gemmaVectors);
  writeVariantEntry(galaxyCache, songs, vecKey, preference, {
    songsLength: songs.length,
    vectorsSize,
    result,
  });

  const sourceSongs = cacheKeyContext?.sourceSongs;
  if (Array.isArray(sourceSongs) && sourceSongs !== songs) {
    const variantKey = `${preference}|${cacheKeyContext.filterMode || 'all'}|${cacheKeyContext.cappedTailKey || ''}`;
    writeVariantEntry(galaxyCache, sourceSongs, vecKey, variantKey, {
      songsLength: sourceSongs.length,
      vectorsSize,
      result,
    });
  }
  return result;
}

/**
 * Cached wrapper around computeGalaxyTasteOverlay keyed by identity of
 * (points, gemmaVectors, playbackEvents, likedSongKeys, mode, currentSongKey)
 * plus cheap length revisions so revisiting Galaxy is instant.
 */
export function getCachedGalaxyTasteOverlay(points = [], options = {}) {
  if (!Array.isArray(points) || !points.length || options.now != null) {
    return computeGalaxyTasteOverlay(points, options);
  }
  const {
    mode = 'metadata',
    gemmaVectors = null,
    playbackEvents = [],
    likedSongKeys = [],
    currentSong = null,
  } = options;
  const vecKey = getVectorsKey(gemmaVectors);
  const eventsKey = Array.isArray(playbackEvents) ? playbackEvents : NULL_CACHE_KEY;
  const likedKey = Array.isArray(likedSongKeys) ? likedSongKeys : NULL_CACHE_KEY;
  const currentKey = currentSong ? (currentSong.songKey || getSongKey(currentSong)) : '';
  const variantKey = `${mode}|${currentKey}`;

  const vectorsSize = getVectorsSize(gemmaVectors);
  const eventsLength = getRevisionLength(playbackEvents);
  const likedLength = getRevisionLength(likedSongKeys);

  let byVec = tasteOverlayCache.get(points);
  let byEvents = byVec?.get(vecKey);
  let byLiked = byEvents?.get(eventsKey);
  let byVariant = byLiked?.get(likedKey);
  const cached = byVariant?.get(variantKey);
  if (
    cached
    && cached.pointsLength === points.length
    && cached.vectorsSize === vectorsSize
    && cached.eventsLength === eventsLength
    && cached.likedLength === likedLength
  ) {
    return cached.result;
  }

  const result = computeGalaxyTasteOverlay(points, options);
  if (!byVec) { byVec = new WeakMap(); tasteOverlayCache.set(points, byVec); }
  if (!byEvents) { byEvents = new WeakMap(); byVec.set(vecKey, byEvents); }
  if (!byLiked) { byLiked = new WeakMap(); byEvents.set(eventsKey, byLiked); }
  if (!byVariant) { byVariant = new Map(); byLiked.set(likedKey, byVariant); }
  if (byVariant.size >= 8 && !byVariant.has(variantKey)) {
    byVariant.delete(byVariant.keys().next().value);
  }
  byVariant.set(variantKey, {
    pointsLength: points.length,
    vectorsSize,
    eventsLength,
    likedLength,
    result,
  });
  return result;
}

export function clearGalaxyCache() {
  galaxyCache = new WeakMap();
  tasteOverlayCache = new WeakMap();
}

function defaultCreateWorker() {
  return new Worker(new URL('../workers/galaxy.worker.js', import.meta.url), { type: 'module' });
}

function clearWorker() {
  worker?.terminate?.();
  worker = undefined;
  workerFactory = undefined;
  syncedVectorsId = 0;
  syncedSongsId = -1;
}

function failPending(error) {
  const requests = [...pending.values()];
  pending.clear();
  clearWorker();
  requests.forEach(({ reject }) => reject(error));
}

export function resetGalaxyWorkerForTests() {
  failPending(new Error('Galaxy worker reset'));
}

function getWorker(createWorker) {
  const factory = createWorker || defaultCreateWorker;
  if (worker && workerFactory === factory) return worker;
  if (worker) clearWorker();

  const instance = factory();
  worker = instance;
  workerFactory = factory;
  syncedVectorsId = 0;
  syncedSongsId = -1;
  instance.onmessage = event => {
    const reply = event.data || {};
    if (reply.type === 'synced-vectors' || reply.type === 'synced-songs') return;
    const request = pending.get(reply.requestId);
    if (!request) return;
    pending.delete(reply.requestId);
    if (reply.type === 'error' || reply.error) {
      const err = new Error(reply.error || 'Galaxy worker failed');
      err.code = reply.code;
      request.reject(err);
    } else {
      request.resolve(reply);
    }
  };
  instance.onerror = event => {
    event.preventDefault?.();
    failPending(event.error || new Error(event.message || 'Galaxy worker failed'));
  };
  instance.onmessageerror = () => failPending(new Error('Could not read galaxy worker response'));
  return instance;
}

function getVectorsSyncState(gemmaVectors) {
  if (!gemmaVectors?.size) return { id: 0, size: 0 };
  const cached = vectorsIdMap.get(gemmaVectors);
  if (cached && cached.size === gemmaVectors.size) return cached;
  const next = { id: nextSyncId++, size: gemmaVectors.size };
  vectorsIdMap.set(gemmaVectors, next);
  return next;
}

function getSongsSyncState(songs) {
  const cached = songsIdMap.get(songs);
  if (cached && cached.length === songs.length) return cached;
  const next = { id: nextSyncId++, length: songs.length };
  songsIdMap.set(songs, next);
  return next;
}

function computeSubsetIndices(sourceSongs, targetSongs) {
  if (sourceSongs === targetSongs) return null;
  let indexMap = songIndexMapCache.get(sourceSongs);
  if (!indexMap || indexMap.size !== sourceSongs.length) {
    indexMap = new Map();
    for (let i = 0; i < sourceSongs.length; i++) {
      if (!indexMap.has(sourceSongs[i])) indexMap.set(sourceSongs[i], i);
    }
    songIndexMapCache.set(sourceSongs, indexMap);
  }
  const indices = new Int32Array(targetSongs.length);
  for (let i = 0; i < targetSongs.length; i++) {
    const idx = indexMap.get(targetSongs[i]);
    if (idx === undefined) return null;
    indices[i] = idx;
  }
  return indices;
}

function matchesInflight(entry, songs, gemmaVectors, preference, cacheKeyContext) {
  if (entry.preference !== preference) return false;
  if (entry.gemmaVectors !== gemmaVectors || entry.vectorsSize !== getVectorsSize(gemmaVectors)) return false;
  if (entry.songs === songs && entry.songsLength === songs.length) return true;
  const sourceSongs = cacheKeyContext?.sourceSongs;
  if (
    sourceSongs
    && entry.cacheKeyContext?.sourceSongs === sourceSongs
    && entry.sourceLength === sourceSongs.length
    && entry.cacheKeyContext?.filterMode === cacheKeyContext.filterMode
    && entry.cacheKeyContext?.cappedTailKey === cacheKeyContext.cappedTailKey
  ) {
    return true;
  }
  return false;
}

function dispatchWorkerBuild(instance, songs, {
  preference = 'auto',
  gemmaVectors = null,
  cacheKeyContext = null,
  maxClusters = GALAXY_MAX_CLUSTERS,
  iterations = 24,
  seed = 7,
  minAudioSongs = 12,
  minAudioShare = 0.25,
} = {}) {
  const vecState = getVectorsSyncState(gemmaVectors);
  if (vecState.id > 0 && syncedVectorsId !== vecState.id) {
    const packedVectors = packVectorsForWorker(gemmaVectors);
    syncedVectorsId = vecState.id;
    instance.postMessage({
      type: 'sync-vectors',
      vectorsId: vecState.id,
      keys: packedVectors.keys,
      models: packedVectors.models,
      packRevisions: packedVectors.packRevisions,
      dims: packedVectors.dims,
      buffer: packedVectors.buffer,
    }, packedVectors.transfer);
  }

  let syncSongsTarget = cacheKeyContext?.sourceSongs || songs;
  let subsetIndices = syncSongsTarget !== songs ? computeSubsetIndices(syncSongsTarget, songs) : null;
  if (syncSongsTarget !== songs && !subsetIndices) {
    syncSongsTarget = songs;
  }

  const songsState = getSongsSyncState(syncSongsTarget);
  if (syncedSongsId !== songsState.id) {
    const packedSongs = packSongsForWorker(syncSongsTarget, { includeInlineVectors: vecState.id === 0 });
    syncedSongsId = songsState.id;
    instance.postMessage({
      type: 'sync-songs',
      songsId: songsState.id,
      songs: packedSongs.songs,
      inlineDims: packedSongs.inlineDims,
      inlineBuffer: packedSongs.inlineBuffer,
    }, packedSongs.transfer);
  }

  const requestId = nextRequestId++;
  const transfer = subsetIndices ? [subsetIndices.buffer] : [];
  return new Promise((resolve, reject) => {
    pending.set(requestId, { resolve, reject });
    try {
      instance.postMessage({
        type: 'build-galaxy',
        requestId,
        songsId: songsState.id,
        vectorsId: vecState.id,
        subsetIndices,
        preference,
        maxClusters,
        iterations,
        seed,
        minAudioSongs,
        minAudioShare,
      }, transfer);
    } catch (error) {
      if (worker === instance) failPending(error);
      else {
        pending.delete(requestId);
        reject(error);
      }
    }
  });
}

/**
 * Computes the galaxy off the main thread in galaxy.worker.js, reusing synced
 * Float32Array vectors across requests and caching hydrated results at module scope.
 */
export async function computeGalaxyAsync(songs = [], options = {}) {
  const {
    preference = 'auto',
    gemmaVectors = null,
    cacheKeyContext = null,
    createWorker,
  } = options;

  const cached = getCachedGalaxy(songs, { preference, gemmaVectors, cacheKeyContext });
  if (cached) return cached;

  if (!songs.length) {
    const empty = buildGalaxy(songs, options);
    return setCachedGalaxy(songs, { preference, gemmaVectors, cacheKeyContext }, empty);
  }

  const existing = inflightRequests.find(entry => matchesInflight(entry, songs, gemmaVectors, preference, cacheKeyContext));
  if (existing) return existing.promise;

  const canUseWorker = typeof Worker !== 'undefined' || Boolean(createWorker);
  const run = async () => {
    if (!canUseWorker) {
      const result = buildGalaxy(songs, options);
      return setCachedGalaxy(songs, { preference, gemmaVectors, cacheKeyContext }, result);
    }

    try {
      const instance = getWorker(createWorker);
      let raw;
      try {
        raw = await dispatchWorkerBuild(instance, songs, options);
      } catch (err) {
        if (err?.code === 'SYNC_REQUIRED') {
          syncedVectorsId = 0;
          syncedSongsId = -1;
          raw = await dispatchWorkerBuild(instance, songs, options);
        } else {
          throw err;
        }
      }
      const hydrated = hydrateGalaxyFromWorker(songs, raw);
      return setCachedGalaxy(songs, { preference, gemmaVectors, cacheKeyContext }, hydrated);
    } catch {
      const fallback = buildGalaxy(songs, options);
      return setCachedGalaxy(songs, { preference, gemmaVectors, cacheKeyContext }, fallback);
    }
  };

  const entry = {
    songs,
    songsLength: songs.length,
    sourceLength: cacheKeyContext?.sourceSongs?.length ?? songs.length,
    gemmaVectors,
    vectorsSize: getVectorsSize(gemmaVectors),
    preference,
    cacheKeyContext,
    promise: null,
  };
  entry.promise = run().finally(() => {
    const idx = inflightRequests.indexOf(entry);
    if (idx >= 0) inflightRequests.splice(idx, 1);
  });
  inflightRequests.push(entry);
  return entry.promise;
}

export function selectNextConstellationSongs({
  points = [],
  metricsByKey = new Map(),
  currentSong = null,
  anchorSongKey = null,
  selectedClusterId = -1,
  highlightMode = 'focus',
  hasSignal = false,
  limit = 5,
} = {}) {
  const currentKey = currentSong ? (currentSong.songKey || getSongKey(currentSong)) : '';
  const scope = points.filter(song => song.driveFileId
    && song.songKey !== currentKey
    && (highlightMode === 'shift' || !anchorSongKey || song.songKey !== anchorSongKey)
    && (selectedClusterId < 0 || song.clusterId === selectedClusterId));

  return [...scope]
    .sort((a, b) => {
      const ma = metricsByKey.get(a.songKey);
      const mb = metricsByKey.get(b.songKey);
      if (highlightMode === 'shift') {
        const da = hasSignal && Number.isFinite(ma?.delta) ? ma.delta : -Infinity;
        const db = hasSignal && Number.isFinite(mb?.delta) ? mb.delta : -Infinity;
        return db - da;
      }
      const sa = Number.isFinite(ma?.similarity) ? ma.similarity : (hasSignal && Number.isFinite(ma?.focus) ? ma.focus : -Infinity);
      const sb = Number.isFinite(mb?.similarity) ? mb.similarity : (hasSignal && Number.isFinite(mb?.focus) ? mb.focus : -Infinity);
      if (sb !== sa) return sb - sa;
      return (mb?.focus ?? 0) - (ma?.focus ?? 0);
    })
    .slice(0, limit);
}

/** Direct closeness, shown as in the Similar songs panel. A rank would say 100 for every song near the top of a big library. */
export function formatSimilarity(similarity) {
  return `${Math.round(Math.max(0, Math.min(1, similarity)) * 100)}%`;
}

export function formatNextPathValue({ metric, highlightMode = 'focus', hasSignal = false } = {}) {
  if (!metric) return null;
  if (highlightMode === 'shift') {
    if (!hasSignal || !Number.isFinite(metric.delta)) return null;
    const pct = Math.round(metric.delta * 100);
    return pct > 0 ? `+${pct}%` : `${pct}%`;
  }
  if (Number.isFinite(metric.similarity)) return formatSimilarity(metric.similarity);
  if (hasSignal && Number.isFinite(metric.focusPct)) return formatPercentile(metric.focusPct);
  return null;
}

/**
 * Summarises a playing star's musical traits (genre, feel, tempo, key, cluster)
 * and computes how a transition path arrived from the previous star.
 */
export function describeGalaxyTrackAndTransition(point, {
  prevPoint = null,
  cluster = null,
  gemmaVectors = null,
  points = null,
} = {}) {
  if (!point) return null;
  const source = getSourceSong(point);
  const genres = getSongGenres(source).filter(label => !GENERIC_LABELS.has(label));
  const moods = getSongMoods(source).filter(label => !GENERIC_LABELS.has(label));
  const energyVal = parseFiniteNumber(point.energy);
  const bpmVal = parseFiniteNumber(point.bpm);

  const energyFeel = energyVal !== null ? energyLabel(energyVal) : '';
  const feelParts = [...moods.slice(0, 2)];
  if (energyFeel && !feelParts.some(m => m.toLowerCase().includes(energyFeel.split(' ')[0].toLowerCase()))) {
    feelParts.push(energyFeel);
  }

  let transition = null;
  if (prevPoint && prevPoint.songKey !== point.songKey) {
    const prevKey = prevPoint.songKey || getSongKey(prevPoint);
    const curKey = point.songKey || getSongKey(point);
    const prevResolved = resolveSongAudioVector(prevPoint, gemmaVectors);
    const curResolved = resolveSongAudioVector(point, gemmaVectors);
    const sameAudioModel = prevResolved && curResolved
      && prevResolved.model === curResolved.model
      && prevResolved.dimensions === curResolved.dimensions;
    const prevAudio = sameAudioModel ? prevResolved.vector : getSongEmbedding(prevPoint);
    const curAudio = sameAudioModel ? curResolved.vector : getSongEmbedding(point);
    const soundCos = (prevAudio && curAudio && prevAudio.length === curAudio.length) ? cosine(prevAudio, curAudio) : null;

    const prevG = gemmaVectors?.get?.(prevKey);
    const curG = gemmaVectors?.get?.(curKey);
    const seamCos = (
      prevG?.endVector
      && curG?.startVector
      && prevG.endVector.length === curG.startVector.length
      && (!prevG.embeddingModel || !curG.embeddingModel || prevG.embeddingModel === curG.embeddingModel)
    )
      ? cosine(prevG.endVector, curG.startVector)
      : null;

    let soundMatchPct = null;
    let soundMatchIsPercentile = false;
    let soundPoolSize = 0;
    if (soundCos !== null) {
      if (Array.isArray(points) && points.length > 2) {
        const soundPool = [];
        for (const cand of points) {
          const candKey = cand?.songKey || getSongKey(cand);
          if (!candKey || candKey === prevKey) continue;
          if (sameAudioModel) {
            const candResolved = resolveSongAudioVector(cand, gemmaVectors);
            if (candResolved && candResolved.model === curResolved.model && candResolved.dimensions === curResolved.dimensions) {
              soundPool.push(cosine(prevAudio, candResolved.vector));
            }
          } else {
            const candVec = getSongEmbedding(cand);
            if (candVec?.length === prevAudio.length) {
              soundPool.push(cosine(prevAudio, candVec));
            }
          }
        }
        soundPoolSize = soundPool.length;
        if (soundPool.length >= 2) {
          soundMatchPct = percentileRankFromSorted(createPercentileRanker(soundPool), soundCos);
          soundMatchIsPercentile = true;
        }
      }
      if (!soundMatchIsPercentile) {
        soundMatchPct = calibrateRawCosineFallback(soundCos);
      }
    }

    let seamMatchPct = null;
    let seamMatchIsPercentile = false;
    let seamPoolSize = 0;
    if (seamCos !== null) {
      if (Array.isArray(points) && points.length > 2) {
        const seamPool = [];
        for (const cand of points) {
          const candKey = cand?.songKey || getSongKey(cand);
          if (!candKey || candKey === prevKey) continue;
          const candG = gemmaVectors?.get?.(candKey);
          if (
            candG?.startVector
            && prevG.endVector.length === candG.startVector.length
            && (!prevG.embeddingModel || !candG.embeddingModel || prevG.embeddingModel === candG.embeddingModel)
          ) {
            seamPool.push(cosine(prevG.endVector, candG.startVector));
          }
        }
        seamPoolSize = seamPool.length;
        if (seamPool.length >= 2) {
          seamMatchPct = percentileRankFromSorted(createPercentileRanker(seamPool), seamCos);
          seamMatchIsPercentile = true;
        }
      }
      if (!seamMatchIsPercentile) {
        seamMatchPct = calibrateRawCosineFallback(seamCos);
      }
    }

    const prevBpm = parseFiniteNumber(prevPoint.bpm);
    const bpmDelta = (bpmVal !== null && bpmVal > 0 && prevBpm !== null && prevBpm > 0)
      ? Math.round(bpmVal - prevBpm)
      : null;

    transition = {
      fromTrack: prevPoint.track || 'Previous track',
      fromArtist: prevPoint.artist || '',
      sameCluster: prevPoint.clusterId === point.clusterId,
      soundMatchPct,
      soundMatchIsPercentile,
      soundPoolSize,
      soundSpaceLabel: sameAudioModel ? curResolved.model : 'metadata tags',
      seamMatchPct,
      seamMatchIsPercentile,
      seamPoolSize,
      seamModel: seamCos !== null ? (curG?.embeddingModel || prevG?.embeddingModel || 'audio boundary') : null,
      bpmDelta,
    };
  }

  return {
    genre: genres[0] || point.genre || 'Open format',
    feel: feelParts.join(' · ') || 'Atmospheric',
    bpm: bpmVal !== null && bpmVal > 0 ? Math.round(bpmVal) : null,
    musicalKey: point.musicalKey || '',
    energyPct: energyVal !== null ? Math.round(Math.max(0, Math.min(100, energyVal * 100))) : null,
    clusterLabel: cluster?.label || 'Cluster',
    clusterSize: cluster?.songs?.length || 0,
    transition,
  };
}
