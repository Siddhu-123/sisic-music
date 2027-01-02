import { db } from '../db.js';
import { runWithQuotaGuard } from './storageQuota.js';
import { CONTEXTUAL_PRIOR_WEIGHTS, resolveRankerWeights } from './contextualRecommendationService.js';
import { outcomeWeight, clearSkipPredictor, createSkipPredictorFromWeights, registerSkipPredictor, SKIP_PRIOR_WEIGHTS, MAP_PRIOR_WEIGHTS } from './behaviourLearning.js';
import { deserializeCooccurrenceGraph } from './sessionCooccurrence.js';
import { fitPersonalRankerAsync } from './recsWorkerClient.js';
export { CONTEXTUAL_DELTA_BOUNDS, sortEventsChronologically, buildRankerPairsFromEvents, fitAndEvaluatePersonalRanker } from './personalRankerCompute.js';
export const PERSONAL_RANKER_STORAGE_KEY = 'personalRankerState:v1';
export const EXTERNAL_HISTORY_STORAGE_KEY = 'externalHistoryPack:v1';
const collabGraphCache = new WeakMap();
let pendingFit = null;

export function countRankerOutcomes(events = []) {
  return events.filter(event => event && outcomeWeight(event) !== 0).length;
}
export const RANKER_RULES_VERSION = 'r2';

export function shouldFitRanker(cached, outcomeCount, force = false, vectorSpace) {
  return force || !cached || !Number.isFinite(cached.outcomeCount) || outcomeCount < cached.outcomeCount || outcomeCount - cached.outcomeCount >= 10 || (vectorSpace !== undefined && cached.vectorSpace !== vectorSpace);
}

export function resolvePersonalRankerCollab(state) {
  if (!state?.collabEnabled || !(state.collabWeight > 0) || !state?.collabGraph) {
    return { collabGraph: null, collabWeight: 0 };
  }
  let cached = collabGraphCache.get(state.collabGraph);
  if (!cached) {
    cached = deserializeCooccurrenceGraph(state.collabGraph);
    if (cached) collabGraphCache.set(state.collabGraph, cached);
  }
  return cached ? { collabGraph: cached, collabWeight: Number(state.collabWeight) } : { collabGraph: null, collabWeight: 0 };
}

export async function loadExternalHistoryPack() {
  try {
    if (!db?.metadata) return null;
    const record = await db.metadata.get(EXTERNAL_HISTORY_STORAGE_KEY);
    return record?.value || null;
  } catch {
    return null;
  }
}

/** Rejects when it could not be stored, so nobody is told that an import is done that the next start does not have. */
export async function saveExternalHistoryPack(pack) {
  await runWithQuotaGuard(() => db.metadata.put({ key: EXTERNAL_HISTORY_STORAGE_KEY, value: pack }));
}

export function applyPersonalRankerState(state) {
  if (state?.skipEnabled && Array.isArray(state.skipWeights) && state.skipWeights.length === SKIP_PRIOR_WEIGHTS.length) {
    registerSkipPredictor(createSkipPredictorFromWeights(state.skipWeights));
  } else {
    clearSkipPredictor();
  }
  return resolveRankerWeights(state?.rankerEnabled ? state.rankerWeights : CONTEXTUAL_PRIOR_WEIGHTS);
}

export async function loadPersonalRankerState() {
  try {
    if (!db?.metadata) return null;
    const record = await db.metadata.get(PERSONAL_RANKER_STORAGE_KEY);
    return record?.value || null;
  } catch {
    return null;
  }
}

export async function savePersonalRankerState(state) {
  try {
    if (!db?.metadata || !state) return false;
    await db.metadata.put({ key: PERSONAL_RANKER_STORAGE_KEY, value: state });
    return true;
  } catch {
    return false;
  }
}

export async function refreshPersonalRanker({
  songs = [],
  playbackEvents = [],
  likedSongKeys = [],
  gemmaVectors = null,
  now = Date.now(),
  force = false,
  vectorModel = '',
  vectorDimensions = 0,
} = {}) {
  const cached = await loadPersonalRankerState();
  const outcomeCount = countRankerOutcomes(playbackEvents);
  // The rules suffix forces one refit when the promotion rule changes, dropping rankers promoted on noise.
  const vectorSpace = `${vectorModel}:${vectorDimensions}:${RANKER_RULES_VERSION}`;
  if (!shouldFitRanker(cached, outcomeCount, force, vectorSpace)) {
    applyPersonalRankerState(cached);
    return cached;
  }
  if (pendingFit) {
    await pendingFit;
    return refreshPersonalRanker({ songs, playbackEvents, likedSongKeys, gemmaVectors, now, force, vectorModel, vectorDimensions });
  }
  pendingFit = (async () => {
    const fitted = await fitPersonalRankerAsync({ songs, playbackEvents, likedSongKeys, gemmaVectors, now });
    if (!fitted) return cached;
    fitted.outcomeCount = outcomeCount;
    fitted.vectorSpace = vectorSpace;
    applyPersonalRankerState(fitted);
    await savePersonalRankerState(fitted);
    return fitted;
  })();
  try { return await pendingFit; } finally { pendingFit = null; }
}

export { MAP_PRIOR_WEIGHTS };
