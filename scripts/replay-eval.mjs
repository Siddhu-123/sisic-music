#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import {
  CONTEXTUAL_PRIOR_WEIGHTS,
  PLAYBACK_SESSION_GAP_MS,
  buildContextualTasteProfile,
  extractContextualCandidateFeatures,
  getPlaybackContext,
} from '../src/services/contextualRecommendationService.js';
import { buildListeningMemory, exposurePenalty, isAppPick, isCompletion, resolvePicker, skipWeight } from '../src/services/listeningMemory.js';
import { predictSkip } from '../src/services/behaviourLearning.js';
import { GEMMA_MODEL_PREFERENCE, canonicalGemmaModel, decodeInt8Base64Unit, matchExportToLibrary } from '../src/services/gemmaVectors.js';
import { driveLogToEvents } from '../src/services/playbackLogSync.js';
import { getSongKey } from '../src/songIdentity.js';
import { prepareInterestsLogSumExp } from '../src/services/tasteInterests.js';

const USAGE = [
  'Usage: node scripts/replay-eval.mjs --events <path> [--songs <path>] [--vectors <path>] [options]',
  '',
  'Runs strictly offline/locally on exported playback history (never uploads data).',
  '',
  'Required:',
  '  --events <path>           JSON array of playbackEvents, Drive sisic-playback-log.json',
  '                            ({ events, dailySummaries }), or analytics export ({ songs, playbackEvents })',
  '  --songs <path>            JSON array of songs or { songs: [...] } (optional only when --events',
  '                            is an analytics export that already contains a songs array)',
  '',
  'Optional:',
  '  --vectors <path>          JSON map { songKey: vector|{vector} }, array of vector rows,',
  '                            or vector pack ({ model, dimensions, songs }) such as vectors-v4.json',
  '  --warmup <N>              Non-negative integer events before scoring (default: 20)',
  '  --profile-refresh <N>     Positive integer interval between taste profile rebuilds (default: 20)',
  '  --quiet                   Suppress progress lines on stderr (still prints Markdown summary)',
  '  -h, --help                Show this usage message and exit',
].join('\n');

const EVENT_PHASE = Object.freeze({
  'recommendation-shown': 0,
  'playback-start': 1,
  'playback-resume': 2,
  'song-like': 3,
  'song-unlike': 3,
  'playback-replay': 4,
  'playback-pause': 4,
  'playback-stop': 4,
  'playback-short-ended': 4,
  'playback-stream-error': 4,
  'playback-start-failed': 4,
  'dj-transition': 5,
  'user-skip': 5,
  'playback-complete': 5,
  'complete': 5,
});

const isPlainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const compareKeys = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

const timeOf = event => {
  const raw = event?.createdAt;
  if (raw instanceof Date) return raw.getTime();
  if (typeof raw === 'number') return raw;
  if (typeof raw === 'string' && raw.trim()) return Date.parse(raw);
  return NaN;
};

const validVector = v => (Array.isArray(v) || ArrayBuffer.isView(v))
  && v.length > 0
  && Array.from(v).every(x => typeof x === 'number' && Number.isFinite(x))
  && Array.from(v).some(x => x !== 0);

function normalise(v) {
  if (!validVector(v)) return null;
  let sumSq = 0;
  for (let i = 0; i < v.length; i++) sumSq += v[i] * v[i];
  const norm = Math.sqrt(sumSq);
  if (!(norm > 0)) return null;
  const out = new Float32Array(v.length);
  for (let i = 0; i < v.length; i++) out[i] = v[i] / norm;
  return out;
}

const dot = (a, b) => {
  if (!a || !b || a.length !== b.length) return 0;
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
};

/** Rank-based ROC AUC, with tied predictions receiving half credit. */
export function rocAuc(labels, scores) {
  if (!Array.isArray(labels) || !Array.isArray(scores)) throw new Error('labels and scores must be arrays');
  const len = Math.min(labels.length, scores.length);
  const rows = [];
  for (let i = 0; i < len; i++) {
    const label = labels[i];
    const score = scores[i];
    if ((label === 0 || label === 1) && typeof score === 'number' && Number.isFinite(score)) {
      rows.push({ label, score });
    }
  }
  rows.sort((a, b) => a.score - b.score);
  const positives = rows.filter(r => r.label === 1).length;
  const negatives = rows.length - positives;
  if (!positives || !negatives) return null;
  let sum = 0;
  for (let i = 0; i < rows.length;) {
    let j = i + 1;
    while (j < rows.length && rows[j].score === rows[i].score) j++;
    const rank = (i + 1 + j) / 2;
    for (let k = i; k < j; k++) if (rows[k].label) sum += rank;
    i = j;
  }
  return (sum - positives * (positives + 1) / 2) / (positives * negatives);
}

