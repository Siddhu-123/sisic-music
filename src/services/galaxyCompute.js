import { getSongKey, normalizeText } from '../songIdentity.js';
import { outcomeWeight } from './behaviourLearning.js';
import { getSongEmbedding } from './tasteEmbeddingService.js';
import { resolveEmbeddingMetadata } from './contextualRecommendationService.js';
import { getSongGenres, getSongMoods } from './exploreService.js';
import {
  calibrateRawCosineFallback,
  createPercentileRanker,
  parseFiniteNumber,
  percentileRankFromSorted,
} from './matchCalibration.js';

export const GALAXY_MAX_CLUSTERS = 8;
const GENERIC_LABELS = new Set(['Open format', 'Discovery']);
const DAY_MS = 24 * 60 * 60 * 1000;
const FRAME_SHELL = 1.2;
const MAX_NORMALIZED_LABEL_CACHE = 12000;

const normalizedLabelCache = new Map();
const songLabelMetaCache = new WeakMap();
const validatedGemmaVectorCache = new WeakMap();
const validatedInlineVectorCache = new WeakMap();
const sourceSongByPointCache = new WeakMap();

export function getSourceSong(point) {
  return (point && sourceSongByPointCache.get(point)) || point;
}

function normalizeLabelText(label) {
  const str = String(label || '');
  let cached = normalizedLabelCache.get(str);
  if (cached !== undefined) return cached;
  cached = normalizeText(str);
  if (normalizedLabelCache.size >= MAX_NORMALIZED_LABEL_CACHE) {
    normalizedLabelCache.clear();
  }
  normalizedLabelCache.set(str, cached);
  return cached;
}

function validateAndNormalizeUnit(vector, expectedDimensions) {
  if (!vector || (!Array.isArray(vector) && !ArrayBuffer.isView(vector))) return null;
  const length = vector.length;
  if (length === 0) return null;
  if (expectedDimensions != null && length !== expectedDimensions) return null;
  let sumSq = 0;
  for (let i = 0; i < length; i++) {
    const val = Number(vector[i]);
    if (!Number.isFinite(val)) return null;
    sumSq += val * val;
  }
  const norm = Math.sqrt(sumSq);
  if (norm === 0) return null;
  if (Math.abs(norm - 1.0) < 1e-4) {
    return vector;
  }
  const normalized = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    normalized[i] = vector[i] / norm;
  }
  return normalized;
}

function getValidatedGemmaVector(gemma) {
  const dims = gemma.dimensions || gemma.vector.length;
  const cached = validatedGemmaVectorCache.get(gemma);
  if (cached && cached.vectorRef === gemma.vector && cached.dims === dims) {
    return cached.normalized;
  }
  const normalized = validateAndNormalizeUnit(gemma.vector, dims);
  validatedGemmaVectorCache.set(gemma, { vectorRef: gemma.vector, dims, normalized });
  return normalized;
}

export function resolveSongAudioVector(song, gemmaVectors) {
  const key = song?.songKey || getSongKey(song);
  const gemma = key && gemmaVectors?.get?.(key);
  if (gemma?.vector) {
    const dims = gemma.dimensions || gemma.vector.length;
    const vector = getValidatedGemmaVector(gemma);
    if (vector) {
      return {
        model: gemma.embeddingModel || 'embeddinggemma-2',
        dimensions: dims,
        vector,
        packRevision: gemma.packRevision,
      };
    }
  }
  if (!gemmaVectors?.size) {
    const inline = resolveEmbeddingMetadata(song);
    if (inline?.vectorType === 'learned-audio') {
      let vector;
      if (song && typeof song === 'object') {
        const cached = validatedInlineVectorCache.get(song);
        if (cached && cached.vectorRef === inline.vector && cached.dims === inline.dimensions) {
          vector = cached.normalized;
        } else {
          vector = validateAndNormalizeUnit(inline.vector, inline.dimensions);
          validatedInlineVectorCache.set(song, { vectorRef: inline.vector, dims: inline.dimensions, normalized: vector });
        }
      } else {
        vector = validateAndNormalizeUnit(inline.vector, inline.dimensions);
      }
      if (vector) return { model: inline.model, dimensions: inline.dimensions, vector };
    }
  }
  return null;
}

