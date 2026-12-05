import { getSongKey, normalizeText } from '../songIdentity.js';
import { outcomeWeight } from './behaviourLearning.js';
import { getSongEmbedding } from './tasteEmbeddingService.js';
import { resolveEmbeddingMetadata, validateAndNormalizeVector } from './contextualRecommendationService.js';
import { getSongGenres, getSongMoods } from './exploreService.js';
import {
  calibrateRawCosineFallback,
  createPercentileRanker,
  formatPercentile,
  parseFiniteNumber,
  percentileRankFromSorted,
} from './matchCalibration.js';

export const GALAXY_MAX_CLUSTERS = 8;
const GENERIC_LABELS = new Set(['Open format', 'Discovery']);
const DAY_MS = 24 * 60 * 60 * 1000;

function resolveSongAudioVector(song, gemmaVectors) {
  const key = song?.songKey || getSongKey(song);
  const gemma = key && gemmaVectors?.get?.(key);
  if (gemma?.vector) {
    const dims = gemma.dimensions || gemma.vector.length;
    const vector = validateAndNormalizeVector(gemma.vector, dims);
    if (vector) return { model: gemma.embeddingModel || 'embeddinggemma-2', dimensions: dims, vector, packRevision: gemma.packRevision };
  }
  const inline = resolveEmbeddingMetadata(song);
  if (inline?.vectorType === 'learned-audio' && !gemmaVectors?.size) {
    const vector = validateAndNormalizeVector(inline.vector, inline.dimensions);
    if (vector) return { model: inline.model, dimensions: inline.dimensions, vector };
  }
  return null;
}

/**
 * Picks ONE vector space for the whole map. Learned-audio embeddings are
 * used when enough songs share the same model and size; otherwise every
 * song uses the metadata embedding. Mixing spaces would make distances meaningless.
 */
export function chooseGalaxySpace(songs = [], { preference = 'auto', minAudioSongs = 12, minAudioShare = 0.25, gemmaVectors = null } = {}) {
  const groups = new Map();
  for (const song of songs) {
    const resolved = resolveSongAudioVector(song, gemmaVectors);
    if (!resolved) continue;
    const { model, dimensions, packRevision } = resolved;
    const id = `${model}|${dimensions}|${packRevision || ''}`;
    if (!groups.has(id)) groups.set(id, { model, dimensions, ...(packRevision ? { packRevision } : {}), items: [] });
    groups.get(id).items.push({ song, vector: resolved.vector });
  }
  const best = [...groups.values()].sort((a, b) => b.items.length - a.items.length)[0];
  const audioAvailable = Boolean(best && best.items.length >= Math.max(minAudioSongs, songs.length * minAudioShare));
  const audio = audioAvailable ? {
    model: best.model,
    dimensions: best.dimensions,
    count: best.items.length,
    ...(best.packRevision ? { packRevision: best.packRevision } : {}),
  } : null;

  if (audioAvailable && preference !== 'metadata') {
    return { mode: 'audio', audio, items: best.items, excluded: songs.length - best.items.length };
  }
  return {
    mode: 'metadata',
    audio,
    items: songs.map(song => ({ song, vector: getSongEmbedding(song) })),
    excluded: 0,
  };
}

// Small deterministic PRNG so the same library always draws the same map.
function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function squaredDistance(a, b) {
  let sum = 0;
  for (let i = 0; i < a.length; i++) {
    const delta = a[i] - b[i];
    sum += delta * delta;
  }
  return sum;
}