/** Computes a reliability table and Expected Calibration Error (ECE) over probability bins. */
export function reliabilityCalibration(labels, scores, bins = 10) {
  if (!Array.isArray(labels) || !Array.isArray(scores)) throw new Error('labels and scores must be arrays');
  if (!Number.isInteger(bins) || bins < 1) throw new Error('bins must be a positive integer');
  const len = Math.min(labels.length, scores.length);
  const buckets = Array.from({ length: bins }, (_, b) => ({
    bin: b,
    lower: b / bins,
    upper: (b + 1) / bins,
    count: 0,
    predSum: 0,
    labelSum: 0,
  }));
  let count = 0;
  let totalPred = 0;
  let totalLabel = 0;
  let brierSum = 0;
  for (let i = 0; i < len; i++) {
    const label = labels[i];
    const rawScore = scores[i];
    if ((label !== 0 && label !== 1) || typeof rawScore !== 'number' || !Number.isFinite(rawScore)) continue;
    const score = Math.min(1, Math.max(0, rawScore));
    const idx = Math.min(bins - 1, Math.floor(score * bins));
    const bucket = buckets[idx];
    bucket.count += 1;
    bucket.predSum += score;
    bucket.labelSum += label;
    count += 1;
    totalPred += score;
    totalLabel += label;
    brierSum += (score - label) ** 2;
  }
  let eceSum = 0;
  let mce = 0;
  const rows = buckets.map(b => {
    if (!b.count) {
      return {
        bin: b.bin,
        lower: b.lower,
        upper: b.upper,
        count: 0,
        meanPredicted: null,
        empiricalRate: null,
        absError: null,
      };
    }
    const meanPredicted = b.predSum / b.count;
    const empiricalRate = b.labelSum / b.count;
    const absError = Math.abs(meanPredicted - empiricalRate);
    eceSum += (b.count / count) * absError;
    if (absError > mce) mce = absError;
    return {
      bin: b.bin,
      lower: b.lower,
      upper: b.upper,
      count: b.count,
      meanPredicted,
      empiricalRate,
      absError,
    };
  });
  return {
    count,
    ece: count ? eceSum : null,
    mce: count ? mce : null,
    brier: count ? brierSum / count : null,
    meanPredicted: count ? totalPred / count : null,
    empiricalRate: count ? totalLabel / count : null,
    bins: rows,
  };
}

function stats() {
  return { count: 0, sum: 0, sample: [], samplesSeen: 0 };
}

function finishStat(s) {
  s.sample.sort((a, b) => a - b);
  const percentile = p => (s.count && s.sample.length ? s.sample[Math.floor((s.sample.length - 1) * p)] : null);
  return {
    count: s.count,
    mean: s.count ? s.sum / s.count : null,
    p10: percentile(0.1),
    p50: percentile(0.5),
    p90: percentile(0.9),
    sampleSize: s.sample.length,
  };
}

function metricBucket() {
  return { queries: 0, hits10: 0, hits60: 0, ndcg10: 0, ndcg60: 0, reciprocal: 0 };
}

function addMetric(m, rank) {
  m.queries += 1;
  if (rank <= 10) {
    m.hits10 += 1;
    m.ndcg10 += 1 / Math.log2(rank + 1);
  }
  if (rank <= 60) {
    m.hits60 += 1;
    m.ndcg60 += 1 / Math.log2(rank + 1);
  }
  m.reciprocal += 1 / rank;
}

function finishMetricBucket(m) {
  return {
    queries: m.queries,
    hitAt10: m.queries ? m.hits10 / m.queries : null,
    hitAt60: m.queries ? m.hits60 / m.queries : null,
    ndcgAt10: m.queries ? m.ndcg10 / m.queries : null,
    ndcgAt60: m.queries ? m.ndcg60 / m.queries : null,
    mrr: m.queries ? m.reciprocal / m.queries : null,
  };
}

function metricGap(a, b) {
  const diff = k => (a[k] != null && b[k] != null ? a[k] - b[k] : null);
  return {
    hitAt10: diff('hitAt10'),
    hitAt60: diff('hitAt60'),
    ndcgAt10: diff('ndcgAt10'),
    ndcgAt60: diff('ndcgAt60'),
    mrr: diff('mrr'),
  };
}

function bucket() {
  return {
    overall: metricBucket(),
    byTargetVector: { withVector: metricBucket(), withoutVector: metricBucket() },
    bySeedVector: { withVector: metricBucket(), withoutVector: metricBucket(), noSeed: metricBucket() },
    vectored: stats(),
    unvectored: stats(),
    topVectored: 0,
    topTotal: 0,
  };
}

function finishBucket(b, catalogVectoredShare) {
  const overall = finishMetricBucket(b.overall);
  const vectored = finishStat(b.vectored);
  const unvectored = finishStat(b.unvectored);
  const top10VectoredShare = b.topTotal ? b.topVectored / b.topTotal : null;
  const targetWith = finishMetricBucket(b.byTargetVector.withVector);
  const targetWithout = finishMetricBucket(b.byTargetVector.withoutVector);
  const seedWith = finishMetricBucket(b.bySeedVector.withVector);
  const seedWithout = finishMetricBucket(b.bySeedVector.withoutVector);
  const seedNone = finishMetricBucket(b.bySeedVector.noSeed);
  return {
    ...overall,
    scoreDistribution: { vectored, unvectored },
    top10VectoredShare,
    calibrationGap: {
      meanScoreGap: vectored.mean != null && unvectored.mean != null ? vectored.mean - unvectored.mean : null,
      medianScoreGap: vectored.p50 != null && unvectored.p50 != null ? vectored.p50 - unvectored.p50 : null,
      p90ScoreGap: vectored.p90 != null && unvectored.p90 != null ? vectored.p90 - unvectored.p90 : null,
      catalogVectoredShare,
      top10VectoredShare,
      top10ShareGap: top10VectoredShare != null && catalogVectoredShare != null ? top10VectoredShare - catalogVectoredShare : null,
    },
    byTargetVector: {
      withVector: targetWith,
      withoutVector: targetWithout,
      gap: metricGap(targetWith, targetWithout),
    },
    bySeedVector: {
      withVector: seedWith,
      withoutVector: seedWithout,
      noSeed: seedNone,
      gap: metricGap(seedWith, seedWithout),
    },
  };
}