function chooseGalaxySpaceInternal(songs = [], {
  preference = 'auto',
  minAudioSongs = 12,
  minAudioShare = 0.25,
  gemmaVectors = null,
} = {}) {
  const groups = new Map();
  for (let i = 0; i < songs.length; i++) {
    const song = songs[i];
    const resolved = resolveSongAudioVector(song, gemmaVectors);
    if (!resolved) continue;
    const { model, dimensions, packRevision } = resolved;
    const id = `${model}|${dimensions}|${packRevision || ''}`;
    let group = groups.get(id);
    if (!group) {
      group = {
        model,
        dimensions,
        ...(packRevision ? { packRevision } : {}),
        items: [],
        indices: [],
      };
      groups.set(id, group);
    }
    group.items.push({ song, vector: resolved.vector });
    group.indices.push(i);
  }
  let best = null;
  for (const group of groups.values()) {
    if (!best || group.items.length > best.items.length) {
      best = group;
    }
  }
  const audioAvailable = Boolean(best && best.items.length >= Math.max(minAudioSongs, songs.length * minAudioShare));
  const audio = audioAvailable ? {
    model: best.model,
    dimensions: best.dimensions,
    count: best.items.length,
    ...(best.packRevision ? { packRevision: best.packRevision } : {}),
  } : null;

  if (audioAvailable && preference !== 'metadata') {
    return {
      mode: 'audio',
      audio,
      items: best.items,
      indices: Int32Array.from(best.indices),
      excluded: songs.length - best.items.length,
    };
  }
  const items = new Array(songs.length);
  const indices = new Int32Array(songs.length);
  for (let i = 0; i < songs.length; i++) {
    items[i] = { song: songs[i], vector: getSongEmbedding(songs[i]) };
    indices[i] = i;
  }
  return {
    mode: 'metadata',
    audio,
    items,
    indices,
    excluded: 0,
  };
}

/**
 * Picks ONE vector space for the whole map. Learned-audio embeddings are
 * used when enough songs share the same model and size; otherwise every
 * song uses the metadata embedding. Mixing spaces would make distances meaningless.
 */
export function chooseGalaxySpace(songs = [], options = {}) {
  const { mode, audio, items, excluded } = chooseGalaxySpaceInternal(songs, options);
  return { mode, audio, items, excluded };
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

function squaredDistance(a, b, dims) {
  let sum = 0;
  for (let i = 0; i < dims; i++) {
    const delta = a[i] - b[i];
    sum += delta * delta;
  }
  return sum;
}

function clusterVectorsTyped(vectors = [], {
  k: requestedK,
  maxClusters = GALAXY_MAX_CLUSTERS,
  iterations = 24,
  seed = 7,
} = {}) {
  const n = vectors.length;
  if (!n) return { assignments: new Int32Array(0), k: 0 };
  const dims = vectors[0].length;
  const k = Math.max(1, Math.min(n, maxClusters, requestedK || Math.round(Math.sqrt(n / 2)) || 1));
  const random = mulberry32(seed + n);
  const centroids = [Float32Array.from(vectors[Math.floor(random() * n)])];
  const nearest = new Float64Array(n);
  const firstCentroid = centroids[0];
  for (let i = 0; i < n; i++) {
    nearest[i] = squaredDistance(vectors[i], firstCentroid, dims);
  }
  while (centroids.length < k) {
    let total = 0;
    for (let i = 0; i < n; i++) total += nearest[i];
    let target = random() * total;
    let index = 0;
    while (index < n - 1 && target > nearest[index]) {
      target -= nearest[index];
      index++;
    }
    if (!total) index = centroids.length % n;
    const latest = Float32Array.from(vectors[index]);
    centroids.push(latest);
    for (let i = 0; i < n; i++) {
      const dist = squaredDistance(vectors[i], latest, dims);
      if (dist < nearest[i]) nearest[i] = dist;
    }
  }

  const assignments = new Int32Array(n);
  assignments.fill(-1);
  const sums = new Array(k);
  for (let c = 0; c < k; c++) sums[c] = new Float32Array(dims);
  const counts = new Int32Array(k);

  for (let iteration = 0; iteration < iterations; iteration++) {
    let changed = false;
    for (let i = 0; i < n; i++) {
      const vector = vectors[i];
      let best = 0;
      let bestDistance = Infinity;
      for (let c = 0; c < k; c++) {
        const distance = squaredDistance(vector, centroids[c], dims);
        if (distance < bestDistance) {
          bestDistance = distance;
          best = c;
        }
      }
      if (assignments[i] !== best) {
        assignments[i] = best;
        changed = true;
      }
    }
    if (!changed) break;
    counts.fill(0);
    for (let c = 0; c < k; c++) sums[c].fill(0);
    for (let i = 0; i < n; i++) {
      const c = assignments[i];
      counts[c]++;
      const sum = sums[c];
      const vector = vectors[i];
      for (let d = 0; d < dims; d++) sum[d] += vector[d];
    }
    for (let c = 0; c < k; c++) {
      const count = counts[c];
      if (!count) continue;
      const sum = sums[c];
      const centroid = centroids[c];
      for (let d = 0; d < dims; d++) centroid[d] = sum[d] / count;
    }
  }

  // Renumber clusters largest-first so colours and legend order are stable.
  const sizes = new Map();
  for (let i = 0; i < n; i++) {
    const c = assignments[i];
    sizes.set(c, (sizes.get(c) || 0) + 1);
  }
  const order = [...sizes.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0]).map(([c]) => c);
  const remap = new Int32Array(k);
  for (let index = 0; index < order.length; index++) {
    remap[order[index]] = index;
  }
  const remapped = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    remapped[i] = remap[assignments[i]];
  }
  return { assignments: remapped, k: order.length };
}

