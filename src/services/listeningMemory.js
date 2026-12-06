// Per-song short-term listening memory, derived purely from the playback event log.
// Never bans a song: every penalty decays (24 h half-life) and the cooldown ends after 6 h.

import { dropShadowedSynthetic } from './playbackLogSync.js';
import { expandPlaybackSummaries } from './playbackRetention.js';

const HOUR_MS = 60 * 60 * 1000;
export const SKIP_HALF_LIFE_MS = 24 * HOUR_MS;
export const COOLDOWN_MS = 6 * HOUR_MS;
export const COOLDOWN_SKIPS = 2;
export const FORGIVENESS = 0.25;
export const APP_PICKERS = Object.freeze(['autoplay', 'dj', 'radio']);
export const MAX_PENALTY = 0.6;
export const PENALTY_SCALE = 1.5;
export const APP_SKIP_MULTIPLIER = 1.25;
export const EARLY_APP_SKIP_SECONDS = 60;
export const FADING_PENALTY_MIN = 0.05;
export const EXPOSURE_HALF_LIFE_MS = 12 * HOUR_MS;
export const EXPOSURE_WINDOW_MS = 48 * HOUR_MS;
export const EXPOSURE_DEDUPE_MS = 10 * 60 * 1000;
export const EXPOSURE_MAX_PENALTY = 0.12;
export const EXPOSURE_PENALTY_SCALE = 1.5;
// A play counts as a real listen after this many seconds, or this fraction of the song, whichever comes first.
export const REAL_LISTEN_SECONDS = 30;
export const REAL_LISTEN_FRACTION = 0.5;
// [skip position below this many seconds, weight]; later skips weigh LATE_SKIP_WEIGHT, and 0 once 80% of the song played.
export const SKIP_WEIGHT_TIERS = Object.freeze([[10, 1.0], [30, 0.8], [60, 0.6]]);
export const LATE_SKIP_WEIGHT = 0.25;
export const NEAR_COMPLETE_RATIO = 0.8;

const asTime = value => {
  const time = value instanceof Date ? value.getTime() : typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(time) ? time : null;
};
const num = value => (Number.isFinite(Number(value)) ? Number(value) : 0);

export const isAppPick = pickedBy => APP_PICKERS.includes(pickedBy);

// Who chose this play. Older events have no pickedBy; fall back to the other provenance fields they carry.
export function resolvePicker(event = {}) {
  if (event.pickedBy) return event.pickedBy;
  if (event.startedBy === 'dj' || event.sourceType === 'dj') return 'dj';
  if (event.sourceType === 'radio') return 'radio';
  if (event.startedBy === 'user-pick') return 'user';
  return null;
}

function position(event) {
  return Math.max(0, num(event.positionSeconds ?? event.currentTime));
}
function duration(event) {
  return Math.max(0, num(event.durationSeconds ?? event.duration));
}

// A dj-transition near the end of a song is the DJ crossfading out of something that played through.
export function isCompletion(event) {
  if (event?.eventType === 'playback-complete') return true;
  if (event?.eventType === 'dj-transition') {
    const total = duration(event);
    return total > 0 && position(event) / total >= 0.8;
  }
  return false;
}

export function skipWeight(event) {
  const seconds = position(event);
  const total = duration(event);
  for (const [below, weight] of SKIP_WEIGHT_TIERS) if (seconds < below) return weight;
  if (total > 0 && seconds / total >= NEAR_COMPLETE_RATIO) return 0;
  return LATE_SKIP_WEIGHT;
}

export function penaltyFromScore(skipScore) {
  return MAX_PENALTY * (1 - Math.exp(-Math.max(0, skipScore) / PENALTY_SCALE));
}