/** Normalizes raw songs export (array or { songs }) into an array of objects. */
export function normalizeSongsInput(raw) {
  let list = null;
  if (Array.isArray(raw)) list = raw;
  else if (isPlainObject(raw) && Array.isArray(raw.songs)) list = raw.songs;
  else throw new Error('Songs input must be a JSON array or an object with a songs array');
  for (let i = 0; i < list.length; i++) {
    if (!isPlainObject(list[i])) throw new Error(`Songs entry at index ${i} must be an object`);
  }
  return list;
}

const NO_SOURCE_TIMESTAMP_PREFIX = '__NO_SOURCE_TS__:';

function validateEventRow(event) {
  if (!isPlainObject(event)) return 'must be an object';
  const hasSongKey = typeof event.songKey === 'string'
    ? event.songKey.trim().length > 0
    : Boolean(event.songKey);
  const hasTarget = hasSongKey || (event.eventType === 'recommendation-shown' && Array.isArray(event.songKeys));
  if (!hasTarget) return 'missing songKey (or songKeys for recommendation-shown)';
  const ts = timeOf(event);
  if (!Number.isFinite(ts) || !Number.isFinite(new Date(ts).getTime())) {
    return 'missing or unparseable createdAt';
  }
  return null;
}

function assertValidEventRows(list) {
  const problems = [];
  for (let i = 0; i < list.length; i++) {
    const reason = validateEventRow(list[i]);
    if (reason) problems.push({ index: i, reason });
  }
  if (!problems.length) return;
  if (problems.length === 1) {
    const { index, reason } = problems[0];
    if (reason === 'must be an object') {
      throw new Error(`Events entry at index ${index} must be an object`);
    }
    throw new Error(`Invalid event at index ${index}: ${reason}`);
  }
  const preview = problems.slice(0, 5).map(({ index, reason }) => `${index} (${reason})`).join(', ');
  const extra = problems.length > 5 ? ` (+${problems.length - 5} more)` : '';
  throw new Error(`Invalid events at indices ${preview}${extra}`);
}

function cloneSummariesMarkingMissingTimestamps(rawSummaries) {
  if (!isPlainObject(rawSummaries)) return rawSummaries;
  let changed = false;
  const out = {};
  for (const [day, songsMap] of Object.entries(rawSummaries)) {
    if (!isPlainObject(songsMap)) {
      out[day] = songsMap;
      continue;
    }
    let dayChanged = false;
    const nextSongs = {};
    for (const [songKey, summary] of Object.entries(songsMap)) {
      if (!isPlainObject(summary) || !Array.isArray(summary.represented)) {
        nextSongs[songKey] = summary;
        continue;
      }
      let songChanged = false;
      const nextRepresented = summary.represented.map(entry => {
        if (!isPlainObject(entry)) return entry;
        const hasCreatedAt = Boolean(entry.createdAt)
          && (typeof entry.createdAt !== 'string' || entry.createdAt.trim() !== '');
        if (hasCreatedAt) return entry;
        songChanged = true;
        return { ...entry, createdAt: `${NO_SOURCE_TIMESTAMP_PREFIX}${day}` };
      });
      if (songChanged) {
        dayChanged = true;
        nextSongs[songKey] = { ...summary, represented: nextRepresented };
      } else {
        nextSongs[songKey] = summary;
      }
    }
    if (dayChanged) {
      changed = true;
      out[day] = nextSongs;
    } else {
      out[day] = songsMap;
    }
  }
  return changed ? out : rawSummaries;
}

/** Normalizes raw events export (array, Drive sisic-playback-log.json, or analytics export). */
export function normalizeEventsInput(raw) {
  let expanded = null;
  let embeddedSongs = null;
  if (Array.isArray(raw)) {
    assertValidEventRows(raw);
    expanded = raw;
  } else if (isPlainObject(raw)) {
    const hasEvents = raw.events !== undefined;
    const hasPlaybackEvents = raw.playbackEvents !== undefined;
    const hasDailySummaries = raw.dailySummaries !== undefined;
    const hasPlaybackSummaries = raw.playbackSummaries !== undefined;
    if (!hasEvents && !hasPlaybackEvents && !hasDailySummaries && !hasPlaybackSummaries) {
      throw new Error('Events object must contain events, playbackEvents, dailySummaries, or playbackSummaries');
    }
    if (hasEvents && !Array.isArray(raw.events)) throw new Error('Events field "events" must be an array');
    if (hasPlaybackEvents && !Array.isArray(raw.playbackEvents)) throw new Error('Events field "playbackEvents" must be an array');
    if (hasDailySummaries && !isPlainObject(raw.dailySummaries)) throw new Error('Events field "dailySummaries" must be an object');
    if (hasPlaybackSummaries && !isPlainObject(raw.playbackSummaries)) throw new Error('Events field "playbackSummaries" must be an object');
    const rawEvents = hasEvents ? raw.events : (hasPlaybackEvents ? raw.playbackEvents : []);
    assertValidEventRows(rawEvents);
    const rawSummaries = hasDailySummaries ? raw.dailySummaries : (hasPlaybackSummaries ? raw.playbackSummaries : {});
    const markedSummaries = cloneSummariesMarkingMissingTimestamps(rawSummaries);
    expanded = driveLogToEvents({ events: rawEvents, dailySummaries: markedSummaries }).map(event => {
      if (typeof event?.createdAt === 'string' && event.createdAt.startsWith(NO_SOURCE_TIMESTAMP_PREFIX)) {
        const day = event.createdAt.slice(NO_SOURCE_TIMESTAMP_PREFIX.length);
        return {
          ...event,
          createdAt: `${day}T23:59:59.999Z`,
          _coarseSynthetic: true,
        };
      }
      return event;
    });
    if (Array.isArray(raw.songs)) embeddedSongs = raw.songs;
  } else {
    throw new Error('Events input must be a JSON array or a playback log object');
  }
  return { events: expanded, embeddedSongs };
}