/** k-means with k-means++ seeding (seeded, so stable) that stops once assignments settle. */
export function clusterVectors(vectors = [], { k: requestedK, maxClusters = GALAXY_MAX_CLUSTERS, iterations = 24, seed = 7 } = {}) {
  const n = vectors.length;
  if (!n) return { assignments: [], k: 0 };
  const k = Math.max(1, Math.min(n, maxClusters, requestedK || Math.round(Math.sqrt(n / 2)) || 1));
  const random = mulberry32(seed + n);
  const centroids = [Float32Array.from(vectors[Math.floor(random() * n)])];
  const nearest = vectors.map(vector => squaredDistance(vector, centroids[0]));
  while (centroids.length < k) {
    const total = nearest.reduce((sum, value) => sum + value, 0);
    let target = random() * total;
    let index = 0;
    while (index < n - 1 && target > nearest[index]) {
      target -= nearest[index];
      index++;
    }
    if (!total) index = centroids.length % n;
    centroids.push(Float32Array.from(vectors[index]));
    vectors.forEach((vector, i) => { nearest[i] = Math.min(nearest[i], squaredDistance(vector, centroids.at(-1))); });
  }

  const dims = vectors[0].length;
  const assignments = new Array(n).fill(-1);
  for (let iteration = 0; iteration < iterations; iteration++) {
    let changed = false;
    vectors.forEach((vector, i) => {
      let best = 0;
      let bestDistance = Infinity;
      centroids.forEach((centroid, c) => {
        const distance = squaredDistance(vector, centroid);
        if (distance < bestDistance) { bestDistance = distance; best = c; }
      });
      if (assignments[i] !== best) { assignments[i] = best; changed = true; }
    });
    if (!changed) break;
    const sums = centroids.map(() => new Float32Array(dims));
    const counts = new Array(k).fill(0);
    vectors.forEach((vector, i) => {
      counts[assignments[i]]++;
      for (let d = 0; d < dims; d++) sums[assignments[i]][d] += vector[d];
    });
    sums.forEach((sum, c) => {
      if (!counts[c]) return;
      for (let d = 0; d < dims; d++) centroids[c][d] = sum[d] / counts[c];
    });
  }

  // Renumber clusters largest-first so colours and legend order are stable.
  const sizes = new Map();
  assignments.forEach(c => sizes.set(c, (sizes.get(c) || 0) + 1));
  const order = [...sizes.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0]).map(([c]) => c);
  const remap = new Map(order.map((c, index) => [c, index]));
  return { assignments: assignments.map(c => remap.get(c)), k: order.length };
}

function principalAxis(centered, dims, seed, previous) {
  const axis = new Float32Array(dims);
  for (let d = 0; d < dims; d++) axis[d] = Math.sin((d + 1) * seed) + 0.01;
  for (let iteration = 0; iteration < 16; iteration++) {
    for (const prior of previous) {
      let projection = 0;
      for (let d = 0; d < dims; d++) projection += axis[d] * prior[d];
      for (let d = 0; d < dims; d++) axis[d] -= projection * prior[d];
    }
    const next = new Float32Array(dims);
    for (const row of centered) {
      let dot = 0;
      for (let d = 0; d < dims; d++) dot += row[d] * axis[d];
      for (let d = 0; d < dims; d++) next[d] += dot * row[d];
    }
    let norm = 0;
    for (let d = 0; d < dims; d++) norm += next[d] * next[d];
    norm = Math.sqrt(norm) || 1;
    for (let d = 0; d < dims; d++) axis[d] = next[d] / norm;
  }
  return axis;
}

/** PCA to three axes for any vector size (64D metadata or 200D audio). */
export function projectTo3D(vectors = []) {
  if (!vectors.length) return [];
  const dims = vectors[0].length;
  const mean = new Float32Array(dims);
  vectors.forEach(vector => { for (let d = 0; d < dims; d++) mean[d] += vector[d] / vectors.length; });
  const centered = vectors.map(vector => Float32Array.from(vector, (value, d) => value - mean[d]));
  const axes = [];
  for (let axis = 1; axis <= 3; axis++) axes.push(principalAxis(centered, dims, axis, axes));
  return centered.map(row => axes.map(axis => {
    let sum = 0;
    for (let d = 0; d < dims; d++) sum += row[d] * axis[d];
    return sum;
  }));
}

const FRAME_SHELL = 1.2;

/**
 * Centres the 5th-95th percentile box of each axis, pulls far outliers onto
 * a shell, and returns points inside the unit sphere, so the whole cloud
 * stays on screen at any rotation and a few outliers can't squash the rest.
 */
export function frameCoordinates(coords = []) {
  if (!coords.length) return [];
  const frames = [0, 1, 2].map(axis => {
    const values = coords.map(point => point[axis]).sort((a, b) => a - b);
    const low = values[Math.floor((values.length - 1) * 0.05)];
    const high = values[Math.ceil((values.length - 1) * 0.95)];
    return { centre: (low + high) / 2, spread: (high - low) / 2 || 1 };
  });
  return coords.map(point => {
    const scaled = point.map((value, axis) => (value - frames[axis].centre) / frames[axis].spread);
    const length = Math.hypot(...scaled);
    const pull = length > FRAME_SHELL ? FRAME_SHELL / length : 1;
    return scaled.map(value => (value * pull) / FRAME_SHELL);
  });
}