function clock(time) {
  const date = new Date(time);
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

function emptyEntry() {
  return {
    skipScore: 0, rejectedRecently: false, lastSkipAt: null, lastUserPickAt: null, lastCompleteAt: null,
    penalty: 0, exposureScore: 0, exposureCountToday: 0, exposureCount: 0, exposurePenalty: 0, cooldownUntil: null, reasons: [],
    _lastDecayAt: null, _earlyAppSkips: [], _skipCount: 0, _skipSeconds: 0, _lastForgiveSeq: -1,
  };
}

function decayTo(entry, time) {
  if (entry._lastDecayAt !== null && time > entry._lastDecayAt) {
    entry.skipScore *= Math.pow(0.5, (time - entry._lastDecayAt) / SKIP_HALF_LIFE_MS);
  }
  if (entry._lastDecayAt === null || time > entry._lastDecayAt) entry._lastDecayAt = time;
}

export function buildListeningMemory(events = [], { now = Date.now(), playbackSummaries = null } = {}) {
  const current = asTime(now) ?? Date.now();
  const deduped = dropShadowedSynthetic(
    playbackSummaries ? [...expandPlaybackSummaries(playbackSummaries), ...events] : events,
  );
  const ordered = [];
  deduped.forEach((event, index) => {
    const time = event?.songKey || (event?.eventType === 'recommendation-shown' && Array.isArray(event.songKeys)) ? asTime(event.createdAt) : null;
    if (time !== null && time <= current) ordered.push({ event, time, index });
  });
  ordered.sort((a, b) => a.time - b.time || a.index - b.index);

  const entries = new Map();
  const lastStartPicker = new Map();
  const lastShown = new Map();
  let seq = 0;
  for (const { event, time } of ordered) {
    seq += 1;
    if (event.eventType === 'recommendation-shown') {
      if (current - time > EXPOSURE_WINDOW_MS || !Array.isArray(event.songKeys)) continue;
      const surface = event.surface || '';
      for (const key of new Set(event.songKeys)) {
        if (typeof key !== 'string' || !key) continue;
        let surfaces = lastShown.get(key);
        if (!surfaces) { surfaces = new Map(); lastShown.set(key, surfaces); }
        const last = surfaces.get(surface);
        if (last !== undefined && time - last < EXPOSURE_DEDUPE_MS) continue;
        surfaces.set(surface, time);
        let entry = entries.get(key);
        if (!entry) { entry = emptyEntry(); entries.set(key, entry); }
        entry.exposureScore += Math.pow(0.5, (current - time) / EXPOSURE_HALF_LIFE_MS);
        entry.exposureCount += 1;
        if (current - time < 24 * HOUR_MS) entry.exposureCountToday += 1;
      }
      continue;
    }
    const key = event.songKey;
    let entry = entries.get(key);
    if (!entry) { entry = emptyEntry(); entries.set(key, entry); }
    const type = event.eventType;
    if (type === 'playback-start' || type === 'song-like' || isCompletion(event)) {
      entry.exposureScore = 0;
      entry.exposureCount = 0;
      entry.exposureCountToday = 0;
    }
    if (type === 'playback-start') {
      const picker = resolvePicker(event) || 'context';
      lastStartPicker.set(key, picker);
      if (picker === 'user') {
        decayTo(entry, time);
        entry.skipScore *= FORGIVENESS;
        entry.lastUserPickAt = time;
        entry._lastForgiveSeq = seq;
      }
    } else if (type === 'user-skip') {
      decayTo(entry, time);
      const appPick = isAppPick(resolvePicker(event) || lastStartPicker.get(key));
      const weight = skipWeight(event) * (appPick ? APP_SKIP_MULTIPLIER : 1);
      entry.skipScore += weight;
      entry.lastSkipAt = time;
      entry._skipCount += 1;
      entry._skipSeconds += position(event);
      if (appPick && position(event) < EARLY_APP_SKIP_SECONDS) entry._earlyAppSkips.push({ time, seq });
    } else if (isCompletion(event)) {
      decayTo(entry, time);
      entry.skipScore *= FORGIVENESS;
      entry.lastCompleteAt = time;
      entry._lastForgiveSeq = seq;
    } else if (type === 'song-like') {
      decayTo(entry, time);
      entry.skipScore *= FORGIVENESS;
    }
  }

  for (const entry of entries.values()) {
    decayTo(entry, current);
    entry.penalty = penaltyFromScore(entry.skipScore);
    entry.exposurePenalty = EXPOSURE_MAX_PENALTY * (1 - Math.exp(-entry.exposureScore / EXPOSURE_PENALTY_SCALE));
    // Two early app-picked skips within 6 h of each other; the cooldown runs 6 h from the latest of them
    // (a later harmless skip must not restart it). A later completion or user pick ends it early.
    const lastEarly = entry._earlyAppSkips.at(-1) ?? null;
    const recent = lastEarly === null ? [] : entry._earlyAppSkips.filter(skip => lastEarly.time - skip.time <= COOLDOWN_MS);
    if (recent.length >= COOLDOWN_SKIPS) {
      const until = lastEarly.time + COOLDOWN_MS;
      const forgiven = entry._lastForgiveSeq > lastEarly.seq;
      if (until > current && !forgiven) entry.cooldownUntil = until;
    }
    entry.rejectedRecently = Boolean(entry.cooldownUntil) || entry.penalty >= 0.15;
    if (entry.penalty >= FADING_PENALTY_MIN && entry._skipCount) {
      const hoursAgo = entry.lastSkipAt === null ? Infinity : (current - entry.lastSkipAt) / HOUR_MS;
      const when = hoursAgo < 6 ? 'tonight' : hoursAgo < 24 ? 'today' : 'recently';
      entry.reasons.push(`skipped ${entry._skipCount}× ${when} (avg ${Math.round(entry._skipSeconds / entry._skipCount)} s)`);
    }
    if (entry.cooldownUntil) entry.reasons.push(`cooling down until ${clock(entry.cooldownUntil)}`);
    delete entry._lastDecayAt; delete entry._earlyAppSkips; delete entry._skipCount; delete entry._skipSeconds; delete entry._lastForgiveSeq;
  }
  return entries;
}

export function memoryFor(memory, key) {
  return (memory instanceof Map ? memory.get(key) : memory?.[key]) || null;
}

export function isCoolingDown(memory, key, now = Date.now()) {
  const entry = memoryFor(memory, key);
  return Boolean(entry?.cooldownUntil && entry.cooldownUntil > now);
}

export function memoryPenalty(memory, key) {
  return memoryFor(memory, key)?.penalty || 0;
}

export function exposurePenalty(memory, key) {
  return memoryFor(memory, key)?.exposurePenalty || 0;
}

// Songs that began playing within the window; replaces an in-memory set that reset on reload.
export function recentlyStartedKeys(events = [], { now = Date.now(), windowMs = 3 * HOUR_MS } = {}) {
  const current = asTime(now) ?? Date.now();
  const keys = new Set();
  for (const event of events) {
    if (event?.eventType !== 'playback-start' || !event.songKey) continue;
    const time = asTime(event.createdAt);
    if (time !== null && time <= current && current - time <= windowMs) keys.add(event.songKey);
  }
  return keys;
}

// True when an app pick (Up Next, DJ, radio) should not use this song right now.
export function blockedForAppPick(memory, key, { now = Date.now(), maxPenalty = Infinity } = {}) {
  return isCoolingDown(memory, key, now) || memoryPenalty(memory, key) >= maxPenalty;
}