function resolveExternalVectors(vectors, dedupedSongs) {
  if (vectors === undefined) return { entries: new Map(), preferredSpace: null };
  if (vectors instanceof Map) return { entries: vectors, preferredSpace: null };
  if (Array.isArray(vectors)) {
    const entries = new Map();
    for (let i = 0; i < vectors.length; i++) {
      const row = vectors[i];
      if (!isPlainObject(row)) throw new Error(`Vectors array entry at index ${i} must be an object`);
      const key = row.songKey || getSongKey(row);
      if (key) entries.set(key, row);
    }
    return { entries, preferredSpace: null };
  }
  if (!isPlainObject(vectors)) {
    throw new Error('Vectors input must be an object map, array, or vector pack ({ model, dimensions, songs })');
  }
  if ('songs' in vectors) {
    if (!Array.isArray(vectors.songs)) throw new Error('Vector pack field "songs" must be an array');
    const packModel = vectors.model ? canonicalGemmaModel(vectors.model) : null;
    const packDims = Number.isInteger(Number(vectors.dimensions)) && Number(vectors.dimensions) > 0
      ? Number(vectors.dimensions)
      : null;
    const { matches } = matchExportToLibrary(vectors.songs, dedupedSongs);
    const entries = new Map();
    for (const { record, song } of matches) {
      const key = song.songKey || getSongKey(song);
      if (!key) continue;
      const model = canonicalGemmaModel(record.model || record.embeddingModel || packModel || 'replay-vector');
      const dims = Number(record.dimensions || packDims || record.vector?.length || 0) || null;
      const vec = record.vectorI8
        ? decodeInt8Base64Unit(record.vectorI8, record.vectorScale, dims)
        : normalise(record.vector);
      if (vec && (!dims || vec.length === dims)) {
        entries.set(key, { vector: vec, dimensions: vec.length, embeddingModel: model });
      }
    }
    return {
      entries,
      preferredSpace: packModel && packDims ? { model: packModel, dimensions: packDims } : null,
    };
  }
  return { entries: new Map(Object.entries(vectors)), preferredSpace: null };
}

function chooseActiveVectorSpace(candidatesByKey, preferredSpace) {
  if (preferredSpace) return preferredSpace;
  const counts = new Map();
  for (const row of candidatesByKey.values()) {
    const id = `${row.embeddingModel}\u0000${row.dimensions}`;
    const prev = counts.get(id) || { model: row.embeddingModel, dimensions: row.dimensions, count: 0 };
    prev.count += 1;
    counts.set(id, prev);
  }
  if (!counts.size) return null;
  const groups = [...counts.values()];
  for (const pref of GEMMA_MODEL_PREFERENCE) {
    const matching = groups.filter(g => g.model === pref);
    if (matching.length) {
      matching.sort((a, b) => b.count - a.count || b.dimensions - a.dimensions);
      return { model: matching[0].model, dimensions: matching[0].dimensions };
    }
  }
  groups.sort((a, b) => b.count - a.count || b.dimensions - a.dimensions || compareKeys(a.model, b.model));
  return { model: groups[0].model, dimensions: groups[0].dimensions };
}

function isCoarseSyntheticEvent(event) {
  return Boolean(
    event?.synthetic && (
      event._coarseSynthetic
      || !('sourceEventId' in event)
      || String(event.id || '').endsWith(':legacy')
    ),
  );
}

