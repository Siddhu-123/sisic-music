import { getSongKey } from '../songIdentity.js';
import {
  cosineSimilarity,
  EMBEDDING_DIMENSIONS,
  getSongEmbedding,
} from './tasteEmbeddingService.js';
import { buildInterests, interestAffinity } from './tasteInterests.js';
import { createSessionSteer, outcomeWeight } from './behaviourLearning.js';
import { buildListeningMemory, isCompletion, isCoolingDown, memoryPenalty, recentlyStartedKeys } from './listeningMemory.js';

export const PLAYBACK_SESSION_GAP_MS = 20 * 60 * 1000;
export function currentSessionEvents(events = [], gapMs = PLAYBACK_SESSION_GAP_MS) {
  const sorted = [...events].filter(event => Number.isFinite(Date.parse(event?.createdAt)))
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  let start = 0;
  for (let i = 1; i < sorted.length; i++) {
    if (Date.parse(sorted[i].createdAt) - Date.parse(sorted[i - 1].createdAt) > gapMs) start = i;
  }
  return sorted.slice(start);
}

export const PLAYBACK_START_EVENT_TYPES = Object.freeze(['playback-start', 'playback-resume']);

const DAY_MS = 24 * 60 * 60 * 1000;
const APP_PICKERS = ['autoplay', 'dj', 'radio'];
// How quickly "what you were just listening to" fades into long-term taste.
const SEQUENCE_HALF_LIFE_MS = 6 * 60 * 60 * 1000;
// A time-of-day vector starts from long-term taste and moves toward that
// bucket's own listening only as sessions accumulate (CoSeRNN: context matters
// most, and is noisiest, in rarely seen contexts). This many sessions' worth of prior.
const CONTEXT_PRIOR_SESSIONS = 2;