function energyLabel(energy) {
  if (energy === null || !Number.isFinite(energy)) return '';
  if (energy >= 0.7) return 'High energy';
  if (energy >= 0.42) return 'Mid-groove';
  return 'Low-key chill';
}

function tallyClusterLabels(counts, labels) {
  const seen = new Set();
  for (const label of labels) {
    const key = normalizeText(label);
    if (!key || GENERIC_LABELS.has(label) || seen.has(key)) continue;
    seen.add(key);
    if (!counts.has(key)) counts.set(key, { label, count: 0 });
    counts.get(key).count++;
  }
}

export function appendClusterDetail(label, detail) {
  const words = new Set(normalizeText(label).split(' '));
  return !detail || normalizeText(detail).split(' ').some(word => words.has(word))
    ? label
    : `${label} · ${detail}`;
}

const byCount = ([, a], [, b]) => b.count - a.count;

function describeCluster(songs) {
  const facets = new Map();
  const leadArtists = new Map();
  const traits = new Map();
  for (const song of songs) {
    const songFacets = [...getSongGenres(song), ...getSongMoods(song)];
    const artists = String(song.artist || '')
      .split(/\s*(?:[,;&]|\b(?:feat(?:uring)?|ft)\b\.?)\s*/i)
      .map(artist => artist.trim())
      .filter(Boolean);
    const year = Number(song.year || String(song.releaseDate || '').slice(0, 4));
    const era = Number.isInteger(year) && year >= 1000 ? `${Math.floor(year / 10) * 10}s` : '';
    const energy = parseFiniteNumber(song.energy);
    tallyClusterLabels(facets, songFacets);
    tallyClusterLabels(leadArtists, artists.slice(0, 1));
    tallyClusterLabels(traits, [...songFacets, ...artists, energyLabel(energy), era]);
  }
  const [, facet] = [...facets].sort(byCount)[0] || [];
  const [, artist] = [...leadArtists].sort(byCount)[0] || [];
  let label = artist?.count > 1 ? artist.label : 'Mixed';
  if (facet?.count >= Math.max(2, songs.length * 0.25)) {
    label = facet.label;
    if (artist?.count >= Math.max(2, songs.length * 0.2)) {
      label = appendClusterDetail(label, artist.label);
    }
  }
  const rankedTraits = new Map([...traits].sort(byCount).map(([key, { label, count }]) => (
    [key, { label, share: count / songs.length }]
  )));
  return { label, traits: rankedTraits };
}

/** Names a cluster after its most common mood/genre, falling back to its top artist. */
export function labelCluster(songs = []) {
  return describeCluster(songs).label;
}

/** Uses each cluster's most common distinguishing trait before numbering duplicates. */
export function labelClusters(songGroups) {
  const clusters = songGroups.map(describeCluster);
  const byLabel = new Map();
  for (const cluster of clusters) {
    const key = normalizeText(cluster.label);
    if (!byLabel.has(key)) byLabel.set(key, []);
    byLabel.get(key).push(cluster);
  }

  const usedLabels = new Set(byLabel.keys());
  const named = new Map();
  const labels = clusters.map(cluster => {
    const peers = byLabel.get(normalizeText(cluster.label)).filter(peer => peer !== cluster);
    if (!peers.length) return cluster.label;

    const strongerThanPeer = ([key, trait], peer) => trait.share > (peer.traits.get(key)?.share || 0);
    const traits = [...cluster.traits];
    const identicalPeer = peers.find(peer => named.has(peer) && peer.traits.size === traits.length
      && traits.every(([key, trait]) => peer.traits.get(key)?.share === trait.share));
    if (identicalPeer) return named.get(identicalPeer);

    // Prefer a trait that stands out against every peer, then one that separates a subset.
    const unique = traits.filter(trait => peers.every(peer => strongerThanPeer(trait, peer)));
    const shared = traits.filter(trait => !unique.includes(trait) && peers.some(peer => strongerThanPeer(trait, peer)));
    for (const [, trait] of [...unique, ...shared]) {
      const label = appendClusterDetail(cluster.label, trait.label);
      const key = normalizeText(label);
      if (usedLabels.has(key)) continue;
      usedLabels.add(key);
      named.set(cluster, label);
      return label;
    }
    named.set(cluster, cluster.label);
    return cluster.label;
  });

  // Reserve descriptive labels before adding any numbered fallbacks.
  const seen = new Set();
  return labels.map(label => {
    const key = normalizeText(label);
    if (!seen.has(key)) {
      seen.add(key);
      return label;
    }
    let number = 2;
    while (usedLabels.has(normalizeText(`${label} ${number}`))) number++;
    const fallback = `${label} ${number}`;
    usedLabels.add(normalizeText(fallback));
    return fallback;
  });
}