function sortReplayEvents(events) {
  assertValidEventRows(events);
  if (events.length === 0) {
    throw new Error('No valid events with parseable createdAt and songKey/songKeys found');
  }
  const items = [];
  for (let idx = 0; idx < events.length; idx++) {
    const e = events[idx];
    const rawTs = timeOf(e);
    const isCoarse = isCoarseSyntheticEvent(e);
    // Defer coarse daily summary events to the end of their UTC day so they never leak into same-day queries.
    const ts = isCoarse
      ? Date.parse(`${new Date(rawTs).toISOString().slice(0, 10)}T23:59:59.999Z`)
      : rawTs;
    let clean = e;
    if ('_coarseSynthetic' in e) {
      const { _coarseSynthetic, ...rest } = e;
      clean = rest;
    }
    const normalized = (isCoarse || typeof clean.createdAt === 'number')
      ? { ...clean, createdAt: new Date(ts).toISOString() }
      : clean;
    items.push({ event: normalized, ts, isCoarse, idx });
  }
  items.sort((a, b) => (
    a.ts - b.ts
    || Number(a.isCoarse) - Number(b.isCoarse)
    || (EVENT_PHASE[a.event.eventType] ?? 4) - (EVENT_PHASE[b.event.eventType] ?? 4)
    || compareKeys(String(a.event.songKey || ''), String(b.event.songKey || ''))
    || compareKeys(String(a.event.eventType || ''), String(b.event.eventType || ''))
    || compareKeys(
      String(a.event.id || a.event.eventId || a.event.sourceEventId || ''),
      String(b.event.id || b.event.eventId || b.event.sourceEventId || ''),
    )
    || a.idx - b.idx
  ));
  return items;
}

