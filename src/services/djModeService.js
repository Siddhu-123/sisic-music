import { getSongKey } from '../songIdentity.js';
import {
  createSessionSteer,
  outcomeWeight,
} from './behaviourLearning.js';
import {
  buildContextualTasteProfile,
  currentSessionEvents,
  getPlaybackContext,
  rankContextualSongs,
} from './contextualRecommendationService.js';
import {
  MAX_TEMPO_STRETCH,
  barBeatsOf,
  beatSeconds,
  downbeatsBetween,
  hasBeatGrid,
  mixBars,
  semitonesForRate,
  tempoMatch,
} from './djBeatMath.js';
import { cosineSimilarity, getSongEmbedding } from './tasteEmbeddingService.js';
import { buildListeningMemory, recentlyStartedKeys } from './listeningMemory.js';

export const DJ_METADATA_VERSION = 2;
export const DJ_SKIP_HORIZON_SECONDS = 18;
export const DJ_SKIP_THRESHOLD = 0.62;
export const DJ_MAX_TEMPO_DELTA = 8;
// Key estimates from chroma templates are unreliable: on six real songs their confidence ranged 0.05-0.75.
// Below this a key is treated as unknown instead of gating (or approving) a mix on a guess.
export const DJ_MIN_KEY_CONFIDENCE = 0.35;
export const DJ_NEAR_TIE_DELTA = 0.055;
export const DJ_RANDOMIZATION_BUDGET = 0.55;

const START_EVENTS = new Set(['playback-start', 'playback-resume']);
const SKIP_EVENT = 'user-skip';
const PITCH_CLASSES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const ENHARMONIC = { DB: 'C#', EB: 'D#', GB: 'F#', AB: 'G#', BB: 'A#', CB: 'B', FB: 'E', 'E#': 'F', 'B#': 'C' };