function finiteNumber(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function timestampValue(value, fallback = 0) {
  if (value instanceof Date) return finiteNumber(value.getTime(), fallback);
  if (typeof value === 'number') return finiteNumber(value, fallback);
  const parsed = Date.parse(value);
  if (Number.isFinite(parsed)) return parsed;
  return finiteNumber(value, fallback);
}

function normaliseContext(context = {}, timestamp = Date.now(), userAgent = '') {
  const base = getPlaybackContext(timestamp, userAgent);
  const custom = context && typeof context === 'object' ? context : {};
  return {
    ...base,
    ...custom,
    weekday: Number.isInteger(Number(custom.weekday)) ? Number(custom.weekday) : base.weekday,
    hour: Number.isInteger(Number(custom.hour)) ? Number(custom.hour) : base.hour,
    timeBucket: custom.timeBucket || custom.timeOfDay || base.timeBucket,
    deviceType: custom.deviceType || custom.device || base.deviceType,
    sourceSurface: custom.sourceSurface || custom.source || base.sourceSurface,
  };
}

function timeBucket(hour) {
  if (hour < 6) return 'night';
  if (hour < 12) return 'morning';
  if (hour < 18) return 'afternoon';
  if (hour < 23) return 'evening';
  return 'night';
}

export function classifyDevice(userAgent = '') {
  const value = String(userAgent || '').toLowerCase();
  if (/ipad|tablet|android(?!.*mobile)/i.test(value)) return 'tablet';
  if (/mobile|iphone|ipod|android/i.test(value)) return 'mobile';
  return 'desktop';
}

export function getPlaybackContext(value = Date.now(), userAgent = '') {
  const timestamp = timestampValue(value, Date.now());
  const date = new Date(timestamp);
  const hour = date.getHours();
  return {
    weekday: date.getDay(),
    hour,
    timeBucket: timeBucket(hour),
    deviceType: classifyDevice(userAgent),
    sourceSurface: 'player',
  };
}

function eventPosition(event) {
  return Math.max(0, finiteNumber(event.positionSeconds, finiteNumber(event.currentTime)));
}

function eventDuration(event) {
  return Math.max(0, finiteNumber(event.durationSeconds, finiteNumber(event.duration)));
}

function completionRatio(event) {
  const duration = eventDuration(event);
  return duration > 0 ? Math.min(1, eventPosition(event) / duration) : 0;
}

function createTrackRecord(songKey, timestamp) {
  return {
    songKey,
    firstEventAt: timestamp,
    lastEventAt: timestamp,
    starts: 0,
    completeCount: 0,
    skipCount: 0,
    shortEndCount: 0,
    errorCount: 0,
    pauseCount: 0,
    stopCount: 0,
    maxPositionSeconds: 0,
    durationSeconds: 0,
    positiveWeight: 0,
    negativeWeight: 0,
  };
}

function addEventToTrack(track, event) {
  const eventType = String(event.eventType || '');
  const positionSeconds = eventPosition(event);
  const durationSeconds = eventDuration(event);
  track.lastEventAt = Math.max(track.lastEventAt, timestampValue(event.createdAt, track.lastEventAt));
  track.maxPositionSeconds = Math.max(track.maxPositionSeconds, positionSeconds);
  track.durationSeconds = Math.max(track.durationSeconds, durationSeconds);

  if (PLAYBACK_START_EVENT_TYPES.includes(eventType)) {
    track.starts += 1;
    // A start the app chose (Up Next, DJ, radio) says nothing about taste; only the user's own starts count.
    if (!APP_PICKERS.includes(event.pickedBy)) track.positiveWeight += eventType === 'playback-resume' ? 0.32 : 0.38;
  }
  // The DJ logs dj-transition, not playback-complete, when it crossfades out of a song near its end.
  const djCompletion = eventType === 'dj-transition' && completionRatio(event) >= 0.8;
  if (eventType === 'playback-complete' || djCompletion) {
    track.completeCount += 1;
    track.positiveWeight += 1;
  } else if (eventType === 'playback-pause') {
    track.pauseCount += 1;
    track.positiveWeight += completionRatio(event) >= 0.65 ? 0.7 : 0.15;
  } else if (eventType === 'playback-stop') {
    track.stopCount += 1;
    track.positiveWeight += completionRatio(event) >= 0.65 ? 0.65 : 0.12;
  }
  if (eventType === 'user-skip') {
    track.skipCount += 1;
    track.negativeWeight += 1;
  } else if (eventType === 'playback-short-ended') {
    track.shortEndCount += 1;
    if (completionRatio(event) >= 0.8) track.positiveWeight += 0.8;
    else track.negativeWeight += 0.8;
  } else if (eventType === 'playback-stream-error' || eventType === 'playback-start-failed') {
    track.errorCount += 1;
    track.negativeWeight += 0.5;
  }
}

function finishTrackRecord(track) {
  const status = track.positiveWeight > track.negativeWeight && track.positiveWeight >= 0.35
    ? 'played'
    : track.negativeWeight > 0
      ? 'skipped'
      : 'started';
  return {
    ...track,
    status,
    listenedSeconds: track.maxPositionSeconds,
  };
}

function finishSession(session) {
  const tracks = [...session.trackMap.values()].map(finishTrackRecord);
  return {
    sessionId: session.sessionId,
    startedAt: session.startedAt,
    endedAt: session.endedAt,
    context: session.context,
    events: session.events,
    tracks,
    playedTracks: tracks.filter(track => track.status === 'played'),
    skippedTracks: tracks.filter(track => track.status === 'skipped'),
    trackKeys: tracks.map(track => track.songKey),
  };
}

export function sessionizePlaybackEvents(events = [], options = {}) {
  const gapMs = Math.max(1, finiteNumber(options.gapMs, PLAYBACK_SESSION_GAP_MS));
  const userAgent = options.userAgent || '';
  const ordered = events
    .map((event, index) => ({
      event,
      index,
      timestamp: timestampValue(event?.createdAt, index),
    }))
    .filter(item => item.event?.songKey)
    .sort((a, b) => a.timestamp - b.timestamp || a.index - b.index);

  const sessions = [];
  let current = null;
  let previousTimestamp = 0;

  ordered.forEach(({ event, timestamp, index }) => {
    const explicitSessionId = String(event.sessionId || '').trim();
    const hasGap = current && previousTimestamp > 0 && timestamp - previousTimestamp > gapMs;
    const sessionChanged = current && explicitSessionId && current.sessionId !== explicitSessionId;
    const shouldStart = !current || sessionChanged || (!explicitSessionId && hasGap);

    if (shouldStart) {
      current = {
        sessionId: explicitSessionId || `session-${timestamp || index}`,
        startedAt: timestamp,
        endedAt: timestamp,
        context: normaliseContext({
          ...(event.context || {}),
          sourceSurface: event.context?.sourceSurface || event.sourceSurface || event.source || 'player',
        }, timestamp || Date.now(), userAgent),
        events: [],
        trackMap: new Map(),
      };
      sessions.push(current);
    }

    current.endedAt = Math.max(current.endedAt, timestamp);
    current.events.push(event);
    if (!current.trackMap.has(event.songKey)) current.trackMap.set(event.songKey, createTrackRecord(event.songKey, timestamp));
    addEventToTrack(current.trackMap.get(event.songKey), event);
    previousTimestamp = timestamp;
  });

  return sessions.map(finishSession);
}

function getSongVector(song) {
  return getSongEmbedding(song || {});
}

function normaliseVector(values) {
  if (!values) return null;
  const vector = Array.from(values);
  let sumSq = 0;
  for (const value of vector) sumSq += value * value;
  const norm = Math.sqrt(sumSq);
  if (!norm) return null;
  return vector.map(value => value / norm);
}

function contextMatchScore(source = {}, target = {}) {
  let score = 1;
  if (source.timeBucket && source.timeBucket === target.timeBucket) score += 0.18;
  if (Number.isInteger(source.hour) && source.hour === target.hour) score += 0.1;
  if (Number.isInteger(source.weekday) && source.weekday === target.weekday) score += 0.06;
  if (source.deviceType && source.deviceType === target.deviceType) score += 0.04;
  if (source.sourceSurface && source.sourceSurface === target.sourceSurface) score += 0.04;
  return score;
}

function addWeightedVector(accumulator, vector, weight) {
  if (!vector || !weight || !accumulator) return;
  const len = Math.min(accumulator.length, vector.length);
  for (let index = 0; index < len; index++) accumulator[index] += vector[index] * weight;
}

export function buildContextualTasteProfile(songs = [], playbackEvents = [], options = {}) {
  const sessions = sessionizePlaybackEvents(playbackEvents, options);
  const songByKey = new Map(songs.map(song => [song.songKey || getSongKey(song), song]));

  const targetSpace = options.targetSpace || 'metadata';
  const targetModel = options.targetModel || null;
  const targetDimensions = Number(options.targetDimensions) || EMBEDDING_DIMENSIONS;

  const spaceMeta = {
    vectorType: targetSpace,
    model: targetModel || (targetSpace === 'learned-audio' ? 'unknown-audio-model' : 'sisic-metadata-heuristics'),
    dimensions: targetDimensions,
  };

  const positiveAccumulator = new Float32Array(targetDimensions);
  const negativeAccumulator = new Float32Array(targetDimensions);
  const recentAccumulator = new Float32Array(targetDimensions);
  const lastPlayedAtByKey = new Map();
  const lastSkippedAtByKey = new Map();
  // Net evidence per song (recency-decayed), kept whether or not the song has a
  // vector so portable "anchor" tracks can be derived independent of any embedding.
  const songSignal = new Map();
  const bumpSignal = (key, song, field, amount) => {
    if (!(amount > 0)) return;
    const entry = songSignal.get(key) || { song, positive: 0, negative: 0 };
    entry[field] += amount;
    songSignal.set(key, entry);
  };
  // Recency-only weighted vectors per time-of-day bucket (no current-context boost).
  const bucketAccumulators = new Map();
  const now = timestampValue(options.now, Date.now());
  const halfLifeDays = Math.max(1, finiteNumber(options.recencyHalfLifeDays, 30));
  const currentContext = options.currentContext || getPlaybackContext(now, options.userAgent || '');
  let positiveSignalCount = 0;
  let negativeSignalCount = 0;

  function getCompatibleVector(song) {
    if (!song) return null;
    const gemma = options.gemmaVectors?.get?.(song.songKey || getSongKey(song));
    if (targetSpace === 'gemma') return gemma?.vector ? validateAndNormalizeVector(gemma.vector, gemma.vector.length) : null;
    // Metadata space always goes through the versioned helper so stale v1 vectors never mix in.
    if (targetSpace === 'metadata') return targetDimensions === EMBEDDING_DIMENSIONS ? getSongVector(song) : null;
    const meta = resolveEmbeddingMetadata(song);
    if (meta && areVectorSpacesCompatible(spaceMeta, meta)) {
      return meta.vector;
    }
    if (targetSpace === 'metadata' && targetDimensions === EMBEDDING_DIMENSIONS) {
      return getSongVector(song);
    }
    return null;
  }

  sessions.forEach((session, sessionIndex) => {
    const ageDays = Math.max(0, (now - session.endedAt) / DAY_MS);
    const recencyWeight = 2 ** (-ageDays / halfLifeDays);
    const sessionWeight = recencyWeight * contextMatchScore(session.context, currentContext);
    const bucketKey = session.context?.timeBucket || 'unknown';
    let sessionHadVector = false;

    session.tracks.forEach((track, trackIndex) => {
      const song = songByKey.get(track.songKey);
      if (!song) return;
      const vector = getCompatibleVector(song);
      const positiveWeight = track.status === 'skipped' ? 0 : Math.min(1.6, track.positiveWeight);
      const negativeWeight = Math.min(1.4, track.negativeWeight);
      if (positiveWeight > 0) {
        if (vector) {
          addWeightedVector(positiveAccumulator, vector, positiveWeight * sessionWeight);
          if (!bucketAccumulators.has(bucketKey)) bucketAccumulators.set(bucketKey, { sum: new Float32Array(targetDimensions), sessions: 0, mass: 0 });
          const bucket = bucketAccumulators.get(bucketKey);
          addWeightedVector(bucket.sum, vector, positiveWeight * recencyWeight);
          bucket.mass += positiveWeight * recencyWeight;
          sessionHadVector = true;
        }
        bumpSignal(track.songKey, song, 'positive', positiveWeight * sessionWeight);
        positiveSignalCount += 1;
        lastPlayedAtByKey.set(track.songKey, Math.max(lastPlayedAtByKey.get(track.songKey) || 0, track.lastEventAt));
      }
      if (negativeWeight > 0) {
        if (vector) addWeightedVector(negativeAccumulator, vector, negativeWeight * sessionWeight);
        bumpSignal(track.songKey, song, 'negative', negativeWeight * sessionWeight);
        negativeSignalCount += 1;
        if (track.status === 'skipped') {
          lastSkippedAtByKey.set(track.songKey, Math.max(lastSkippedAtByKey.get(track.songKey) || 0, track.lastEventAt));
        }
      }

      if (sessionIndex === sessions.length - 1 && track.status !== 'skipped' && vector) {
        const orderWeight = 0.65 + ((trackIndex + 1) / Math.max(1, session.tracks.length)) * 0.35;
        addWeightedVector(recentAccumulator, vector, Math.max(0.2, positiveWeight) * orderWeight);
      }
    });
    if (sessionHadVector) bucketAccumulators.get(bucketKey).sessions += 1;
  });

  // Explicit likes and imported play counts are durable taste signals even
  // with little or no event history (e.g. a freshly synced device).
  const likedSongKeys = new Set(options.likedSongKeys || []);
  let explicitSignalCount = 0;
  songs.forEach(song => {
    const key = song.songKey || getSongKey(song);
    const likeWeight = likedSongKeys.has(key) ? 0.9 : 0;
    const playWeight = Math.min(0.6, Math.log1p(finiteNumber(song.playCount)) * 0.2);
    if (!likeWeight && !playWeight) return;
    bumpSignal(key, song, 'positive', likeWeight + playWeight);
    const vector = getCompatibleVector(song);
    if (!vector) return;
    addWeightedVector(positiveAccumulator, vector, likeWeight + playWeight);
    explicitSignalCount += 1;
  });

  const longTerm = normaliseVector(positiveAccumulator);

  // Interests: cluster the songs that carry positive evidence (net of skips).
  const interestItems = [];
  songSignal.forEach((entry, key) => {
    const net = entry.positive - (0.5 * entry.negative);
    if (net <= 0) return;
    const vector = getCompatibleVector(entry.song);
    if (vector) interestItems.push({ vector, weight: net, songKey: key });
  });
  const interests = buildInterests(interestItems, { maxInterests: options.maxInterests || 4, gemmaVectors: options.gemmaVectors }).map(interest => ({
    vector: interest.vector,
    weight: interest.weight,
    size: interest.size,
    songKeys: interest.members.map(index => interestItems[index].songKey),
  }));

  // Time-of-day vectors, shrunk toward long-term taste for rarely seen buckets.
  const totalBucketMass = [...bucketAccumulators.values()].reduce((sum, bucket) => sum + bucket.mass, 0);
  const totalBucketSessions = [...bucketAccumulators.values()].reduce((sum, bucket) => sum + bucket.sessions, 0);
  const meanSessionMass = totalBucketSessions ? totalBucketMass / totalBucketSessions : 0;
  const contextVectors = {};
  if (longTerm) {
    bucketAccumulators.forEach((bucket, key) => {
      if (!bucket.sessions || key === 'unknown') return;
      const blended = new Float32Array(targetDimensions);
      addWeightedVector(blended, bucket.sum, 1);
      addWeightedVector(blended, longTerm, CONTEXT_PRIOR_SESSIONS * meanSessionMass);
      const vector = normaliseVector(blended);
      if (vector) contextVectors[key] = { vector, sessions: bucket.sessions };
    });
  }

  const recentSession = sessions.at(-1);
  const sequenceWeight = recentSession ? 2 ** (-Math.max(0, now - recentSession.endedAt) / SEQUENCE_HALF_LIFE_MS) : 0;
  return {
    vector: longTerm,
    interests,
    contextVectors,
    songSignal,
    negativeVector: normaliseVector(negativeAccumulator),
    recentVector: normaliseVector(recentAccumulator),
    sessions,
    sessionCount: sessions.length,
    positiveSignalCount,
    negativeSignalCount,
    explicitSignalCount,
    sequenceWeight,
    hasSignal: Boolean(positiveSignalCount || negativeSignalCount || explicitSignalCount),
    currentContext,
    recentSongKeys: recentSession?.trackKeys || [],
    lastPlayedAtByKey,
    lastSkippedAtByKey,
    targetSpace,
    spaceMeta,
  };
}

function playCountFor(playCountByKey, key) {
  if (playCountByKey instanceof Map) return finiteNumber(playCountByKey.get(key));
  return finiteNumber(playCountByKey?.[key]);
}

function recencyPenalty(lastPlayedAt, now) {
  if (!lastPlayedAt) return 0;
  const ageDays = Math.max(0, (now - lastPlayedAt) / DAY_MS);
  return Math.max(0, 0.26 * (1 - Math.min(1, ageDays / 14)));
}

function lookup(mapOrObject, key) {
  return mapOrObject instanceof Map ? mapOrObject.get(key) : mapOrObject?.[key];
}

export function rankContextualSongs(songs = [], options = {}) {
  const profile = options.profile;
  const likedSongKeys = new Set(options.likedSongKeys || []);
  const excluded = new Set(options.excludeSongKeys || []);
  const playCountByKey = options.playCountByKey || new Map();
  const now = timestampValue(options.now, Date.now());
  // Short-term memory of what the user rejected recently (replaces the flat 7-day skip penalty).
  const memory = options.listeningMemory
    || (profile?.sessions?.length ? buildListeningMemory(profile.sessions.flatMap(session => session.events || []), { now }) : null);
  const appPick = options.appPick !== false;
  // Stale sessions hand their weight back to long-term taste instead of
  // steering today's picks with what was played weeks ago.
  const sequenceWeight = Number.isFinite(profile?.sequenceWeight) ? Math.min(1, Math.max(0, profile.sequenceWeight)) : 1;
  const tasteWeight = 0.52 + (0.3 * (1 - sequenceWeight));
  const scored = songs
    .map(song => {
      const key = song.songKey || getSongKey(song);
      let vector = null;
      if (profile?.spaceMeta) {
        const gemma = options.gemmaVectors?.get?.(key);
        if (profile.spaceMeta.vectorType === 'gemma') vector = gemma?.vector ? validateAndNormalizeVector(gemma.vector, gemma.vector.length) : null;
        const meta = profile.spaceMeta.vectorType === 'metadata' || profile.spaceMeta.vectorType === 'gemma' ? null : resolveEmbeddingMetadata(song);
        if (meta && areVectorSpacesCompatible(profile.spaceMeta, meta)) {
          vector = meta.vector;
        } else if (profile.spaceMeta.vectorType === 'metadata') {
          vector = getSongVector(song);
        }
      } else {
        vector = getSongVector(song);
      }

      const plays = Math.max(finiteNumber(song.playCount), playCountFor(playCountByKey, key));
      // With several distinct interests a song is judged by the one it fits best; a
      // single blended centroid would favour music that sits between them.
      const multiInterest = vector && profile?.interests?.length > 1 ? interestAffinity(vector, profile.interests) : null;
      const tasteAffinity = multiInterest ?? ((profile?.vector && vector) ? cosineSimilarity(profile.vector, vector) : 0);
      const sequenceAffinity = (profile?.recentVector && vector) ? cosineSimilarity(profile.recentVector, vector) : 0;
      const skipAffinity = (profile?.negativeVector && vector) ? cosineSimilarity(profile.negativeVector, vector) : 0;
      const likedBoost = likedSongKeys.has(key) ? 0.22 : 0;
      const popularityBoost = Math.min(0.14, Math.log1p(plays) * 0.045);
      const discoveryBoost = plays === 0 ? (profile?.hasSignal ? 0.035 : 0.05) : 0;
      const recentPenalty = recencyPenalty(lookup(profile?.lastPlayedAtByKey, key), now)
        + (memory ? memoryPenalty(memory, key) : 0);
      const score = (tasteAffinity * tasteWeight)
        + (sequenceAffinity * 0.3 * sequenceWeight)
        - (skipAffinity * 0.28)
        + likedBoost
        + popularityBoost
        + discoveryBoost
        - recentPenalty;
      const steerScore = options.sessionSteer?.score?.(vector) || 0;
      return {
        song,
        key,
        artist: String(song.artist || '').trim().toLowerCase(),
        score: score + (steerScore * (options.steerWeight ?? 0.2)),
        steerScore,
        plays,
      };
    })
    .filter(item => item.key && !excluded.has(item.key)
      // A cooldown only ever stops app picks; it expires on its own after six hours.
      && !(appPick && memory && isCoolingDown(memory, item.key, now)));

  const limit = Math.floor(Math.max(0, finiteNumber(options.limit, scored.length)));
  const selected = [];
  const artistCounts = new Map();
  // The artist penalty is the same for every song of one artist at any step, so only each
  // artist's best remaining song can win: keep one sorted queue per artist and compare the heads.
  const queues = new Map();
  scored.forEach((item, index) => {
    item.index = index;
    if (!queues.has(item.artist)) queues.set(item.artist, []);
    queues.get(item.artist).push(item);
  });
  const trackOf = item => String(item.song.track || '');
  for (const queue of queues.values()) {
    queue.sort((a, b) => b.score - a.score
      || trackOf(a).localeCompare(trackOf(b))
      || a.index - b.index);
    queue.position = 0;
  }
  const penaltyFor = artist => (artist ? Math.min(0.2, (artistCounts.get(artist) || 0) * 0.11) : 0);
  const heads = [...queues.values()];

  while (selected.length < limit) {
    let best = null;
    let bestAdjustedScore = -Infinity;
    let bestQueue = null;
    for (const queue of heads) {
      if (queue.position >= queue.length) continue;
      const item = queue[queue.position];
      const adjustedScore = item.score - penaltyFor(item.artist);
      if (
        !best
        || adjustedScore > bestAdjustedScore
        || (Math.abs(adjustedScore - bestAdjustedScore) < 1e-9 && (
          item.score === best.score
            ? (String(item.song.track || '').localeCompare(String(best.song.track || '')) < 0
              || (String(item.song.track || '') === String(best.song.track || '') && item.index < best.index))
            : false
        ))
      ) {
        best = item;
        bestAdjustedScore = adjustedScore;
        bestQueue = queue;
      }
    }
    if (!best) break;
    bestQueue.position += 1;
    artistCounts.set(best.artist, (artistCounts.get(best.artist) || 0) + 1);
    selected.push({
      ...best.song,
      tasteScore: bestAdjustedScore,
      recommendationScore: best.score,
    });
  }

  return selected;
}

export function enrichPlaybackEvent(event = {}, sessionState = {}, options = {}) {
  const fallbackNow = timestampValue(options.now, Date.now());
  const eventAt = timestampValue(event.createdAt, fallbackNow);
  const explicitSessionId = String(event.sessionId || '').trim();
  const previousAt = finiteNumber(sessionState.lastTimestamp);
  const needsNewSession = explicitSessionId
    ? sessionState.id !== explicitSessionId
    : !sessionState.id || !previousAt || eventAt < previousAt || eventAt - previousAt > PLAYBACK_SESSION_GAP_MS;

  if (needsNewSession) {
    sessionState.sequence = finiteNumber(sessionState.sequence) + 1;
    sessionState.id = explicitSessionId || `session-${eventAt || fallbackNow}-${sessionState.sequence}`;
  }
  sessionState.lastTimestamp = eventAt;

  const context = normaliseContext({
    ...(event.context || {}),
    sourceSurface: event.context?.sourceSurface || event.sourceSurface || event.source || 'player',
  }, eventAt, options.userAgent || '');
  const enriched = {
    ...event,
    sessionId: sessionState.id,
    context,
    sourceSurface: event.sourceSurface || event.source || 'player',
    secondsPlayed: event.secondsPlayed == null ? eventPosition(event) : Math.max(0, finiteNumber(event.secondsPlayed)),
  };
  if (event.eventType === 'user-skip') enriched.skipReason = event.skipReason || event.message || 'user-skip';
  return enriched;
}

export function resolveEmbeddingMetadata(item) {
  if (!item) return null;
  const vector = item.vector;
  if (!vector || (!Array.isArray(vector) && !ArrayBuffer.isView(vector))) return null;

  const rawVectorType = item.vectorType || item.embeddingType;
  const rawModel = item.model || item.embeddingModel;
  const isExplicitLearnedAudio = rawVectorType === 'learned-audio' && Boolean(rawModel);

  const vectorType = isExplicitLearnedAudio ? 'learned-audio' : 'metadata';
  const model = isExplicitLearnedAudio ? String(rawModel) : (rawModel || 'sisic-metadata-heuristics');
  const modelVersion = String(item.modelVersion || item.embeddingModelVersion || '1.0.0');
  const dimensions = Number(item.dimensions || item.embeddingDimensions || vector.length);
  const provider = String(item.provider || item.embeddingProvider || (isExplicitLearnedAudio ? 'registered-audio-provider' : 'sisic-client'));

  return {
    vector,
    vectorType,
    model,
    modelVersion,
    dimensions,
    provider,
  };
}

export function areVectorSpacesCompatible(metaA, metaB) {
  if (!metaA || !metaB) return false;
  if (metaA.vectorType !== metaB.vectorType) return false;
  if (metaA.dimensions !== metaB.dimensions) return false;
  if (metaA.vectorType === 'learned-audio') {
    return metaA.model === metaB.model;
  }
  return true;
}

export function isLearnedAudioProvider(provider = '') {
  const p = String(provider || '').toLowerCase();
  return p.includes('audio-learned') || p.includes('onnx') || p.includes('m2v') || p.includes('musicnn');
}

export function validateAndNormalizeVector(vector, expectedDimensions = EMBEDDING_DIMENSIONS) {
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
    return Array.isArray(vector) ? vector : Array.from(vector);
  }
  const normalized = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    normalized[i] = vector[i] / norm;
  }
  return Array.from(normalized);
}