/** Runs deterministic, time-ordered offline replay and calibration evaluation. */
export function evaluateReplay({
  events = [],
  songs = [],
  vectors = {},
  warmup = 20,
  profileRefreshEvents = 20,
  progress = false,
} = {}) {
  if (!Number.isInteger(warmup) || warmup < 0) throw new Error('warmup must be a non-negative integer');
  if (!Number.isInteger(profileRefreshEvents) || profileRefreshEvents < 1) {
    throw new Error('profileRefreshEvents must be a positive integer');
  }

  const rawSongs = normalizeSongsInput(songs);
  const { events: rawEvents } = normalizeEventsInput(events);

  const dedupedByKey = new Map();
  for (const song of rawSongs) {
    const key = getSongKey(song);
    if (!key || dedupedByKey.has(key) || song.deleted || song.isDeleted || song.isDuplicate) continue;
    // Play counts, likes, timestamps and playlist membership are present-day aggregates, not historical facts.
    dedupedByKey.set(key, {
      ...song,
      songKey: key,
      playCount: 0,
      playlistKeys: [],
      lastPlayedAt: undefined,
      vector: undefined,
      _rawVector: song.vector,
      _rawModel: song.embeddingModel || song.model || null,
      _rawVectorType: song.vectorType || song.embeddingType || null,
      _rawProvider: song.embeddingProvider || song.provider || null,
    });
  }
  if (!dedupedByKey.size) throw new Error('Songs input must contain at least one non-deleted song with a valid key');

  const sortedSongs = [...dedupedByKey.values()].sort((a, b) => compareKeys(a.songKey, b.songKey));
  const { entries: supplied, preferredSpace } = resolveExternalVectors(vectors, sortedSongs);

  const candidateVectors = new Map();
  for (const song of sortedSongs) {
    const key = song.songKey;
    const row = supplied.get(key);
    let rawVec = null;
    let model = 'replay-vector';
    if (row !== undefined) {
      rawVec = row?.vectorI8
        ? decodeInt8Base64Unit(row.vectorI8, row.vectorScale, row.dimensions || preferredSpace?.dimensions || null)
        : (row?.vector ?? row);
      model = canonicalGemmaModel(row?.embeddingModel || row?.model || preferredSpace?.model || 'replay-vector');
    } else if (song._rawVector !== undefined) {
      const isStaleMetadata = song._rawModel === 'metadata-ngram-v1'
        || song._rawModel === 'metadata-ngram-v2'
        || song._rawProvider === 'sisic-client';
      if (!isStaleMetadata) {
        rawVec = song._rawVector;
        model = canonicalGemmaModel(song._rawModel || 'replay-vector');
      }
    }
    const norm = normalise(rawVec);
    if (norm) {
      candidateVectors.set(key, { vector: norm, dimensions: norm.length, embeddingModel: model });
    }
  }

  const activeSpace = chooseActiveVectorSpace(candidateVectors, preferredSpace);
  const dimensions = activeSpace?.dimensions || 0;
  const activeModel = activeSpace?.model || null;
  const vectorMap = new Map();
  for (const song of sortedSongs) {
    const cand = candidateVectors.get(song.songKey);
    if (cand && cand.dimensions === dimensions && cand.embeddingModel === activeModel) {
      vectorMap.set(song.songKey, cand);
    }
  }

  const library = sortedSongs.map(({
    _rawVector, _rawModel, _rawVectorType, _rawProvider, ...clean
  }) => clean);
  const byKey = new Map(library.map(s => [s.songKey, s]));
  const sorted = sortReplayEvents(rawEvents);

  const previous = [];
  const pending = new Map();
  const playCountByKey = new Map();
  const likedSongKeys = new Set();
  const splitSums = [0, 1, 2].map(() => (dimensions ? new Float64Array(dimensions) : null));
  const buckets = { current: bucket(), split: bucket() };
  const labels = [];
  const scores = [];

  let skippedMissing = 0;
  let evaluationEvents = 0;
  let syntheticHistoryEvents = 0;
  let cachedProfile = null;
  let profileEventCount = -Infinity;
  let profileTime = 0;
  let lastPlay = null;

  function resolveSeedStatus(event, now) {
    if (!lastPlay) return 'noSeed';
    const sameSession = event.sessionId && lastPlay.sessionId
      ? String(event.sessionId) === String(lastPlay.sessionId)
      : (now - lastPlay.time <= PLAYBACK_SESSION_GAP_MS);
    if (!sameSession || !byKey.has(lastPlay.songKey)) return 'noSeed';
    return vectorMap.has(lastPlay.songKey) ? 'withVector' : 'withoutVector';
  }

  function predict(now, target, startEvent = null) {
    if (!cachedProfile || previous.length - profileEventCount >= profileRefreshEvents) {
      cachedProfile = buildContextualTasteProfile(library, previous, {
        now,
        gemmaVectors: vectorMap,
        likedSongKeys,
      });
      profileEventCount = previous.length;
      profileTime = now;
    }
    const profile = {
      ...cachedProfile,
      currentContext: getPlaybackContext(now),
      sequenceWeight: cachedProfile.sequenceWeight * (2 ** (-Math.max(0, now - profileTime) / (6 * 60 * 60 * 1000))),
    };
    const memory = buildListeningMemory(previous, { now });
    const splitVectors = splitSums.map(v => (v ? normalise(v) : null));
    const contextEntry = profile.contextVectors?.[profile.currentContext?.timeBucket];
    const preparedInterests = profile.interests?.length > 1
      ? prepareInterestsLogSumExp(profile.interests, {
        sessionVector: profile.sequenceWeight > 0.05 ? profile.recentVector : null,
        beta: 6 * profile.sequenceWeight,
        tau: 10,
      })
      : null;
    const ctx = {
      profile,
      gemmaVectors: vectorMap,
      memory,
      now,
      playCountByKey,
      likedSongKeys,
      preparedInterests,
      sequenceWeight: profile.sequenceWeight,
      contextEntry,
      contextBlendWeight: contextEntry?.vector ? contextEntry.sessions / (contextEntry.sessions + 6) : 0,
    };
    const sourceType = startEvent?.sourceType || resolvePicker(startEvent || {}) || 'radio';
    const positionInQueue = Number.isFinite(Number(startEvent?.positionInQueue))
      ? Number(startEvent.positionInQueue)
      : 0;
    const current = [];
    const split = [];
    let risk = null;
    for (const song of library) {
      const extracted = extractContextualCandidateFeatures(song, ctx);
      const f = extracted.features;
      let score = 0;
      for (let i = 0; i < CONTEXTUAL_PRIOR_WEIGHTS.length; i++) score += CONTEXTUAL_PRIOR_WEIGHTS[i] * (f[i] || 0);
      score -= exposurePenalty(memory, song.songKey);
      const vector = vectorMap.get(song.songKey)?.vector;
      const splitAffinity = vector
        ? dot(vector, splitVectors[0]) + 0.6 * dot(vector, splitVectors[1]) + 0.25 * dot(vector, splitVectors[2])
        : f[3];
      current.push({ key: song.songKey, score, vectored: Boolean(vector) });
      split.push({
        key: song.songKey,
        score: score + CONTEXTUAL_PRIOR_WEIGHTS[3] * (splitAffinity - f[3]),
        vectored: Boolean(vector),
      });
      if (song.songKey === target) {
        risk = predictSkip({
          affinity: Math.max(0, f[0]) + (f[4] ? 0.35 : 0),
          hourOfDay: new Date(now).getHours(),
          sourceType,
          positionInQueue,
        });
      }
    }
    return { current, split, risk };
  }

  function summarize(prediction, target, seedStatus) {
    if (!byKey.has(target)) return null;
    const targetVectored = vectorMap.has(target);
    const summaries = { targetVectored, seedStatus };
    const compare = (a, c) => c.score - a.score || compareKeys(a.key, c.key);
    for (const variant of ['current', 'split']) {
      const rows = prediction[variant];
      const targetRow = rows.find(r => r.key === target);
      const top = [];
      const groups = {
        vectored: { count: 0, sum: 0, sample: [] },
        unvectored: { count: 0, sum: 0, sample: [] },
      };
      let rank = 1;
      for (const r of rows) {
        const group = groups[r.vectored ? 'vectored' : 'unvectored'];
        group.count += 1;
        group.sum += r.score;
        if (group.sample.length < 64) group.sample.push(r.score);
        else {
          const index = (Math.imul(group.count, 2654435761) >>> 0) % group.count;
          if (index < 64) group.sample[index] = r.score;
        }
        if (compare(r, targetRow) < 0) rank += 1;
        if (top.length < 10 || compare(r, top[top.length - 1]) < 0) {
          let j = top.length;
          while (j && compare(r, top[j - 1]) < 0) j--;
          top.splice(j, 0, r);
          if (top.length > 10) top.pop();
        }
      }
      summaries[variant] = {
        rank,
        groups,
        topTotal: top.length,
        topVectored: top.filter(r => r.vectored).length,
      };
    }
    return summaries;
  }

  function recordSummary(summary) {
    if (!summary) {
      skippedMissing += 1;
      return;
    }
    const targetGroup = summary.targetVectored ? 'withVector' : 'withoutVector';
    const seedGroup = summary.seedStatus || 'noSeed';
    for (const variant of ['current', 'split']) {
      const b = buckets[variant];
      const s = summary[variant];
      addMetric(b.overall, s.rank);
      addMetric(b.byTargetVector[targetGroup], s.rank);
      addMetric(b.bySeedVector[seedGroup], s.rank);
      b.topTotal += s.topTotal;
      b.topVectored += s.topVectored;
      for (const group of ['vectored', 'unvectored']) {
        const dest = b[group];
        const source = s.groups[group];
        for (const value of source.sample) {
          dest.samplesSeen += 1;
          if (dest.sample.length < 50000) dest.sample.push(value);
          else {
            const index = (Math.imul(dest.samplesSeen, 2654435761) >>> 0) % dest.samplesSeen;
            if (index < 50000) dest.sample[index] = value;
          }
        }
        dest.count += source.count;
        dest.sum += source.sum;
      }
    }
  }

  function record(prediction, target, seedStatus) {
    recordSummary(summarize(prediction, target, seedStatus));
  }

  for (let i = 0; i < sorted.length; i++) {
    const { event, isCoarse: isCoarseSynthetic } = sorted[i];
    const key = event.songKey;
    const now = timeOf(event);
    if (isCoarseSynthetic) syntheticHistoryEvents += 1;
    else evaluationEvents += 1;

    if (!isCoarseSynthetic && event.eventType === 'playback-start') {
      const afterWarmup = i >= warmup;
      if (!afterWarmup) {
        pending.set(key, { summary: null, risk: null, recorded: false, afterWarmup: false });
      } else {
        const eligible = !isAppPick(resolvePicker(event));
        const seedStatus = resolveSeedStatus(event, now);
        const prediction = predict(now, key, event);
        const recorded = eligible;
        if (recorded) record(prediction, key, seedStatus);
        pending.set(key, {
          summary: recorded ? null : summarize(prediction, key, seedStatus),
          risk: prediction.risk,
          recorded,
          afterWarmup: true,
        });
      }
    } else if (!isCoarseSynthetic && (event.eventType === 'user-skip' || isCompletion(event))) {
      const entry = pending.get(key);
      if (entry && entry.afterWarmup && i >= warmup) {
        const risk = entry.risk;
        if (typeof risk === 'number' && Number.isFinite(risk)) {
          labels.push(event.eventType === 'user-skip' ? 1 : 0);
          scores.push(risk);
        }
        if (isCompletion(event) && !entry.recorded) recordSummary(entry.summary);
      }
      if (isCompletion(event) && !entry && i >= warmup) {
        record(predict(now, key, event), key, resolveSeedStatus(event, now));
      }
      pending.delete(key);
    }

    if (event.eventType === 'user-skip' && dimensions) {
      const v = vectorMap.get(key)?.vector;
      const position = Math.max(0, Number(event.positionSeconds ?? event.secondsPlayed ?? event.currentTime ?? 0) || 0);
      const tier = position < 10 ? 0 : position < 60 ? 1 : 2;
      if (v) for (let j = 0; j < dimensions; j++) splitSums[tier][j] += v[j] * skipWeight(event);
    }

    if (event.eventType === 'playback-start' || event.eventType === 'playback-replay') {
      playCountByKey.set(key, (playCountByKey.get(key) || 0) + 1);
    }
    if (event.eventType === 'song-like' && key) likedSongKeys.add(key);
    if (event.eventType === 'song-unlike' && key) likedSongKeys.delete(key);

    if (
      !isCoarseSynthetic
      && key
      && (event.eventType === 'playback-start' || event.eventType === 'playback-replay' || isCompletion(event) || event.eventType === 'user-skip')
    ) {
      lastPlay = { songKey: key, time: now, sessionId: event.sessionId || null };
    }

    previous.push(event);
    if (progress && ((i + 1) % 100 === 0 || i + 1 === sorted.length)) {
      console.error(`Replay ${i + 1}/${sorted.length} events`);
    }
  }

  const vectoredSongs = vectorMap.size;
  const unvectoredSongs = library.length - vectoredSongs;
  const catalogVectoredShare = library.length ? vectoredSongs / library.length : null;
  const skipRiskCalibration = reliabilityCalibration(labels, scores, 10);

  return {
    events: sorted.length,
    evaluationEvents,
    syntheticHistoryEvents,
    songs: library.length,
    vectorSpace: {
      model: activeModel,
      dimensions,
      vectoredSongs,
      unvectoredSongs,
      catalogVectoredShare,
    },
    warmup,
    profileRefreshEvents,
    skippedMissing,
    variants: {
      current: finishBucket(buckets.current, catalogVectoredShare),
      split: finishBucket(buckets.split, catalogVectoredShare),
    },
    skipRiskAuc: rocAuc(labels, scores),
    skipRiskOutcomes: labels.length,
    skipRiskCalibration,
  };
}

