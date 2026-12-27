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
import { getSourceSong } from './galaxyMap.js';
import {
  chooseGalaxySpace,
  computeGalaxyTasteOverlay,
  cosine,
  energyLabel,
  labelClusters,
  resolveSongAudioVector,
} from './galaxyCompute.js';

export { chooseGalaxySpace, computeGalaxyTasteOverlay, labelClusters };

const GENERIC_LABELS = new Set(['Open format', 'Discovery']);
const NULL_CACHE_KEY = Object.freeze({});

// Kept when the Galaxy page closes, so opening it again is instant.
let tasteOverlayCache = new WeakMap();

function getVectorsKey(gemmaVectors) {
  return gemmaVectors && typeof gemmaVectors === 'object' ? gemmaVectors : NULL_CACHE_KEY;
}

function getRevisionLength(songs) {
  return Array.isArray(songs) ? songs.length : 0;
}

function getVectorsSize(gemmaVectors) {
  return gemmaVectors?.size ?? 0;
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
  tasteOverlayCache = new WeakMap();
}

export function selectNextConstellationSongs({
  points = [],
  metricsByKey = new Map(),
  currentSong = null,
  anchorSongKey = null,
  onlyKeys = null,
  highlightMode = 'focus',
  hasSignal = false,
  limit = 5,
} = {}) {
  const currentKey = currentSong ? (currentSong.songKey || getSongKey(currentSong)) : '';
  const scope = points.filter(song => song.driveFileId
    && song.songKey !== currentKey
    && (highlightMode === 'shift' || !anchorSongKey || song.songKey !== anchorSongKey)
    && (!onlyKeys || onlyKeys.has(song.songKey)));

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
 * Summarises a playing star's musical traits (genre, feel, tempo, key)
 * and computes how a transition path arrived from the previous star.
 */
export function describeGalaxyTrackAndTransition(point, {
  prevPoint = null,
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
    transition,
  };
}