/** One-line, honest reasons an app pick was chosen. Purely descriptive: never changes a score. */
export function explainPick({ song, currentSong = null, similarityScore, hasEmbedding = false, events = [], likedSongKeys = [], now = Date.now(), transitionOk = false } = {}) {
  const key = song?.songKey;
  const reasons = [];
  if (!key) return reasons;
  if (hasEmbedding && Number.isFinite(similarityScore) && similarityScore >= 0.5 && currentSong?.track) {
    reasons.push(`similar to ${currentSong.track}`);
  } else if (transitionOk && currentSong?.track) {
    reasons.push(`mixes smoothly from ${currentSong.track}`);
  }
  const bucket = getPlaybackContext(now).timeBucket;
  let starts = 0;
  let inBucket = 0;
  for (const event of events) {
    if (event?.songKey !== key) continue;
    if (event.eventType === 'playback-start') starts += 1;
    if (isCompletion(event)) {
      const at = timestampValue(event.createdAt, null);
      if (at !== null && getPlaybackContext(at).timeBucket === bucket) inBucket += 1;
    }
  }
  if (inBucket >= 1) reasons.push(`fits your ${bucket} taste`);
  if (starts === 0 && !(Number(song.playCount) > 0)) reasons.push('new to you');
  if (new Set(likedSongKeys).has(key)) reasons.push('a song you liked');
  if (!reasons.length) reasons.push('fits your recent listening');
  return reasons;
}