/** Formats evaluation summary, calibration gap, and reliability/ECE Markdown tables. */
export function markdownTable(result) {
  const fmt = n => (n == null ? '—' : n.toFixed(4));
  const variantRows = Object.entries(result.variants).map(([name, v]) => (
    `| ${name} | ${v.queries} | ${fmt(v.hitAt10)} | ${fmt(v.hitAt60)} | ${fmt(v.ndcgAt10)} | ${fmt(v.mrr)} | ${fmt(v.top10VectoredShare)} | ${fmt(v.calibrationGap?.meanScoreGap)} |`
  ));
  const sliceRows = [];
  for (const [name, v] of Object.entries(result.variants)) {
    const slices = [
      ['target:vectored', v.byTargetVector.withVector],
      ['target:unvectored', v.byTargetVector.withoutVector],
      ['target:gap', { queries: '—', ...v.byTargetVector.gap }],
      ['seed:vectored', v.bySeedVector.withVector],
      ['seed:unvectored', v.bySeedVector.withoutVector],
      ['seed:no-seed', v.bySeedVector.noSeed],
      ['seed:gap', { queries: '—', ...v.bySeedVector.gap }],
    ];
    for (const [label, s] of slices) {
      sliceRows.push(
        `| ${name} | ${label} | ${s.queries} | ${fmt(s.hitAt10)} | ${fmt(s.hitAt60)} | ${fmt(s.ndcgAt10)} | ${fmt(s.mrr)} |`,
      );
    }
  }
  const cal = result.skipRiskCalibration;
  const binRows = (cal?.bins || []).map(b => (
    `| [${b.lower.toFixed(1)}, ${b.upper.toFixed(1)}${b.bin === cal.bins.length - 1 ? ']' : ')'} | ${b.count} | ${fmt(b.meanPredicted)} | ${fmt(b.empiricalRate)} | ${fmt(b.absError)} |`
  ));

  return [
    '| Variant | Queries | Hit@10 | Hit@60 | NDCG@10 | MRR | Vectored top-10 share | Score gap (mean) |',
    '|---|---:|---:|---:|---:|---:|---:|---:|',
    ...variantRows,
    '',
    '| Variant | Slice | Queries | Hit@10 | Hit@60 | NDCG@10 | MRR |',
    '|---|---|---:|---:|---:|---:|---:|',
    ...sliceRows,
    '',
    `Skip-risk AUC: ${fmt(result.skipRiskAuc)} | ECE: ${fmt(cal?.ece)} | MCE: ${fmt(cal?.mce)} | Brier: ${fmt(cal?.brier)} (${result.skipRiskOutcomes} outcomes)`,
    '| Bin | Count | Mean predicted | Observed skip rate | |Gap| |',
    '|---|---:|---:|---:|---:|',
    ...binRows,
  ].join('\n');
}