const numberOrNull = value => {
  if (value == null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
};
const clamp = (value, min = 0, max = 1) => Math.max(min, Math.min(max, value));
const keyOf = song => song?.songKey || getSongKey(song || {});
const artistOf = song => String(song?.artist || '').trim().toLocaleLowerCase();
const genresOf = song => String(song?.genre || '').toLocaleLowerCase().split(/[,/|;&]+/).map(value => value.trim()).filter(Boolean);

export function normaliseTempo(value) {
  const bpm = numberOrNull(value);
  return bpm && bpm >= 40 && bpm <= 240 ? bpm : null;
}

export function normaliseMusicalKey(value) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  const camelot = raw.match(/^([1-9]|1[0-2])\s*([AB])$/i);
  if (camelot) {
    const minor = camelot[2].toUpperCase() === 'A';
    const roots = minor ? ['G#', 'D#', 'A#', 'F', 'C', 'G', 'D', 'A', 'E', 'B', 'F#', 'C#'] : ['B', 'F#', 'C#', 'G#', 'D#', 'A#', 'F', 'C', 'G', 'D', 'A', 'E'];
    return normaliseMusicalKey(`${roots[Number(camelot[1]) - 1]} ${minor ? 'minor' : 'major'}`);
  }
  const match = raw.match(/^([A-G])([#b♯♭]?)(?:\s*)?(maj(?:or)?|min(?:or)?|m)?$/i);
  if (!match) return null;
  const root = `${match[1].toUpperCase()}${match[2] === '♯' ? '#' : match[2] === '♭' ? 'b' : match[2] || ''}`;
  const canonicalRoot = ENHARMONIC[root.toUpperCase()] || root;
  const mode = /^m(in(or)?)?$/i.test(match[3] || '') ? 'minor' : 'major';
  if (!PITCH_CLASSES.includes(canonicalRoot)) return null;
  return { notation: `${canonicalRoot} ${mode}`, root: PITCH_CLASSES.indexOf(canonicalRoot), mode };
}

function harmonicCompatibility(sourceKey, candidateKey, candidateSemitones = 0) {
  const source = normaliseMusicalKey(sourceKey);
  const parsed = normaliseMusicalKey(candidateKey);
  if (!source || !parsed) return { available: false, score: 0, compatible: true };
  // Playing a track faster or slower on a turntable moves its pitch, so compare the key it will be heard in.
  const candidate = candidateSemitones ? { ...parsed, root: (parsed.root + Math.round(candidateSemitones) + 120) % 12 } : parsed;
  const distance = Math.min((source.root - candidate.root + 12) % 12, (candidate.root - source.root + 12) % 12);
  const same = distance === 0 && source.mode === candidate.mode;
  const relative = (source.mode !== candidate.mode && ((source.mode === 'major' && (candidate.root - source.root + 12) % 12 === 9) || (source.mode === 'minor' && (candidate.root - source.root + 12) % 12 === 3)));
  const fifth = distance === 5 || distance === 7;
  return { available: true, score: same ? 1 : relative ? .82 : fifth && source.mode === candidate.mode ? .7 : .18, compatible: same || relative || (fifth && source.mode === candidate.mode) };
}

// One observation per play, not per pause/resume. Incomplete and DJ-interrupted
// listens are censored: they are only evidence for windows actually heard.
export function buildSkipObservations(events = []) {
  const seen = new Set();
  const ordered = events.filter(event => {
    if (!event?.songKey) return false;
    const id = event.eventId || event.id;
    if (id && seen.has(id)) return false;
    if (id) seen.add(id);
    return true;
  }).sort((a, b) => (Date.parse(a.createdAt) || Number(a.createdAt) || 0) - (Date.parse(b.createdAt) || Number(b.createdAt) || 0));
  const active = new Map();
  const observations = [];
  for (const event of ordered) {
    const key = `${event.sessionId || ''}::${event.songKey}`;
    const position = Math.max(0, Number(event.positionSeconds ?? event.secondsPlayed) || 0);
    let observation = active.get(key);
    if (event.eventType === 'playback-start' || (!observation && START_EVENTS.has(event.eventType))) {
      observation = { ...event, entryPosition: position, position, skipped: false, complete: false, sought: false };
      observations.push(observation);
      active.set(key, observation);
    }
    if (!observation) continue; // Legacy skips without a start cannot supply a denominator.
    observation.position = Math.max(observation.position, position);
    if (event.eventType === 'playback-seek') observation.sought = true;
    const duration = Math.max(0, Number(event.durationSeconds) || 0);
    // A DJ crossfade out of a song that had nearly played through is a completion, not censored data.
    const djCompletion = event.eventType === 'dj-transition' && duration > 0 && position / duration >= 0.8;
    if (event.eventType === SKIP_EVENT || event.eventType === 'playback-complete' || djCompletion) {
      observation.skipped = event.eventType === SKIP_EVENT;
      observation.complete = !observation.skipped;
      observation.skipPosition = position;
      active.delete(key);
    } else if (['dj-transition', 'playback-stop', 'playback-stream-error'].includes(event.eventType)) active.delete(key);
  }
  return observations.filter(item => !item.sought);
}

function skipStatistics(observations, predicate, { positionSeconds, horizonSeconds }) {
  const starts = observations.filter(predicate);
  const terminal = starts.filter(item => item.skipped || item.complete);
  const skips = terminal.filter(item => item.skipped);
  const eligible = starts.filter(item => item.entryPosition <= positionSeconds && item.position >= positionSeconds
    && (item.position >= positionSeconds + horizonSeconds || item.skipped || item.complete));
  const inWindow = eligible.filter(item => item.skipped && item.skipPosition <= positionSeconds + horizonSeconds);
  return {
    starts: starts.length,
    skips: skips.length,
    windowSamples: eligible.length,
    windowSkips: inWindow.length,
    skipPositions: inWindow.map(item => item.skipPosition),
    skipRate: (skips.length + 1) / (terminal.length + 4),
    windowRate: (inWindow.length + .5) / (eligible.length + 2),
  };
}

export function predictSkipProbability({
  song,
  songs = [],
  songByKey = new Map(songs.map(item => [keyOf(item), item])),
  playbackEvents = [],
  observations = buildSkipObservations(playbackEvents),
  positionSeconds = 0,
  horizonSeconds = DJ_SKIP_HORIZON_SECONDS,
  now = Date.now(),
  currentContext = getPlaybackContext(now, typeof navigator === 'undefined' ? '' : navigator.userAgent),
} = {}) {
  const songKey = keyOf(song);
  const artist = artistOf(song);
  const genres = new Set(genresOf(song));
  const events = observations;
  const track = skipStatistics(events, event => event.songKey === songKey, { positionSeconds, horizonSeconds });
  const artistStats = skipStatistics(events, event => artist && artistOf(songByKey.get(event.songKey) || event) === artist, { positionSeconds, horizonSeconds });
  const genreStats = skipStatistics(events, event => {
    const eventGenres = genresOf(songByKey.get(event.songKey));
    return genres.size && eventGenres.some(genre => genres.has(genre));
  }, { positionSeconds, horizonSeconds });
  const contextStats = skipStatistics(events, event => {
    const context = event.context || {};
    return context.hour === currentContext.hour && context.deviceType === currentContext.deviceType;
  }, { positionSeconds, horizonSeconds });
  // A beta-smoothed population window rate supplies one prior observation for the
  // track. Excluding the track from the population avoids counting plays twice.
  const population = skipStatistics(events, event => event.songKey !== songKey, { positionSeconds, horizonSeconds });
  const prior = (population.windowSkips + 0.5) / (population.windowSamples + 2.5);
  const samples = track.windowSamples;
  const probability = Math.min(samples < 4 ? 0.49 : 1,
    (track.windowSkips + prior) / (track.windowSamples + 1));
  const positions = [...(track.skipPositions.length ? track.skipPositions : artistStats.skipPositions)].sort((a, b) => a - b);
  const predictedSkipAtSeconds = positions.length ? positions[Math.floor(positions.length / 2)] : positionSeconds + horizonSeconds;
  const reasons = [
    track.starts ? `track skip rate ${Math.round(track.skipRate * 100)}% (${track.skips}/${track.starts})` : 'no track history',
    artistStats.starts ? `artist history ${Math.round(artistStats.skipRate * 100)}%` : null,
    contextStats.starts ? `${currentContext.timeBucket} ${currentContext.deviceType} window ${Math.round(contextStats.windowRate * 100)}%` : null,
  ].filter(Boolean);
  return { probability, horizonSeconds, positionSeconds, predictedSkipAtSeconds, samples, reasons, features: { track, artist: artistStats, genre: genreStats, context: contextStats, population } };
}

function energyAt(song, position) {
  const windows = song?.djAudioWindows;
  if (Number.isFinite(position) && Array.isArray(windows)) {
    const window = windows.find(item => position >= item.startSeconds && position < item.startSeconds + 5);
    if (window) return numberOrNull(window.energy);
  }
  return numberOrNull(song?.energy);
}

export function transitionCacheKey(source, candidate, positionSeconds) {
  const fingerprint = [source?.bpm, source?.musicalKey, source?.keyConfidence, energyAt(source, positionSeconds), source?.loudnessLufs, source?.djMetadataVersion, candidate?.bpm, candidate?.musicalKey, candidate?.keyConfidence, energyAt(candidate, 0), candidate?.loudnessLufs, candidate?.djMetadataVersion, source?.djRhythm?.bpm, source?.djRhythm?.outroBpm, source?.djRhythm?.gridCoverage, candidate?.djRhythm?.bpm, candidate?.djRhythm?.startBpm, candidate?.djRhythm?.gridCoverage].map(value => value ?? '').join('|');
  return `${keyOf(source)}::${keyOf(candidate)}::${fingerprint}`;
}

// Tempo of each track at the moment of the mix. With a beat grid the local tempo at the outro and
// start is used (a track can drift), otherwise the single whole-track bpm from the v1 analysis.
function tempoPair(source, candidate, positionSeconds) {
  const out = source.djRhythm;
  const incoming = candidate.djRhythm;
  if (hasBeatGrid(out) && hasBeatGrid(incoming)) {
    const nearOutro = Number.isFinite(positionSeconds) && out.outroStart != null && positionSeconds >= out.outroStart - 20;
    return { grid: true, out: nearOutro && out.outroBpm ? out.outroBpm : out.bpm, incoming: incoming.startBpm || incoming.bpm };
  }
  return { grid: false, out: normaliseTempo(source.bpm), incoming: normaliseTempo(candidate.bpm) };
}

export function scoreDjTransition(source = {}, candidate = {}, positionSeconds, { similarity = null } = {}) {
  const pair = tempoPair(source, candidate, positionSeconds);
  const match = pair.grid ? tempoMatch(pair.out, pair.incoming) : null;
  const sourceTempo = pair.out;
  const candidateTempo = pair.incoming;
  const tempoDelta = sourceTempo && candidateTempo
    ? Math.abs(sourceTempo - (match ? candidateTempo * (2 ** match.octave) : candidateTempo))
    : null;
  const tempoScore = tempoDelta == null ? 0 : match ? clamp(1 - Math.abs(match.stretch) / MAX_TEMPO_STRETCH) : clamp(1 - tempoDelta / DJ_MAX_TEMPO_DELTA);
  const tempoAcceptable = match ? match.matchable : tempoDelta != null && tempoDelta <= DJ_MAX_TEMPO_DELTA;
  const shift = match?.matchable ? semitonesForRate(match.ratio) : 0;
  const key = harmonicCompatibility(source.keyConfidence != null && source.keyConfidence < DJ_MIN_KEY_CONFIDENCE ? null : source.musicalKey,
    candidate.keyConfidence != null && candidate.keyConfidence < DJ_MIN_KEY_CONFIDENCE ? null : candidate.musicalKey, shift);
  const sourceEnergy = energyAt(source, positionSeconds);
  const candidateEnergy = energyAt(candidate, 0);
  const sourceLoudness = numberOrNull(source.loudnessLufs);
  const candidateLoudness = numberOrNull(candidate.loudnessLufs);
  const energyScore = sourceEnergy == null || candidateEnergy == null ? null : clamp(1 - Math.abs(sourceEnergy - candidateEnergy) / .35);
  const loudnessScore = sourceLoudness == null || candidateLoudness == null ? null : clamp(1 - Math.abs(sourceLoudness - candidateLoudness) / 8);
  const similarityScore = similarity == null ? null : clamp(similarity);
  const available = [tempoDelta != null, key.available, energyScore != null, loudnessScore != null].filter(Boolean).length;
  // Timbre/style similarity is a soft preference (Kell & Tzanetakis, ISMIR 2013): it never makes a
  // mix acceptable on its own, and it is left out entirely when no comparable vectors exist.
  const weighted = [
    [tempoDelta != null, tempoScore, .52],
    [key.available, key.score, .28],
    [energyScore != null, energyScore, .12],
    [loudnessScore != null, loudnessScore, .08],
    [similarityScore != null, similarityScore, .14],
  ].filter(([present]) => present);
  const score = weighted.length ? weighted.reduce((sum, [, value, weight]) => sum + value * weight, 0) / weighted.reduce((sum, [, , weight]) => sum + weight, 0) : 0;
  const acceptable = tempoAcceptable && (!key.available || key.compatible);
  return {
    cacheKey: transitionCacheKey(source, candidate, positionSeconds), sourceSongKey: keyOf(source), candidateSongKey: keyOf(candidate),
    score, acceptable, available, tempoDelta, tempoScore, keyScore: key.available ? key.score : null, harmonicCompatible: key.available ? key.compatible : null,
    energyScore, loudnessScore, similarityScore,
    beatSync: Boolean(match?.matchable), tempoRatio: match?.matchable ? match.ratio : 1, tempoOctave: match?.octave ?? 0, keyShiftSemitones: shift,
    metadataVersion: DJ_METADATA_VERSION,
  };
}

// Style similarity in [0, 1] from the recommender's vectors. Learned-audio (timbre) vectors can be
// supplied by the caller through `similarityFor`; without them this is tag-space similarity.
function styleSimilarity(source, candidate) {
  try {
    const a = getSongEmbedding(source);
    const b = getSongEmbedding(candidate);
    return a && b ? (cosineSimilarity(a, b) + 1) / 2 : null;
  } catch {
    return null;
  }
}

export function buildDjSessionSteer(playbackEvents = [], songByKey = new Map()) {
  const sessionSteer = createSessionSteer();
  for (const event of currentSessionEvents(playbackEvents)) {
    const song = songByKey.get(event.songKey);
    const weight = outcomeWeight(event);
    if (song && weight) sessionSteer.observe(getSongEmbedding(song), weight);
  }
  return sessionSteer;
}

// Ranker needs only the start-of-track probability, so summarize each snapshot once.
const startSkipCache = new WeakMap();
function startSkipProbability(observations, songKey) {
  let summary = startSkipCache.get(observations);
  if (!summary) {
    summary = { samples: 0, skips: 0, tracks: new Map() };
    for (const item of observations) {
      if (!(item.entryPosition <= 0 && item.position >= 0
        && (item.position >= DJ_SKIP_HORIZON_SECONDS || item.skipped || item.complete))) continue;
      const track = summary.tracks.get(item.songKey) || { samples: 0, skips: 0 };
      track.samples++; summary.samples++;
      if (item.skipped && item.skipPosition <= DJ_SKIP_HORIZON_SECONDS) { track.skips++; summary.skips++; }
      summary.tracks.set(item.songKey, track);
    }
    startSkipCache.set(observations, summary);
  }
  const track = summary.tracks.get(songKey) || { samples: 0, skips: 0 };
  const prior = (summary.skips - track.skips + 0.5) / (summary.samples - track.samples + 2.5);
  return Math.min(track.samples < 4 ? 0.49 : 1, (track.skips + prior) / (track.samples + 1));
}

export function rankDjCandidates({ source, songs = [], similarityFor = styleSimilarity, playbackEvents = [], likedSongKeys = [], transitionScores = new Map(), positionSeconds, now = Date.now(), listeningMemory, currentContext = getPlaybackContext(now, typeof navigator === 'undefined' ? '' : navigator.userAgent), rankerWeights, observations = buildSkipObservations(playbackEvents), songByKey = new Map(songs.map(song => [keyOf(song), song])), sessionSteer = buildDjSessionSteer(playbackEvents, songByKey) } = {}) {
  const sourceKey = keyOf(source);
  const profile = buildContextualTasteProfile(songs, playbackEvents, { now, currentContext, likedSongKeys });
  const memory = listeningMemory || buildListeningMemory(playbackEvents, { now });
  const contextual = rankContextualSongs(songs.filter(song => song.driveFileId), {
    profile,
    likedSongKeys,
    excludeSongKeys: [sourceKey, ...recentlyStartedKeys(playbackEvents, { now })],
    playbackEvents,
    currentSong: source,
    now,
    limit: 60,
    rankerWeights,
    currentContext,
    listeningMemory: memory,
    appPick: true,
    sessionSteer,
  });
  return contextual.map((song, index) => {
    const transition = transitionScores.get(transitionCacheKey(source, song, positionSeconds)) || scoreDjTransition(source, song, positionSeconds, { similarity: similarityFor(source, song) });
    const skipRisk = startSkipProbability(observations, keyOf(song));
    const rawScore = song.tasteScore ?? song.recommendationScore ?? 0;
    // Match Up Next's 25% session-steer rerank in the same metadata space.
    const baseScore = sessionSteer.state ? 0.75 * rawScore + 0.25 * sessionSteer.score(getSongEmbedding(song)) : rawScore;
    return {
      song,
      contextualRank: index,
      contextualScore: baseScore,
      transition,
      skipRisk,
      score: baseScore + transition.score * .34 - (skipRisk * 0.22),
    };
  }).sort((a, b) => b.score - a.score || a.contextualRank - b.contextualRank);
}

export function chooseDjCandidate(ranked = [], { history = {}, random = Math.random } = {}) {
  if (!ranked.length) return null;
  const compatible = ranked.filter(item => item.transition.acceptable);
  // The fallback must be the recommender's first result, before DJ re-ranking.
  const pool = compatible.length ? compatible : [[...ranked].sort((a, b) => a.contextualRank - b.contextualRank)[0]];
  const fallback = compatible.length === 0;
  const topScore = pool[0].score;
  const recentKeys = new Set(history.candidateKeys || []);
  const nearTies = pool.filter(item => item.score >= topScore - DJ_NEAR_TIE_DELTA).slice(0, 3);
  const novel = nearTies.filter(item => !recentKeys.has(keyOf(item.song)));
  const candidates = novel.length ? novel : nearTies;
  const selected = candidates.length > 1 && random() < DJ_RANDOMIZATION_BUDGET
    ? candidates[Math.min(candidates.length - 1, Math.floor(random() * candidates.length))]
    : candidates[0];
  return { ...selected, fallback, poolSize: candidates.length, randomizationBudget: DJ_RANDOMIZATION_BUDGET };
}

export function chooseDjTransitionTime(prediction, duration, fadeSeconds, history = {}) {
  const earliest = prediction.positionSeconds + 1;
  // Without a finite early-skip ceiling, aim for the natural outro tail with enough headroom for timeupdate.
  if (!Number.isFinite(prediction.predictedSkipAtSeconds) || prediction.predictedSkipAtSeconds > duration) {
    const latestOutro = duration - fadeSeconds - 0.5;
    if (latestOutro < earliest) return null;
    const outroMargin = Math.min(duration * 0.25, Math.max(fadeSeconds + 1, 4));
    return Math.min(latestOutro, Math.max(earliest, duration - outroMargin));
  }
  const latest = Math.min(duration - fadeSeconds, prediction.predictedSkipAtSeconds - fadeSeconds);
  if (latest < earliest) return null;
  const recent = new Set(history.timingBuckets || []);
  // Vary earlier, never delay beyond the predicted skip to create variation.
  for (let position = latest; position >= earliest; position -= 5) {
    if (!recent.has(Math.floor(position / 5) * 5)) return position;
  }
  return earliest;
}

export function rememberDjTransition(history = {}, candidateSongKey, transitionAtSeconds, mixBarsUsed = null, styleUsed = null) {
  const timingBucket = Math.max(0, Math.floor(Number(transitionAtSeconds || 0) / 5) * 5);
  const styles = typeof styleUsed === 'string' && styleUsed
    ? [styleUsed, ...(history.styles || [])].slice(0, 3)
    : (history.styles || []).slice(0, 3);
  return {
    ...(mixBarsUsed ? { mixBars: [mixBarsUsed, ...(history.mixBars || [])].slice(0, 3) } : { mixBars: history.mixBars || [] }),
    candidateKeys: [candidateSongKey, ...(history.candidateKeys || []).filter(key => key !== candidateSongKey)].slice(0, 6),
    timingBuckets: [timingBucket, ...(history.timingBuckets || []).filter(bucket => bucket !== timingBucket)].slice(0, 4),
    styles,
  };
}

const MIX_BAR_CHOICES = [2, 4, 8, 16];

/**
 * How long this mix lasts, in bars, chosen from what both tracks' quiet ends allow. Rotates away from
 * the length used last time so consecutive transitions do not share a fingerprint (the listener
 * should not be able to predict the mix), while favouring the longer, smoother blends.
 */
export function pickMixBars(maxBars, history = {}, random = Math.random) {
  const allowed = MIX_BAR_CHOICES.filter(bars => bars <= maxBars);
  if (!allowed.length) return 2;
  const recent = new Set((history.mixBars || []).slice(0, 1));
  const fresh = allowed.filter(bars => !recent.has(bars));
  const pool = fresh.length ? fresh : allowed;
  const weights = pool.map(bars => Math.sqrt(bars));
  let pick = random() * weights.reduce((sum, weight) => sum + weight, 0);
  for (let index = 0; index < pool.length; index += 1) {
    pick -= weights[index];
    if (pick <= 0) return pool[index];
  }
  return pool.at(-1);
}

/**
 * Plans when to leave the current song and how to blend into `candidate`.
 *
 * Chooses between `beat-blend`, `filter-blend`, `echo-out`, and `cut` based on compatibility,
 * and rotates so consecutive transitions avoid repeating styles when an appropriate alternative exists.
 */
export function planDjMix({ source, candidate, positionSeconds, duration, prediction, transition, history = {}, fadeSeconds = 4, random = Math.random }) {
  const out = source?.djRhythm;
  const incoming = candidate?.djRhythm;
  const synced = Boolean(transition?.beatSync) && hasBeatGrid(out) && hasBeatGrid(incoming);

  if (!synced) {
    const outBeat = hasBeatGrid(out) ? beatSeconds(out) : null;
    const fadeSec = outBeat ? 2 * outBeat : 1.5;
    let transitionAtSeconds = null;
    if (outBeat) {
      const predictedSkip = prediction?.predictedSkipAtSeconds;
      const latestByEnd = duration - fadeSec - 0.5;
      const latestBySkip = Number.isFinite(predictedSkip) ? predictedSkip - fadeSec : Infinity;
      const abrupt = Boolean(out.abruptEnd === true || out.outroBars === 0);
      const wanted = Math.min(Number.isFinite(out.outroStart) && !abrupt ? out.outroStart : Infinity, latestBySkip, latestByEnd);
      const earliest = positionSeconds + 1;
      const bars_ = downbeatsBetween(out, earliest, Math.max(earliest, wanted));
      const recent = new Set(history.timingBuckets || []);
      const eligible = bars_.filter(time => time <= latestByEnd);
      const fresh = [...eligible].reverse().find(time => !recent.has(Math.floor(time / 5) * 5));
      transitionAtSeconds = fresh ?? eligible.at(-1) ?? null;
    }
    if (transitionAtSeconds == null) {
      transitionAtSeconds = chooseDjTransitionTime(prediction, duration, fadeSec, history);
    }
    return {
      beatSync: false,
      transitionAtSeconds,
      crossfadeSeconds: fadeSec,
      style: 'echo-out',
      styleReason: 'tempos cannot be matched',
    };
  }

  const outBeat = beatSeconds(out);
  const barSeconds = outBeat * barBeatsOf(out);
  const abrupt = Boolean(out.abruptEnd === true || out.outroBars === 0);
  const bars = pickMixBars(mixBars({ outroBars: abrupt ? 0 : out.outroBars, introBars: incoming.introBars, wantedBars: 16 }), history, random);
  const mixSeconds = bars * barSeconds;
  const predictedSkip = prediction?.predictedSkipAtSeconds;
  // PlaybackController clamps beat-synced crossfades to >= 2 s, so reserve at least that much tail.
  const latestByEnd = duration - Math.max(2, mixSeconds) - 0.5;
  const latestBySkip = Number.isFinite(predictedSkip) ? predictedSkip - mixSeconds : Infinity;
  // Prefer leaving where the outro begins; never later than the skip we are trying to beat.
  const wanted = Math.min(Number.isFinite(out.outroStart) && !abrupt ? out.outroStart : Infinity, latestBySkip, latestByEnd);
  const earliest = positionSeconds + 1;
  const bars_ = downbeatsBetween(out, earliest, Math.max(earliest, wanted));
  const recent = new Set(history.timingBuckets || []);
  const eligible = bars_.filter(time => time <= latestByEnd);
  const fresh = [...eligible].reverse().find(time => !recent.has(Math.floor(time / 5) * 5));
  let transitionAtSeconds = fresh ?? eligible.at(-1) ?? null;

  if (transitionAtSeconds == null) {
    if (abrupt) {
      const cutBars = downbeatsBetween(out, earliest, duration - 0.06);
      if (cutBars.length) {
        const cutTime = cutBars.at(-1);
        return {
          beatSync: true,
          transitionAtSeconds: cutTime,
          crossfadeSeconds: 0.06,
          mixBars: 0,
          style: 'cut',
          styleReason: 'abrupt end with no usable mix length',
          tempoRatio: transition.tempoRatio,
          tempoOctave: transition.tempoOctave,
          keyShiftSemitones: transition.keyShiftSemitones,
          outroAligned: false,
        };
      }
    }
    return {
      beatSync: false,
      transitionAtSeconds: chooseDjTransitionTime(prediction, duration, fadeSeconds, history),
      crossfadeSeconds: fadeSeconds,
      style: 'echo-out',
      styleReason: 'tempos cannot be matched',
    };
  }

  const keysClash = transition.harmonicCompatible === false;
  let style = keysClash ? 'filter-blend' : 'beat-blend';
  let styleReason = keysClash ? 'keys clash' : 'keys compatible or unknown';

  const previousStyle = history.styles?.[0];
  if (style === previousStyle) {
    if (random() < 0.7) {
      if (style === 'beat-blend') {
        style = 'filter-blend';
        styleReason = 'rotation alternative to beat-blend';
      } else {
        style = 'beat-blend';
        styleReason = 'rotation alternative to filter-blend';
      }
    }
  }

  return {
    beatSync: true,
    transitionAtSeconds,
    crossfadeSeconds: mixSeconds,
    mixBars: bars,
    style,
    styleReason,
    tempoRatio: transition.tempoRatio,
    tempoOctave: transition.tempoOctave,
    keyShiftSemitones: transition.keyShiftSemitones,
    outroAligned: Number.isFinite(out.outroStart) && Math.abs(transitionAtSeconds - out.outroStart) < barSeconds / 2,
  };
}