/**
 * Builds Up Next recommendations using taste embeddings (metadata or learned audio) when available,
 * with strict space separation (never mixing metadata and audio vectors) and honest fallback
 * to contextual playback signals when absent or incompatible.
 */
const UP_NEXT_POOL_SIZE = 300;

export async function buildUpNextRecommendations({
  currentSong,
  librarySongs = [],
  playbackEvents = [],
  likedSongKeys = [],
  recentlyPlayedKeys = [],
  manualQueue = [],
  limit = 5,
  signal,
  getEmbedding,
  gemmaVectors: gemmaVectorsOption,
  sessionSteer,
  listeningMemory: memoryOption,
  now: nowOption,
} = {}) {
  const now = timestampValue(nowOption, Date.now());
  // An empty map means "no Gemma vectors yet": keep the old MusiCNN/metadata path untouched.
  const gemmaVectors = gemmaVectorsOption?.size ? gemmaVectorsOption : null;
  if (!currentSong || !Array.isArray(librarySongs) || librarySongs.length === 0) return [];
  const currentKey = currentSong.songKey || getSongKey(currentSong);
  if (!currentKey) return [];

  // 1. Build exclusion sets: current track, recent history, manual queue
  // Songs started in the last three hours come from the event log, so a reload does not forget them.
  const recentKeys = recentlyStartedKeys(playbackEvents, { now });
  for (const key of recentlyPlayedKeys || []) recentKeys.add(key);
  recentKeys.add(currentKey);
  const memory = memoryOption || buildListeningMemory(playbackEvents, { now });
  const manualKeys = new Set((manualQueue || []).map(s => s?.songKey || getSongKey(s)).filter(Boolean));

  const hasDriveFiles = librarySongs.some(s => s?.driveFileId);
  const seenCandidateKeys = new Set();
  const candidates = [];

  for (const song of librarySongs) {
    if (!song) continue;
    const key = song.songKey || getSongKey(song);
    if (!key || seenCandidateKeys.has(key)) continue;
    if (recentKeys.has(key) || manualKeys.has(key)) continue;
    if (song.isDeleted || song.isDuplicate) continue;

    // Filter to playable songs if streamable tracks exist
    const isPlayableSong = Boolean(song.driveFileId || song.isPlayable || song.status === 'ready');
    if (hasDriveFiles && !isPlayableSong) continue;

    seenCandidateKeys.add(key);
    candidates.push(song);
  }

  if (candidates.length === 0) return [];
  if (signal?.aborted) return [];

  const activeSteer = sessionSteer || createSessionSteer();
  if (!sessionSteer && gemmaVectors) {
    // Steer from the current listening session only, not the whole history.
    for (const event of currentSessionEvents(playbackEvents)) {
      const vector = gemmaVectors?.get?.(event.songKey)?.vector;
      const weight = outcomeWeight(event);
      if (vector && weight) activeSteer.observe(vector, weight);
    }
  }
  const gemmaDimensions = gemmaVectors?.values?.().next?.().value?.vector?.length;

  // 2. Resolve embedding for current song
  let currentMeta = null;
  let currentVector = null;
  const gemmaCurrent = gemmaVectors?.get?.(currentKey);
  if (gemmaCurrent?.vector) {
    currentVector = validateAndNormalizeVector(gemmaCurrent.vector, gemmaCurrent.vector.length);
    if (currentVector) currentMeta = { vectorType: 'gemma', model: 'embeddinggemma-2@fp32/clip30/v1', dimensions: currentVector.length };
  } else if (!gemmaVectors && currentSong.vector) {
    const rawDims = currentSong.dimensions || currentSong.embeddingDimensions || currentSong.vector.length;
    const norm = validateAndNormalizeVector(currentSong.vector, rawDims);
    if (norm) {
      currentMeta = resolveEmbeddingMetadata({ ...currentSong, vector: norm });
      currentVector = norm;
    }
  }
  if (!currentVector && !gemmaVectors && typeof getEmbedding === 'function') {
    try {
      const loaded = await getEmbedding(currentKey);
      if (loaded?.vector) {
        const rawDims = loaded.dimensions || loaded.vector.length;
        const norm = validateAndNormalizeVector(loaded.vector, rawDims);
        if (norm) {
          currentMeta = resolveEmbeddingMetadata({ ...loaded, vector: norm });
          currentVector = norm;
        }
      }
    } catch {
      // Missing embedding or failure handled honestly
    }
  }

  if (signal?.aborted) return [];

  // 3. Build contextual taste profile from playback history within compatible space
  const profile = buildContextualTasteProfile(librarySongs, playbackEvents, {
    excludeSongKeys: Array.from(recentKeys),
    targetSpace: currentMeta?.vectorType || (gemmaVectors ? 'gemma' : 'metadata'),
    targetModel: currentMeta?.model || null,
    targetDimensions: currentMeta?.dimensions || gemmaDimensions || EMBEDDING_DIMENSIONS,
    gemmaVectors,
    likedSongKeys,
    now,
  });

  // Cheap contextual score over every candidate, then keep only the best for the vector step.
  const candidateByKey = new Map(candidates.map(song => [song.songKey || getSongKey(song), song]));
  const rankedContextual = rankContextualSongs(candidates, {
    profile,
    likedSongKeys,
    excludeSongKeys: Array.from(recentKeys),
    limit: UP_NEXT_POOL_SIZE,
    gemmaVectors,
    sessionSteer: activeSteer,
    listeningMemory: memory,
    appPick: true,
    now,
  });
  if (rankedContextual.length === 0) return [];
  const shortlist = rankedContextual.map(item => candidateByKey.get(item.songKey || getSongKey(item)) || item);

  // 4. Rank candidates using embedding similarity when available and compatible, with honest fallback.
  const hasEmbedding = Boolean(currentVector && currentMeta);

  const scored = [];
  for (const candidate of shortlist) {
    const candKey = candidate.songKey || getSongKey(candidate);
    let candMeta = null;
    let candVector = null;
    const gemmaCandidate = gemmaVectors?.get?.(candKey);
    if (gemmaCandidate?.vector) {
      candVector = validateAndNormalizeVector(gemmaCandidate.vector, gemmaCandidate.vector.length);
      if (candVector) candMeta = { vectorType: 'gemma', model: 'embeddinggemma-2@fp32/clip30/v1', dimensions: candVector.length };
    } else if (!gemmaVectors && candidate.vector) {
      const rawDims = candidate.dimensions || candidate.embeddingDimensions || candidate.vector.length;
      const norm = validateAndNormalizeVector(candidate.vector, rawDims);
      if (norm) {
        candMeta = resolveEmbeddingMetadata({ ...candidate, vector: norm });
        candVector = norm;
      }
    }
    if (!candVector && hasEmbedding && !gemmaVectors && typeof getEmbedding === 'function') {
      try {
        const loaded = await getEmbedding(candKey);
        if (loaded?.vector) {
          const rawDims = loaded.dimensions || loaded.vector.length;
          const norm = validateAndNormalizeVector(loaded.vector, rawDims);
          if (norm) {
            candMeta = resolveEmbeddingMetadata({ ...loaded, vector: norm });
            candVector = norm;
          }
        }
      } catch {
        // Honest fallback
      }
    }

    let embeddingSimilarity = null;
    let isCompatible = false;
    if (hasEmbedding && candMeta && candVector) {
      isCompatible = areVectorSpacesCompatible(currentMeta, candMeta);
      if (isCompatible) {
        embeddingSimilarity = cosineSimilarity(currentVector, candVector);
      }
    }

    scored.push({
      candidate,
      candKey,
      candMeta,
      embeddingSimilarity,
      isCompatible,
    });
  }

  const contextualScoreByKey = new Map(rankedContextual.map((item, idx) => [
    item.songKey || getSongKey(item),
    item.recommendationScore ?? (1 - idx / Math.max(1, rankedContextual.length)),
  ]));

  // Combine scores: embedding similarity (when available and compatible) + contextual affinity
  const finalScored = scored.map(item => {
    const contextualScore = contextualScoreByKey.get(item.candKey) ?? 0;
    const hasEmbeddingMatch = typeof item.embeddingSimilarity === 'number' && item.isCompatible;

    let finalScore;
    if (hasEmbeddingMatch) {
      finalScore = item.embeddingSimilarity * 0.55 + contextualScore * 0.45;
    } else {
      // Honest fallback: contextual score without pretending to have an embedding
      finalScore = contextualScore;
    }

    return {
      song: item.candidate,
      score: finalScore,
      hasEmbedding: hasEmbeddingMatch,
      embeddingType: hasEmbeddingMatch ? item.candMeta?.vectorType : null,
      embeddingModel: hasEmbeddingMatch ? item.candMeta?.model : null,
      similarityScore: hasEmbeddingMatch ? item.embeddingSimilarity : undefined,
      isFallback: !hasEmbeddingMatch,
      _vector: item.candMeta?.vectorType === 'gemma' ? gemmaVectors?.get?.(item.candKey)?.vector : item.candidate.vector,
    };
  });

  // Sort descending by finalScore
  if (activeSteer?.state) {
    const reranked = activeSteer.rerank(finalScored.map(item => ({ ...item, vector: item._vector, baseScore: item.score })), { mix: 0.25 });
    const scores = new Map(reranked.map(item => [item.song.songKey || getSongKey(item.song), item.rerankScore]));
    finalScored.forEach(item => { item.score = scores.get(item.song.songKey || getSongKey(item.song)) ?? item.score; });
  }
  finalScored.sort((a, b) => b.score - a.score);

  // Apply artist diversity: max 2 tracks per artist unless pool is small
  const result = [];
  const artistCounts = new Map();
  const targetLimit = Math.min(limit, finalScored.length);

  for (const item of finalScored) {
    if (result.length >= targetLimit) break;
    const artist = String(item.song.artist || '').trim().toLowerCase();
    const count = artistCounts.get(artist) || 0;
    if (count >= 2 && finalScored.length > targetLimit) continue;
    artistCounts.set(artist, count + 1);

    result.push({
      ...item.song,
      hasEmbedding: item.hasEmbedding,
      embeddingType: item.embeddingType,
      embeddingModel: item.embeddingModel,
      similarityScore: item.similarityScore,
      isFallback: item.isFallback,
      recommendationScore: item.score,
      reasons: explainPick({ song: item.song, currentSong, similarityScore: item.similarityScore, hasEmbedding: item.hasEmbedding, events: playbackEvents, likedSongKeys, now }),
    });
  }

  if (result.length < targetLimit) {
    const includedKeys = new Set(result.map(s => s.songKey || getSongKey(s)));
    for (const item of finalScored) {
      if (result.length >= targetLimit) break;
      const key = item.song.songKey || getSongKey(item.song);
      if (!includedKeys.has(key)) {
        includedKeys.add(key);
        result.push({
          ...item.song,
          hasEmbedding: item.hasEmbedding,
          embeddingType: item.embeddingType,
          embeddingModel: item.embeddingModel,
          similarityScore: item.similarityScore,
          isFallback: item.isFallback,
          recommendationScore: item.score,
          reasons: explainPick({ song: item.song, currentSong, similarityScore: item.similarityScore, hasEmbedding: item.hasEmbedding, events: playbackEvents, likedSongKeys, now }),
        });
      }
    }
  }

  return result;
}