function parseNonNegativeInt(raw, flag) {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw.trim())) {
    throw new Error(`${flag} must be a non-negative integer, got "${raw}"`);
  }
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value)) throw new Error(`${flag} is out of range: "${raw}"`);
  return value;
}

function parsePositiveInt(raw, flag) {
  const value = parseNonNegativeInt(raw, flag);
  if (value < 1) throw new Error(`${flag} must be a positive integer, got "${raw}"`);
  return value;
}

export function parseCliArgs(argv = []) {
  const options = {
    warmup: 20,
    profileRefreshEvents: 20,
    progress: true,
    help: false,
  };
  const valueFlags = new Set(['--events', '--songs', '--vectors', '--warmup', '--profile-refresh']);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
      return options;
    }
    if (arg === '--quiet') {
      options.progress = false;
      continue;
    }
    if (!arg.startsWith('--')) throw new Error(`Unexpected positional argument: ${arg}\n\n${USAGE}`);
    if (!valueFlags.has(arg)) throw new Error(`Unknown option: ${arg}\n\n${USAGE}`);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) {
      throw new Error(`Missing value for option: ${arg}\n\n${USAGE}`);
    }
    i += 1;
    if (arg === '--events') options.events = value;
    else if (arg === '--songs') options.songs = value;
    else if (arg === '--vectors') options.vectors = value;
    else if (arg === '--warmup') options.warmup = parseNonNegativeInt(value, '--warmup');
    else if (arg === '--profile-refresh') options.profileRefreshEvents = parsePositiveInt(value, '--profile-refresh');
  }
  if (!options.events) throw new Error(`Missing required option: --events\n\n${USAGE}`);
  return options;
}

async function readJsonFile(path, flag) {
  let rawText;
  try {
    rawText = await readFile(path, 'utf8');
  } catch (error) {
    throw new Error(`Cannot read ${flag} file "${path}": ${error.message}`);
  }
  try {
    return JSON.parse(rawText);
  } catch (error) {
    throw new Error(`Invalid JSON in ${flag} file "${path}": ${error.message}`);
  }
}

async function main() {
  const options = parseCliArgs(process.argv.slice(2));
  if (options.help) {
    console.log(USAGE);
    return;
  }
  const rawEventsPayload = await readJsonFile(options.events, '--events');
  const { embeddedSongs } = normalizeEventsInput(rawEventsPayload);
  let rawSongsPayload;
  if (options.songs) {
    rawSongsPayload = await readJsonFile(options.songs, '--songs');
  } else if (embeddedSongs) {
    rawSongsPayload = embeddedSongs;
  } else {
    throw new Error(`Missing required option: --songs (or pass an analytics export containing songs)\n\n${USAGE}`);
  }
  const vectorsPayload = options.vectors ? await readJsonFile(options.vectors, '--vectors') : undefined;
  const result = evaluateReplay({
    events: rawEventsPayload,
    songs: rawSongsPayload,
    vectors: vectorsPayload,
    warmup: options.warmup,
    profileRefreshEvents: options.profileRefreshEvents,
    progress: options.progress,
  });
  console.log(JSON.stringify(result, null, 2));
  console.error(markdownTable(result));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