/** k-means with k-means++ seeding (seeded, so stable) that stops once assignments settle. */
export function clusterVectors(vectors = [], options = {}) {
  const { assignments, k } = clusterVectorsTyped(vectors, options);
  return { assignments: Array.from(assignments), k };
}

function principalAxis(centered, dims, seed, previous) {
  const n = centered.length;
  const axis = new Float32Array(dims);
  const next = new Float32Array(dims);
  for (let d = 0; d < dims; d++) axis[d] = Math.sin((d + 1) * seed) + 0.01;
  for (let iteration = 0; iteration < 16; iteration++) {
    for (let p = 0; p < previous.length; p++) {
      const prior = previous[p];
      let projection = 0;
      for (let d = 0; d < dims; d++) projection += axis[d] * prior[d];
      for (let d = 0; d < dims; d++) axis[d] -= projection * prior[d];
    }
    next.fill(0);
    for (let i = 0; i < n; i++) {
      const row = centered[i];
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
  const n = vectors.length;
  if (!n) return [];
  const dims = vectors[0].length;
  const mean = new Float32Array(dims);
  for (let i = 0; i < n; i++) {
    const vector = vectors[i];
    for (let d = 0; d < dims; d++) mean[d] += vector[d] / n;
  }
  const centered = new Array(n);
  for (let i = 0; i < n; i++) {
    const vector = vectors[i];
    const row = new Float32Array(dims);
    for (let d = 0; d < dims; d++) row[d] = vector[d] - mean[d];
    centered[i] = row;
  }
  const axes = [];
  for (let axis = 1; axis <= 3; axis++) axes.push(principalAxis(centered, dims, axis, axes));
  const ax0 = axes[0];
  const ax1 = axes[1];
  const ax2 = axes[2];
  const projected = new Array(n);
  for (let i = 0; i < n; i++) {
    const row = centered[i];
    let s0 = 0;
    let s1 = 0;
    let s2 = 0;
    for (let d = 0; d < dims; d++) {
      const v = row[d];
      s0 += v * ax0[d];
      s1 += v * ax1[d];
      s2 += v * ax2[d];
    }
    projected[i] = [s0, s1, s2];
  }
  return projected;
}

function frameCoordinatesFlat(coords = []) {
  const n = coords.length;
  if (!n) return new Float64Array(0);
  const centres = new Float64Array(3);
  const spreads = new Float64Array(3);
  const values = new Float64Array(n);
  const loIdx = Math.floor((n - 1) * 0.05);
  const hiIdx = Math.ceil((n - 1) * 0.95);
  for (let axis = 0; axis < 3; axis++) {
    for (let i = 0; i < n; i++) values[i] = coords[i][axis];
    values.sort();
    const low = values[loIdx];
    const high = values[hiIdx];
    centres[axis] = (low + high) / 2;
    spreads[axis] = (high - low) / 2 || 1;
  }
  const out = new Float64Array(n * 3);
  const c0 = centres[0];
  const c1 = centres[1];
  const c2 = centres[2];
  const s0 = spreads[0];
  const s1 = spreads[1];
  const s2 = spreads[2];
  for (let i = 0; i < n; i++) {
    const p = coords[i];
    const x = (p[0] - c0) / s0;
    const y = (p[1] - c1) / s1;
    const z = (p[2] - c2) / s2;
    const length = Math.hypot(x, y, z);
    const scale = (length > FRAME_SHELL ? FRAME_SHELL / length : 1) / FRAME_SHELL;
    const base = i * 3;
    out[base] = x * scale;
    out[base + 1] = y * scale;
    out[base + 2] = z * scale;
  }
  return out;
}

/**
 * Centres the 5th-95th percentile box of each axis, pulls far outliers onto
 * a shell, and returns points inside the unit sphere, so the whole cloud
 * stays on screen at any rotation and a few outliers can't squash the rest.
 */
export function frameCoordinates(coords = []) {
  const n = coords.length;
  if (!n) return [];
  const flat = frameCoordinatesFlat(coords);
  const out = new Array(n);
  for (let i = 0; i < n; i++) {
    const base = i * 3;
    out[i] = [flat[base], flat[base + 1], flat[base + 2]];
  }
  return out;
}

export function energyLabel(energy) {
  if (energy === null || !Number.isFinite(energy)) return '';
  if (energy >= 0.7) return 'High energy';
  if (energy >= 0.42) return 'Mid-groove';
  return 'Low-key chill';
}

function buildUniqueLabelEntries(labels) {
  const seen = new Set();
  const entries = [];
  for (let i = 0; i < labels.length; i++) {
    const label = labels[i];
    const key = normalizeLabelText(label);
    if (!key || GENERIC_LABELS.has(label) || seen.has(key)) continue;
    seen.add(key);
    entries.push({ key, label });
  }
  return entries;
}

function computeSongLabelMeta(song) {
  const genres = Array.isArray(song._galaxyGenres) ? song._galaxyGenres : getSongGenres(song);
  const moods = Array.isArray(song._galaxyMoods) ? song._galaxyMoods : getSongMoods(song);
  const songFacets = [...genres, ...moods];
  const artists = String(song.artist || '')
    .split(/\s*(?:[,;&]|\b(?:feat(?:uring)?|ft)\b\.?)\s*/i)
    .map(artist => artist.trim())
    // "Unknown Artist" is the placeholder for songs with no artist; never name a cluster after it.
    .filter(artist => artist && !/^unknown artist$/i.test(artist));
  const year = Number(song.year || String(song.releaseDate || '').slice(0, 4));
  const era = Number.isInteger(year) && year >= 1000 ? `${Math.floor(year / 10) * 10}s` : '';
  const energy = parseFiniteNumber(song.energy);
  const facets = buildUniqueLabelEntries(songFacets);
  const leadArtistList = buildUniqueLabelEntries(artists.slice(0, 1));
  const traits = buildUniqueLabelEntries([...songFacets, ...artists, energyLabel(energy), era]);
  return {
    artist: song.artist,
    track: song.track,
    genre: song.genre,
    year: song.year,
    releaseDate: song.releaseDate,
    energy: song.energy,
    facets,
    leadArtist: leadArtistList[0] || null,
    traits,
  };
}

function getSongLabelMeta(song) {
  if (!song || typeof song !== 'object') return computeSongLabelMeta(song || {});
  const cached = songLabelMetaCache.get(song);
  if (
    cached
    && cached.artist === song.artist
    && cached.track === song.track
    && cached.genre === song.genre
    && cached.year === song.year
    && cached.releaseDate === song.releaseDate
    && cached.energy === song.energy
  ) {
    return cached;
  }
  const meta = computeSongLabelMeta(song);
  songLabelMetaCache.set(song, meta);
  return meta;
}

function tallyPrecomputedLabels(counts, entries) {
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const existing = counts.get(entry.key);
    if (existing) existing.count++;
    else counts.set(entry.key, { label: entry.label, count: 1 });
  }
}

export function appendClusterDetail(label, detail) {
  const words = new Set(normalizeLabelText(label).split(' '));
  return !detail || normalizeLabelText(detail).split(' ').some(word => words.has(word))
    ? label
    : `${label} · ${detail}`;
}

const byCount = ([, a], [, b]) => b.count - a.count;

function describeCluster(songs) {
  const facets = new Map();
  const leadArtists = new Map();
  const traits = new Map();
  for (let i = 0; i < songs.length; i++) {
    const meta = getSongLabelMeta(songs[i]);
    tallyPrecomputedLabels(facets, meta.facets);
    if (meta.leadArtist) {
      const existing = leadArtists.get(meta.leadArtist.key);
      if (existing) existing.count++;
      else leadArtists.set(meta.leadArtist.key, { label: meta.leadArtist.label, count: 1 });
    }
    tallyPrecomputedLabels(traits, meta.traits);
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
  const rankedTraits = new Map([...traits].sort(byCount).map(([key, { label: traitLabel, count }]) => (
    [key, { label: traitLabel, share: count / songs.length }]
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
    const key = normalizeLabelText(cluster.label);
    if (!byLabel.has(key)) byLabel.set(key, []);
    byLabel.get(key).push(cluster);
  }

  const usedLabels = new Set(byLabel.keys());
  const named = new Map();
  const labels = clusters.map(cluster => {
    const peers = byLabel.get(normalizeLabelText(cluster.label)).filter(peer => peer !== cluster);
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
      const key = normalizeLabelText(label);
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
    const key = normalizeLabelText(label);
    if (!seen.has(key)) {
      seen.add(key);
      return label;
    }
    let number = 2;
    while (usedLabels.has(normalizeLabelText(`${label} ${number}`))) number++;
    const fallback = `${label} ${number}`;
    usedLabels.add(normalizeLabelText(fallback));
    return fallback;
  });
}

/**
 * Pure worker-ready galaxy compute: produces transferable typed arrays and
 * compact cluster labels without cloning full song records into points.
 */
export function computeGalaxyWorkerRaw(songs = [], options = {}) {
  const space = chooseGalaxySpaceInternal(songs, options);
  const count = space.items.length;
  const vectors = new Array(count);
  for (let i = 0; i < count; i++) vectors[i] = space.items[i].vector;
  const { assignments } = clusterVectorsTyped(vectors, options);
  const coords = frameCoordinatesFlat(projectTo3D(vectors));

  const byCluster = new Map();
  for (let i = 0; i < count; i++) {
    const clusterId = assignments[i];
    let bucket = byCluster.get(clusterId);
    if (!bucket) {
      bucket = [];
      byCluster.set(clusterId, bucket);
    }
    bucket.push(space.items[i].song);
  }
  const clusterEntries = [...byCluster.entries()].sort((a, b) => a[0] - b[0]);
  const labels = labelClusters(clusterEntries.map(([, groupSongs]) => groupSongs));
  const clustersMeta = clusterEntries.map(([clusterId], index) => ({
    clusterId,
    label: labels[index],
  }));

  return {
    mode: space.mode,
    audio: space.audio,
    excluded: space.excluded,
    indices: space.indices,
    assignments,
    coords,
    clustersMeta,
  };
}

/** Reconstructs the public buildGalaxy shape on the main thread from transferred arrays. */
export function hydrateGalaxyFromWorker(songs = [], raw = {}) {
  const {
    mode = 'metadata',
    audio = null,
    excluded = 0,
    indices = [],
    assignments = [],
    coords = [],
    clustersMeta = [],
  } = raw;
  const count = indices.length;
  const points = new Array(count);
  const byCluster = new Map();

  for (let i = 0; i < count; i++) {
    const song = songs[indices[i]];
    const clusterId = assignments[i];
    const base = i * 3;
    const point = {
      ...song,
      songKey: song.songKey || getSongKey(song),
      clusterId,
      x: coords[base],
      y: coords[base + 1],
      z: coords[base + 2],
    };
    sourceSongByPointCache.set(point, song);
    points[i] = point;
    let bucket = byCluster.get(clusterId);
    if (!bucket) {
      bucket = [];
      byCluster.set(clusterId, bucket);
    }
    bucket.push(point);
  }

  const clusters = clustersMeta.map(({ clusterId, label }) => ({
    clusterId,
    songs: byCluster.get(clusterId) || [],
    label,
  }));

  return { mode, audio, excluded, points, clusters };
}

/** Everything the galaxy view needs: one consistent space, clusters, framed 3D points and labels. */
export function buildGalaxy(songs = [], options = {}) {
  const raw = computeGalaxyWorkerRaw(songs, options);
  return hydrateGalaxyFromWorker(songs, raw);
}

export function cosine(a, b) {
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
  const sorted = Float32Array.from(values).sort();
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
    if (mode === 'audio') {
      const resolved = resolveSongAudioVector(point, gemmaVectors);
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

  for (let i = 0; i < points.length; i++) {
    const point = points[i];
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
  let minRawFocus = rawFocus.length ? rawFocus[0] : 0;
  let maxRawFocus = rawFocus.length ? rawFocus[0] : 1;
  let shiftMag = 0.08;
  for (let i = 0; i < rawFocus.length; i++) {
    const f = rawFocus[i];
    if (f < minRawFocus) minRawFocus = f;
    if (f > maxRawFocus) maxRawFocus = f;
    const absShift = Math.abs(rawShift[i]);
    if (absShift > shiftMag) shiftMag = absShift;
  }
  const rawFocusSpan = Math.max(1, maxRawFocus - minRawFocus + 1);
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
    for (let i = 0; i < focusEntries.length; i++) {
      const { entry, score } = focusEntries[i];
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
    for (let i = 0; i < candidateSims.length; i++) {
      const { entry, sim } = candidateSims[i];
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

/**
 * Packs a gemmaVectors Map into a single contiguous Float32Array so the worker
 * receives one transferable buffer per vector-map revision instead of cloning
 * thousands of arrays repeatedly.
 */
export function packVectorsForWorker(gemmaVectors) {
  if (!gemmaVectors?.size) {
    return {
      keys: [],
      models: [],
      packRevisions: [],
      dims: new Uint16Array(0),
      buffer: new Float32Array(0),
      transfer: [],
    };
  }
  const entries = [];
  let totalFloats = 0;
  for (const [key, entry] of gemmaVectors.entries()) {
    const vec = entry?.vector;
    if (!vec || !vec.length) continue;
    const d = entry.dimensions || vec.length;
    if (d !== vec.length) continue;
    entries.push([key, entry, vec, d]);
    totalFloats += d;
  }
  const count = entries.length;
  const keys = new Array(count);
  const models = new Array(count);
  const packRevisions = new Array(count);
  const dims = new Uint16Array(count);
  const buffer = new Float32Array(totalFloats);
  let offset = 0;
  for (let i = 0; i < count; i++) {
    const [key, entry, vec, d] = entries[i];
    keys[i] = key;
    models[i] = entry.embeddingModel || 'embeddinggemma-2';
    packRevisions[i] = entry.packRevision || '';
    dims[i] = d;
    buffer.set(vec, offset);
    offset += d;
  }
  return {
    keys,
    models,
    packRevisions,
    dims,
    buffer,
    transfer: [dims.buffer, buffer.buffer],
  };
}

/**
 * Packs lightweight song descriptors (with precomputed genres/moods and optional
 * inline vectors in a single transferable Float32Array) for worker execution.
 */
export function packSongsForWorker(songs = [], { includeInlineVectors = false } = {}) {
  const descriptors = new Array(songs.length);
  let totalInlineFloats = 0;
  const inlineDims = includeInlineVectors ? new Uint16Array(songs.length) : null;
  const inlineRaw = includeInlineVectors ? new Array(songs.length) : null;

  for (let i = 0; i < songs.length; i++) {
    const song = songs[i];
    const source = getSourceSong(song);
    const desc = {
      songKey: song.songKey || getSongKey(song),
      track: song.track,
      artist: song.artist,
      album: song.album,
      genre: song.genre,
      year: song.year,
      releaseDate: song.releaseDate,
      energy: song.energy,
      _galaxyGenres: getSongGenres(source),
      _galaxyMoods: getSongMoods(source),
    };
    if (song.vectorType !== undefined) desc.vectorType = song.vectorType;
    if (song.embeddingType !== undefined) desc.embeddingType = song.embeddingType;
    if (song.model !== undefined) desc.model = song.model;
    if (song.embeddingModel !== undefined) desc.embeddingModel = song.embeddingModel;
    if (song.dimensions !== undefined) desc.dimensions = song.dimensions;
    if (song.embeddingDimensions !== undefined) desc.embeddingDimensions = song.embeddingDimensions;
    if (song.provider !== undefined) desc.provider = song.provider;
    if (song.embeddingProvider !== undefined) desc.embeddingProvider = song.embeddingProvider;
    if (song.modelVersion !== undefined) desc.modelVersion = song.modelVersion;

    if (includeInlineVectors) {
      const vec = Array.isArray(song.vector) || ArrayBuffer.isView(song.vector)
        ? song.vector
        : (Array.isArray(song.embedding) || ArrayBuffer.isView(song.embedding) ? song.embedding : null);
      if (vec?.length) {
        inlineDims[i] = vec.length;
        inlineRaw[i] = vec;
        totalInlineFloats += vec.length;
      }
    }
    descriptors[i] = desc;
  }

  let inlineBuffer = null;
  const transfer = [];
  if (includeInlineVectors && totalInlineFloats > 0) {
    inlineBuffer = new Float32Array(totalInlineFloats);
    let offset = 0;
    for (let i = 0; i < songs.length; i++) {
      const vec = inlineRaw[i];
      if (!vec) continue;
      inlineBuffer.set(vec, offset);
      offset += vec.length;
    }
    transfer.push(inlineDims.buffer, inlineBuffer.buffer);
  }

  return {
    songs: descriptors,
    inlineDims: inlineBuffer ? inlineDims : null,
    inlineBuffer,
    transfer,
  };
}

/**
 * Creates a pure stateful message handler for galaxy.worker.js. Keeping this pure
 * allows unit tests to verify worker caching, sync reuse, and output parity directly.
 */
export function createGalaxyWorkerHandler() {
  let cachedVectorsId = 0;
  let cachedVectorsMap = null;
  let cachedSongsId = -1;
  let cachedSongs = null;

  return function handleGalaxyWorkerMessage(message = {}) {
    const { type, requestId } = message;

    if (type === 'sync-vectors') {
      const { vectorsId = 0, keys = [], models = [], packRevisions = [], dims = [], buffer } = message;
      const map = new Map();
      let offset = 0;
      for (let i = 0; i < keys.length; i++) {
        const d = dims[i];
        const vec = buffer.subarray(offset, offset + d);
        offset += d;
        const entry = {
          songKey: keys[i],
          embeddingModel: models[i],
          dimensions: d,
          vector: vec,
        };
        if (packRevisions[i]) entry.packRevision = packRevisions[i];
        map.set(keys[i], entry);
      }
      cachedVectorsId = vectorsId;
      cachedVectorsMap = map;
      return { reply: { type: 'synced-vectors', requestId, vectorsId }, transfer: [] };
    }

    if (type === 'sync-songs') {
      const { songsId, songs = [], inlineDims = null, inlineBuffer = null } = message;
      if (inlineBuffer && inlineDims) {
        let offset = 0;
        for (let i = 0; i < songs.length; i++) {
          const d = inlineDims[i];
          if (d > 0) {
            songs[i].vector = inlineBuffer.subarray(offset, offset + d);
            offset += d;
          }
        }
      }
      cachedSongsId = songsId;
      cachedSongs = songs;
      return { reply: { type: 'synced-songs', requestId, songsId }, transfer: [] };
    }

    if (type === 'build-galaxy') {
      const {
        songsId,
        vectorsId = 0,
        subsetIndices = null,
        preference = 'auto',
        maxClusters = GALAXY_MAX_CLUSTERS,
        iterations = 24,
        seed = 7,
        minAudioSongs = 12,
        minAudioShare = 0.25,
      } = message;

      if (songsId !== cachedSongsId || !cachedSongs || (vectorsId > 0 && vectorsId !== cachedVectorsId)) {
        return {
          reply: {
            type: 'error',
            requestId,
            code: 'SYNC_REQUIRED',
            error: 'Galaxy worker dataset sync required.',
          },
          transfer: [],
        };
      }

      const vectorsMap = vectorsId > 0 ? cachedVectorsMap : null;
      let targetSongs = cachedSongs;
      if (subsetIndices) {
        targetSongs = new Array(subsetIndices.length);
        for (let i = 0; i < subsetIndices.length; i++) {
          targetSongs[i] = cachedSongs[subsetIndices[i]];
        }
      }

      const raw = computeGalaxyWorkerRaw(targetSongs, {
        preference,
        gemmaVectors: vectorsMap,
        maxClusters,
        iterations,
        seed,
        minAudioSongs,
        minAudioShare,
      });

      return {
        reply: {
          type: 'galaxy-result',
          requestId,
          ...raw,
        },
        transfer: [
          raw.indices.buffer,
          raw.assignments.buffer,
          raw.coords.buffer,
        ],
      };
    }

    return {
      reply: { type: 'error', requestId, error: `Unknown galaxy worker message: ${type}` },
      transfer: [],
    };
  };
}