/** Everything the galaxy view needs: one consistent space, clusters, framed 3D points and labels. */
export function buildGalaxy(songs = [], options = {}) {
  const space = chooseGalaxySpace(songs, options);
  const vectors = space.items.map(item => item.vector);
  const { assignments } = clusterVectors(vectors, options);
  const coords = frameCoordinates(projectTo3D(vectors));
  const points = space.items.map((item, index) => ({
    ...item.song,
    songKey: item.song.songKey || getSongKey(item.song),
    clusterId: assignments[index],
    x: coords[index][0],
    y: coords[index][1],
    z: coords[index][2],
  }));
  const byCluster = new Map();
  points.forEach(point => {
    if (!byCluster.has(point.clusterId)) byCluster.set(point.clusterId, []);
    byCluster.get(point.clusterId).push(point);
  });
  const clusters = [...byCluster.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([clusterId, songs]) => ({ clusterId, songs }));
  const labels = labelClusters(clusters.map(cluster => cluster.songs));
  clusters.forEach((cluster, index) => { cluster.label = labels[index]; });
  return { mode: space.mode, audio: space.audio, excluded: space.excluded, points, clusters };
}

function cosine(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let sum = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const va = a[i];
    const vb = b[i];
    sum += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  if (!(denom > 1e-12)) return 0;
  return Math.max(-1, Math.min(1, sum / denom));
}

function addWeighted(target, vec, weight) {
  if (!vec || !weight || vec.length !== target.length) return;
  for (let i = 0; i < target.length; i++) target[i] += vec[i] * weight;
}

function unitFloat32(arr) {
  let sumSq = 0;
  for (let i = 0; i < arr.length; i++) sumSq += arr[i] * arr[i];
  const norm = Math.sqrt(sumSq);
  if (!(norm > 1e-8)) return null;
  const out = new Float32Array(arr.length);
  for (let i = 0; i < arr.length; i++) out[i] = arr[i] / norm;
  return out;
}

function percentileRange(values, loP = 0.08, hiP = 0.94) {
  if (!values.length) return { lo: 0, hi: 1 };
  const sorted = [...values].sort((a, b) => a - b);
  const lo = sorted[Math.floor((sorted.length - 1) * loP)];
  const hi = sorted[Math.ceil((sorted.length - 1) * hiP)];
  return { lo, hi: hi > lo + 1e-6 ? hi : lo + 1e-6 };
}

/**
 * Computes per-song taste focus, recent-vs-baseline interest shift, status labels,
 * and constellation neighbor links without mutating or re-clustering 3D geometry.
 */
export function computeGalaxyTasteOverlay(points = [], {
  mode = 'metadata',
  gemmaVectors = null,
  playbackEvents = [],
  likedSongKeys = [],
  currentSong = null,
  recentDays = 7,
  now = Date.now(),
} = {}) {
  if (!points.length) {
    return {
      metricsByKey: new Map(),
      edges: [],
      clusterSummary: new Map(),
      hasSignal: false,
      anchorIndex: -1,
      anchorSongKey: null,
      anchorTrack: null,
    };
  }

  const vectors = new Array(points.length);
  const vectorByKey = new Map();
  let dims = 0;
  let activeModel = null;
  for (let i = 0; i < points.length; i++) {
    const point = points[i];
    const resolved = mode === 'audio' ? resolveSongAudioVector(point, gemmaVectors) : null;
    if (mode === 'audio') {
      if (!resolved?.vector?.length) continue;
      if (!dims) {
        dims = resolved.vector.length;
        activeModel = resolved.model;
      }
      if (resolved.vector.length !== dims || (activeModel && resolved.model !== activeModel)) continue;
      vectors[i] = resolved.vector;
      vectorByKey.set(point.songKey, resolved.vector);
    } else {
      const vec = getSongEmbedding(point);
      if (vec?.length) {
        if (!dims) dims = vec.length;
        if (vec.length === dims) {
          vectors[i] = vec;
          vectorByKey.set(point.songKey, vec);
        }
      }
    }
  }

  const likedSet = new Set(likedSongKeys || []);
  const songStats = new Map();
  const ensureStat = key => {
    let row = songStats.get(key);
    if (!row) {
      row = { positive: 0, recentPositive: 0, negative: 0, plays: 0, skips: 0, lastAt: 0 };
      songStats.set(key, row);
    }
    return row;
  };

  const refNow = Number.isFinite(now) ? now : Date.now();
  const recentCutoff = refNow - (recentDays * DAY_MS);

  const baselineAcc = new Float32Array(dims || 1);
  const recentAcc = new Float32Array(dims || 1);
  let baselineMass = 0;
  let recentMass = 0;

  for (const event of playbackEvents || []) {
    const key = event?.songKey;
    if (!key) continue;
    const stat = ensureStat(key);
    if (event.eventType === 'playback-start' || event.eventType === 'playback-replay') stat.plays += 1;
    if (event.eventType === 'user-skip') stat.skips += 1;
    const ts = typeof event?.createdAt === 'number' ? event.createdAt : Date.parse(event?.createdAt);
    const hasValidTs = Number.isFinite(ts);
    const eventTime = hasValidTs ? ts : refNow;
    const isRecent = hasValidTs && eventTime >= recentCutoff;
    if (eventTime > stat.lastAt) stat.lastAt = eventTime;

    const w = outcomeWeight(event);
    const vec = vectorByKey.get(key);
    if (w > 0) {
      const decay = Math.pow(0.5, Math.max(0, refNow - eventTime) / (21 * DAY_MS));
      const mass = w * decay;
      stat.positive += mass;
      if (isRecent) stat.recentPositive += w;
      if (vec && vec.length === dims) {
        addWeighted(baselineAcc, vec, mass);
        baselineMass += mass;
        if (isRecent) {
          addWeighted(recentAcc, vec, w);
          recentMass += w;
        }
      }
    } else if (w < 0) {
      stat.negative += Math.abs(w);
      if (vec && vec.length === dims && isRecent) {
        addWeighted(recentAcc, vec, w * 0.45);
      }
    }
  }

  for (const point of points) {
    const key = point.songKey;
    const vec = vectorByKey.get(key);
    const isLiked = likedSet.has(key);
    const curatedCount = Array.isArray(point.playlistKeys)
      ? point.playlistKeys.filter(pk => pk && pk !== '__listening_history__').length
      : 0;
    const bonus = (isLiked ? 0.9 : 0) + (!isLiked && curatedCount ? Math.min(0.45, 0.25 + 0.1 * (curatedCount - 1)) : 0);
    if (bonus > 0) {
      ensureStat(key).positive += bonus;
      if (vec && vec.length === dims) {
        addWeighted(baselineAcc, vec, bonus);
        baselineMass += bonus;
      }
    }
  }

  const currentKey = currentSong ? (currentSong.songKey || getSongKey(currentSong)) : '';
  const currentVec = currentKey ? vectorByKey.get(currentKey) : null;
  if (currentVec && currentVec.length === dims) {
    addWeighted(recentAcc, currentVec, Math.max(1.2, recentMass * 0.35 + 1.2));
    recentMass += 1.2;
  }

  const baselineVec = baselineMass > 0 ? unitFloat32(baselineAcc) : null;
  const recentVec = recentMass > 0 ? unitFloat32(recentAcc) : baselineVec;
  const hasSignal = Boolean(baselineVec || recentVec);

  const rawFocus = new Float32Array(points.length);
  const rawShift = new Float32Array(points.length);
  for (let i = 0; i < points.length; i++) {
    const vec = vectors[i];
    const stat = songStats.get(points[i].songKey);
    const simBase = (baselineVec && vec) ? cosine(vec, baselineVec) : 0;
    const simRecent = (recentVec && vec) ? cosine(vec, recentVec) : simBase;
    const netPos = stat ? Math.min(1.5, stat.positive - 0.65 * stat.negative) : 0;
    const isSkipped = Boolean(stat && stat.skips > 0 && stat.negative >= stat.positive);
    rawFocus[i] = hasSignal
      ? (0.62 * simRecent) + (0.38 * simBase) + (0.16 * netPos) + (stat?.recentPositive ? 0.14 : 0) - (isSkipped ? 0.32 : 0)
      : 0.5;
    rawShift[i] = hasSignal
      ? (simRecent - simBase) + (stat?.recentPositive ? 0.16 : 0) - (isSkipped ? 0.28 : 0)
      : 0;
  }

  const focusRange = percentileRange(rawFocus, 0.12, 0.94);
  const minRawFocus = rawFocus.length ? Math.min(...rawFocus) : 0;
  const maxRawFocus = rawFocus.length ? Math.max(...rawFocus) : 1;
  const rawFocusSpan = Math.max(1, maxRawFocus - minRawFocus + 1);
  const shiftMag = Math.max(0.08, ...rawShift.map(v => Math.abs(v)));
  const metricsByKey = new Map();
  const clusterSummary = new Map();
  const focusEntries = [];

  for (let i = 0; i < points.length; i++) {
    const point = points[i];
    const stat = songStats.get(point.songKey);
    const isCurrent = Boolean(currentKey && point.songKey === currentKey);
    const isLiked = likedSet.has(point.songKey);
    const isSkipped = Boolean(stat && stat.skips > 0 && stat.negative > stat.positive);
    const normFocus = hasSignal
      ? Math.max(0.06, Math.min(1, (rawFocus[i] - focusRange.lo) / (focusRange.hi - focusRange.lo)))
      : null;
    const focus = hasSignal
      ? (isCurrent ? 1 : (isSkipped ? Math.min(0.22, normFocus * 0.4) : normFocus))
      : null;
    const focusRankScore = hasSignal
      ? (isCurrent ? maxRawFocus + rawFocusSpan : (isSkipped ? rawFocus[i] - rawFocusSpan : rawFocus[i]))
      : null;
    const delta = hasSignal ? Math.max(-1, Math.min(1, rawShift[i] / shiftMag)) : null;

    let status = 'core';
    if (isCurrent) status = 'playing';
    else if (isSkipped) status = 'skipped';
    else if (hasSignal && focus < 0.34) status = delta < -0.22 ? 'fading' : 'dim';
    else if (hasSignal && (delta > 0.24 || (stat?.recentPositive > 0 && focus >= 0.55))) status = 'rising';
    else if (hasSignal && delta < -0.26) status = 'fading';

    const deltaPct = delta !== null ? Math.round(delta * 100) : null;
    const canonicalPlays = parseFiniteNumber(point.playCount);
    const entry = {
      focus,
      focusPct: null,
      delta,
      deltaPct,
      status,
      similarity: null,
      similarityPct: null,
      matchPct: null,
      plays: stat?.plays || 0,
      canonicalPlays,
      skips: stat?.skips || 0,
      isLiked,
    };
    metricsByKey.set(point.songKey, entry);
    if (focusRankScore !== null) focusEntries.push({ entry, score: focusRankScore });

    let summary = clusterSummary.get(point.clusterId);
    if (!summary) {
      summary = { sumFocus: 0, count: 0, risingCount: 0, coreCount: 0 };
      clusterSummary.set(point.clusterId, summary);
    }
    if (focus !== null) {
      summary.sumFocus += focus;
      summary.count += 1;
      if (focus >= 0.6) summary.coreCount += 1;
    }
    if (status === 'rising') summary.risingCount += 1;
  }

  if (hasSignal && focusEntries.length > 0) {
    const focusRanker = createPercentileRanker(focusEntries.map(item => item.score));
    for (const { entry, score } of focusEntries) {
      entry.focusPct = percentileRankFromSorted(focusRanker, score);
    }
  }

  // Constellation bridge links from current playing track (or strongest focus anchor) to top neighbors
  const edges = [];
  let anchorIndex = currentKey ? points.findIndex(p => p.songKey === currentKey) : -1;
  if (anchorIndex < 0 && hasSignal) {
    let bestF = -1;
    for (let i = 0; i < points.length; i++) {
      const f = metricsByKey.get(points[i].songKey)?.focus ?? 0;
      if (f > bestF) { bestF = f; anchorIndex = i; }
    }
  }
  const anchorPoint = anchorIndex >= 0 ? points[anchorIndex] : null;
  const anchorSongKey = anchorPoint ? anchorPoint.songKey : (currentKey || null);
  const anchorTrack = anchorPoint?.track || currentSong?.track || null;
  let anchorVec = anchorIndex >= 0 ? vectors[anchorIndex] : null;
  if (!anchorVec && currentSong && dims) {
    if (mode === 'audio') {
      const resolvedAnchor = resolveSongAudioVector(currentSong, gemmaVectors);
      if (resolvedAnchor?.vector?.length === dims && (!activeModel || resolvedAnchor.model === activeModel)) {
        anchorVec = resolvedAnchor.vector;
      }
    } else {
      const metaAnchor = getSongEmbedding(currentSong);
      if (metaAnchor?.length === dims) anchorVec = metaAnchor;
    }
  }

  let similarityPoolSize = 0;
  if (anchorVec && anchorVec.length === dims) {
    const anchorG = mode === 'audio' && anchorSongKey ? gemmaVectors?.get?.(anchorSongKey) : null;
    const candidateSims = [];
    for (let i = 0; i < points.length; i++) {
      const vec = vectors[i];
      if (!vec || vec.length !== dims) continue;
      const key = points[i].songKey;
      const entry = metricsByKey.get(key);
      if (!entry) continue;
      if (key === anchorSongKey) {
        entry.similarity = 1;
        entry.similarityPct = 100;
        entry.matchPct = 100;
        continue;
      }
      let sim = cosine(anchorVec, vec);
      if (mode === 'audio' && anchorG?.endVector) {
        const candG = gemmaVectors?.get?.(key);
        if (
          candG?.startVector
          && anchorG.endVector.length === candG.startVector.length
          && (!anchorG.embeddingModel || !candG.embeddingModel || anchorG.embeddingModel === candG.embeddingModel)
        ) {
          sim = (0.55 * sim) + (0.45 * cosine(anchorG.endVector, candG.startVector));
        }
      }
      entry.similarity = sim;
      candidateSims.push({ entry, sim });
    }

    const simRanker = createPercentileRanker(candidateSims.map(item => item.sim));
    similarityPoolSize = simRanker.length;
    for (const { entry, sim } of candidateSims) {
      const similarityPct = simRanker.length >= 2
        ? percentileRankFromSorted(simRanker, sim)
        : calibrateRawCosineFallback(sim);
      entry.similarityPct = similarityPct;
      entry.matchPct = similarityPct;
    }

    const scoredNeighbors = [];
    for (let i = 0; i < points.length; i++) {
      if (i === anchorIndex || !vectors[i] || vectors[i].length !== dims) continue;
      const focusBonus = (metricsByKey.get(points[i].songKey)?.focus ?? 0.5) * 0.22;
      scoredNeighbors.push({ index: i, score: cosine(anchorVec, vectors[i]) + focusBonus });
    }
    scoredNeighbors.sort((a, b) => b.score - a.score);
    for (const nbr of scoredNeighbors.slice(0, 7)) {
      edges.push([anchorIndex >= 0 ? anchorIndex : 0, nbr.index, Math.max(0.2, Math.min(1, nbr.score))]);
    }
  }

  return {
    metricsByKey,
    edges,
    clusterSummary,
    hasSignal,
    anchorIndex,
    anchorSongKey,
    anchorTrack,
    similarityPoolSize,
  };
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

export function formatNextPathValue({ metric, highlightMode = 'focus', hasSignal = false } = {}) {
  if (!metric) return null;
  if (highlightMode === 'shift') {
    if (!hasSignal || !Number.isFinite(metric.delta)) return null;
    const pct = Math.round(metric.delta * 100);
    return pct > 0 ? `+${pct}%` : `${pct}%`;
  }
  if (Number.isFinite(metric.similarityPct)) return formatPercentile(metric.similarityPct);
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
  const genres = getSongGenres(point).filter(label => !GENERIC_LABELS.has(label));
  const moods = getSongMoods(point).filter(label => !GENERIC_LABELS.has(label));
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
