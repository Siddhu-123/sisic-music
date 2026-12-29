import { accountStorage } from './accountStore.js';
// Playback-log helpers shared by GoogleDriveService (pure merge/compaction) and
// App.jsx (serialized, batched flush). No browser or Drive dependencies.

export const PLAYBACK_LOG_SCHEMA_VERSION = 2;
export const MAX_PLAYBACK_LOG_EVENTS = 2000;
export const EARLY_SKIP_SECONDS = 60;
export const FLUSH_BATCH_SIZE = 20;
export const FLUSH_DELAY_MS = 8000;

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const COMPACTABLE_EVENT_TYPES = new Set([
  'playback-start',
  'playback-complete',
  'complete',
  'user-skip',
  'playback-stop',
  'playback-pause',
  'playback-short-ended',
  'user-prev',
  'playback-stream-error',
  'playback-resume',
]);

const COUNTED_PLAYBACK_KEY = 'sisic:counted-playback:v1';

export function createCountedPlaybackSet({ storage, getSessionId, getListenSeconds, limit = 500 } = {}) {
  if (!storage) {
    storage = accountStorage();
  }
  let session = '';
  let keys = new Set();
  let restoring = new Set();
  const sync = () => {
    const current = getSessionId?.() || '';
    if (current === session) return;
    session = current;
    keys = new Set();
    restoring = new Set();
    if (!session) return;
    try {
      const saved = JSON.parse(storage?.getItem(COUNTED_PLAYBACK_KEY) || 'null');
      if (saved?.sessionId === session && Array.isArray(saved.keys)) {
        keys = new Set(saved.keys.filter(key => typeof key === 'string').slice(-limit));
        if (getListenSeconds) restoring = new Set(keys);
      }
    } catch { /* start empty if storage is unavailable or corrupt */ }
  };
  const save = () => {
    if (!session) return;
    try { storage?.setItem(COUNTED_PLAYBACK_KEY, JSON.stringify({ sessionId: session, keys: [...keys] })); } catch { /* keep in-memory state */ }
  };
  return {
    has(key) { sync(); if (getListenSeconds?.() >= 2) restoring.delete(key); return keys.has(key); },
    add(key) { sync(); keys.add(key); while (keys.size > limit) keys.delete(keys.values().next().value); save(); },
    delete(key) { sync(); if (restoring.has(key)) return; keys.delete(key); save(); },
  };
}

function timeOf(value) {
  const t = Date.parse(value || '');
  return Number.isFinite(t) ? t : 0;
}

export function utcDay(value) {
  const t = timeOf(value);
  return t ? new Date(t).toISOString().slice(0, 10) : '';
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** JSON-clone an event, dropping undefined values and functions. */
export function sanitizeEvent(event = {}) {
  const clean = JSON.parse(JSON.stringify(event, (_key, value) => (typeof value === 'function' ? undefined : value)));
  return isPlainObject(clean) ? clean : {};
}

function emptySummary() {
  return {
    starts: 0,
    userStarts: 0,
    appStarts: 0,
    startPickers: {},
    completes: 0,
    djCompletes: 0,
    earlySkips: 0,
    lateSkips: 0,
    earlySkipPickers: {},
    lateSkipPickers: {},
    lastPlayedAt: '',
    lastSkippedAt: '',
    represented: [],
  };
}

function laterIso(a, b) {
  return timeOf(b) > timeOf(a) ? b : a;
}

function eventPosition(event) {
  const n = Number(event.positionSeconds ?? event.secondsPlayed ?? event.currentTime ?? 0);
  return Number.isFinite(n) ? Math.max(0, n) : 0;
}

function eventDuration(event) {
  const n = Number(event.durationSeconds ?? event.duration ?? 0);
  return Number.isFinite(n) ? Math.max(0, n) : 0;
}

function isQualifyingDjTransition(event) {
  if (String(event?.eventType || '') !== 'dj-transition') return false;
  const total = eventDuration(event);
  return total > 0 && eventPosition(event) / total >= 0.8;
}

/** Shared predicate so retention filters and compaction agree on representable events. */
export function canCompactPlaybackEvent(event, { requireId = false } = {}) {
  if (!event || !event.songKey || !utcDay(event.createdAt)) return false;
  if (requireId && !(event.eventId || event.id)) return false;
  const type = String(event.eventType || '');
  if (COMPACTABLE_EVENT_TYPES.has(type)) return true;
  return isQualifyingDjTransition(event);
}

function resolveCompactedPicker(event = {}, fallback = null) {
  if (event.pickedBy) return String(event.pickedBy);
  if (event.startedBy === 'dj' || event.sourceType === 'dj') return 'dj';
  if (event.sourceType === 'radio') return 'radio';
  if (event.sourceType === 'autoplay') return 'autoplay';
  if (event.startedBy === 'user-pick' || event.startedBy === 'user') return 'user';
  if (event.eventType === 'playback-start' && event.userInitiated === true) return 'user';
  return fallback;
}

function incrementBucket(counts, key) {
  const next = isPlainObject(counts) ? { ...counts } : {};
  next[key] = (Number(next[key]) || 0) + 1;
  return next;
}

/** Fold raw events into a copy of dailySummaries (per UTC day, per songKey). */
export function compactEventsIntoSummaries(summaries, events) {
  const out = { ...(isPlainObject(summaries) ? summaries : {}) };
  const ordered = [...(Array.isArray(events) ? events : [])].sort((a, b) => timeOf(a?.createdAt) - timeOf(b?.createdAt));
  const lastStartPicker = new Map();
  const seenIdsByKey = new Map();
  for (const event of ordered) {
    if (!canCompactPlaybackEvent(event)) continue;
    const day = utcDay(event.createdAt);
    const songKey = event.songKey;
    const eventId = event.id || event.eventId || null;
    const type = String(event.eventType || '');
    const isStart = type === 'playback-start';
    const isComplete = type === 'playback-complete' || type === 'complete';
    const isDjComplete = isQualifyingDjTransition(event);
    const isSkip = type === 'user-skip';
    const isSnapshot = ['playback-stop', 'playback-pause', 'playback-short-ended', 'user-prev', 'playback-stream-error', 'playback-resume'].includes(type);

    const dayBucket = out[day] = { ...(out[day] || {}) };
    const prev = dayBucket[songKey] || {};
    const bucketKey = `${day}\0${songKey}`;
    let seenIds = seenIdsByKey.get(bucketKey);
    if (!seenIds) {
      seenIds = new Set((Array.isArray(prev.represented) ? prev.represented : []).map(item => item?.id).filter(Boolean));
      seenIdsByKey.set(bucketKey, seenIds);
    }
    if (eventId && seenIds.has(eventId)) {
      if (isStart) {
        lastStartPicker.set(songKey, resolveCompactedPicker(event));
      }
      continue;
    }

    const represented = Array.isArray(prev.represented) ? [...prev.represented] : [];
    const s = {
      ...emptySummary(),
      ...prev,
      startPickers: isPlainObject(prev.startPickers) ? { ...prev.startPickers } : {},
      earlySkipPickers: isPlainObject(prev.earlySkipPickers) ? { ...prev.earlySkipPickers } : {},
      lateSkipPickers: isPlainObject(prev.lateSkipPickers) ? { ...prev.lateSkipPickers } : {},
      represented,
    };

    // Legacy aggregates have no IDs. Treat matching song/day/type events as
    // retries until their anonymous slots are filled; then count new events.
    const kind = isStart ? 'start' : isComplete ? 'complete' : isDjComplete ? 'dj-complete'
      : isSkip ? (eventPosition(event) < EARLY_SKIP_SECONDS ? 'early-skip' : 'late-skip') : null;
    const field = { start: 'starts', complete: 'completes', 'dj-complete': 'djCompletes', 'early-skip': 'earlySkips', 'late-skip': 'lateSkips' }[kind];
    const covered = field && (Number(s[field]) || 0) > represented.filter(entry => entry?.kind === kind).length;
    const rawPos = event.positionSeconds ?? event.secondsPlayed ?? event.currentTime;
    const rawDur = event.durationSeconds ?? event.duration;
    const posNum = rawPos != null && Number.isFinite(Number(rawPos)) ? Number(rawPos) : null;
    const durNum = rawDur != null && Number.isFinite(Number(rawDur)) ? Number(rawDur) : null;
    const details = {
      createdAt: event.createdAt,
      ...(covered ? { legacyCovered: true } : {}),
      ...(event.sessionId ? { sessionId: event.sessionId } : {}),
      ...(event.sourceType ? { sourceType: event.sourceType } : {}),
      ...(posNum != null ? { positionSeconds: posNum } : {}),
      ...(durNum != null ? { durationSeconds: durNum } : {}),
      ...(Number.isFinite(event.heardSeconds) ? { heardSeconds: event.heardSeconds } : {}),
    };
    if (eventId) seenIds.add(eventId);
    if (isSnapshot) {
      s.represented.push({ id: eventId, kind: 'snapshot', eventType: type, ...details, ...(event.pickedBy ? { pickedBy: event.pickedBy } : {}) });
    } else if (isStart) {
      const picker = resolveCompactedPicker(event);
      lastStartPicker.set(songKey, picker);
      if (!covered) {
        s.starts += 1;
        if (picker === 'user') s.userStarts += 1; else if (picker) s.appStarts += 1;
        if (picker) s.startPickers = incrementBucket(s.startPickers, picker);
      }
      s.lastPlayedAt = laterIso(s.lastPlayedAt, event.createdAt);
      s.represented.push({ id: eventId, kind: 'start', ...(picker ? { pickedBy: picker } : {}), ...details });
    } else if (isComplete) {
      const picker = resolveCompactedPicker(event, lastStartPicker.get(songKey) || null);
      if (!covered) s.completes += 1;
      s.lastPlayedAt = laterIso(s.lastPlayedAt, event.createdAt);
      s.represented.push({ id: eventId, kind: 'complete', ...details, ...(picker ? { pickedBy: picker } : {}) });
    } else if (isDjComplete) {
      const picker = resolveCompactedPicker(event, lastStartPicker.get(songKey) || null);
      if (!covered) s.djCompletes += 1;
      s.lastPlayedAt = laterIso(s.lastPlayedAt, event.createdAt);
      s.represented.push({ id: eventId, kind: 'dj-complete', ...details, ...(picker ? { pickedBy: picker } : {}) });
    } else if (isSkip) {
      const picker = resolveCompactedPicker(event, lastStartPicker.get(songKey) || null);
      const isEarly = eventPosition(event) < EARLY_SKIP_SECONDS;
      if (isEarly) {
        if (!covered) s.earlySkips += 1;
        if (!covered && picker) s.earlySkipPickers = incrementBucket(s.earlySkipPickers, picker);
      } else {
        if (!covered) s.lateSkips += 1;
        if (!covered && picker) s.lateSkipPickers = incrementBucket(s.lateSkipPickers, picker);
      }
      s.lastSkippedAt = laterIso(s.lastSkippedAt, event.createdAt);
      s.represented.push({ id: eventId, kind: isEarly ? 'early-skip' : 'late-skip', ...details, ...(picker ? { pickedBy: picker } : {}) });
    }
    dayBucket[songKey] = s;
  }
  return out;
}

/**
 * Merge a batch into an existing log body. Returns { events, dailySummaries }.
 * Dedupes by id (incoming wins), newest first, caps raw events and compacts
 * evicted ones into dailySummaries without pruning long-term history or IDs.
 */
export function mergePlaybackLog(current = {}, incoming = [], { cap = MAX_PLAYBACK_LOG_EVENTS } = {}) {
  const byId = new Map();
  const existing = Array.isArray(current.events) ? current.events : [];
  for (const event of [...existing, ...incoming]) {
    if (event && event.id) byId.set(event.id, event);
  }
  const sorted = [...byId.values()].sort((a, b) => timeOf(b.createdAt) - timeOf(a.createdAt));
  const evicted = sorted.slice(cap).filter(event => canCompactPlaybackEvent(event, { requireId: true }));
  const evictedIds = new Set(evicted.map(event => event.id));
  const events = sorted.filter(event => !evictedIds.has(event.id));
  const dailySummaries = evicted.length
    ? compactEventsIntoSummaries(current.dailySummaries, evicted)
    : (isPlainObject(current.dailySummaries) ? current.dailySummaries : {});
  return { events, dailySummaries };
}

function expandPickerCounts(total, pickerCounts, buildExtra) {
  const events = [];
  if (isPlainObject(pickerCounts)) {
    let emitted = 0;
    for (const [picker, rawCount] of Object.entries(pickerCounts)) {
      const count = Math.max(0, Number(rawCount) || 0);
      for (let i = 0; i < count && emitted < total; i += 1) {
        events.push(buildExtra(picker));
        emitted += 1;
      }
    }
    while (emitted < total) {
      events.push(buildExtra(null));
      emitted += 1;
    }
    return events;
  }
  for (let i = 0; i < total; i += 1) events.push(buildExtra(null));
  return events;
}

/** Expand dailySummaries into synthetic low-detail events for the profile builders. */
export function summariesToEvents(dailySummaries) {
  const events = [];
  if (!isPlainObject(dailySummaries)) return events;
  for (const [day, songs] of Object.entries(dailySummaries)) {
    if (!DAY_RE.test(day) || !isPlainObject(songs)) continue;
    const createdAt = `${day}T12:00:00.000Z`;
    for (const [songKey, raw] of Object.entries(songs)) {
      const s = { ...emptySummary(), ...(raw || {}) };
      const [artist = '', track = ''] = songKey.split('::');
      const base = { songKey, artist, track, createdAt, synthetic: true };
      const push = (suffix, i, extra) => events.push({ ...base, id: `synthetic:${day}:${songKey}:${suffix}:${i}`, ...extra });

      if (Array.isArray(raw?.represented) && raw.represented.length > 0) {
        const counters = { start: 0, complete: 0, 'dj-complete': 0, early: 0, late: 0, snapshot: 0 };
        for (const entry of raw.represented) {
          if (!entry) continue;
          const idExtra = {
            ...(entry.id ? { sourceEventId: entry.id } : {}),
            ...(entry.createdAt ? { createdAt: entry.createdAt } : {}),
            ...(entry.sessionId ? { sessionId: entry.sessionId } : {}),
            ...(entry.positionSeconds != null ? { positionSeconds: entry.positionSeconds, secondsPlayed: entry.positionSeconds } : {}),
            ...(entry.durationSeconds != null ? { durationSeconds: entry.durationSeconds } : {}),
            ...(entry.heardSeconds != null ? { heardSeconds: entry.heardSeconds } : {}),
          };
          const pickerExtra = { ...(entry.pickedBy ? { pickedBy: entry.pickedBy } : {}), ...(entry.sourceType ? { sourceType: entry.sourceType } : {}) };
          if (entry.kind === 'snapshot') {
            push('snapshot', counters.snapshot++, { eventType: entry.eventType, ...pickerExtra, ...idExtra });
          } else if (entry.kind === 'start') {
            push('start', counters.start++, {
              eventType: 'playback-start',
              userInitiated: entry.pickedBy === 'user',
              ...pickerExtra,
              ...idExtra,
            });
          } else if (entry.kind === 'complete') {
            push('complete', counters.complete++, {
              eventType: 'playback-complete',
              ...pickerExtra,
              ...idExtra,
            });
          } else if (entry.kind === 'dj-complete') {
            push('dj-complete', counters['dj-complete']++, {
              eventType: 'dj-transition',
              positionSeconds: 180,
              durationSeconds: 200,
              ...pickerExtra,
              ...idExtra,
            });
          } else if (entry.kind === 'early-skip') {
            push('early', counters.early++, {
              eventType: 'user-skip',
              userInitiated: true,
              positionSeconds: 15,
              secondsPlayed: 15,
              ...pickerExtra,
              ...idExtra,
            });
          } else if (entry.kind === 'late-skip') {
            push('late', counters.late++, {
              eventType: 'user-skip',
              userInitiated: true,
              positionSeconds: 120,
              secondsPlayed: 120,
              ...pickerExtra,
              ...idExtra,
            });
          }
        }
        const remainder = { ...s };
        for (const [field, kind] of [['starts', 'start'], ['completes', 'complete'], ['djCompletes', 'dj-complete'], ['earlySkips', 'early-skip'], ['lateSkips', 'late-skip']]) {
          remainder[field] = Math.max(0, (Number(s[field]) || 0) - raw.represented.filter(entry => entry?.kind === kind).length);
        }
        for (const [field, kind] of [['startPickers', 'start'], ['earlySkipPickers', 'early-skip'], ['lateSkipPickers', 'late-skip']]) {
          remainder[field] = { ...(s[field] || {}) };
          for (const entry of raw.represented) if (entry?.kind === kind && entry.pickedBy) {
            remainder[field][entry.pickedBy] = Math.max(0, (Number(remainder[field][entry.pickedBy]) || 0) - 1);
          }
        }
        remainder.userStarts = Math.max(0, (Number(s.userStarts) || 0) - raw.represented.filter(entry => entry?.kind === 'start' && entry.pickedBy === 'user').length);
        remainder.listenedSeconds = Math.max(0, (Number(s.listenedSeconds) || 0) - raw.represented.filter(entry => entry?.legacyCovered).reduce((n, entry) => n + eventPosition(entry), 0));
        delete remainder.represented;
        const legacy = summariesToEvents({ [day]: { [songKey]: remainder } });
        events.push(...legacy.map(event => ({ ...event, id: `${event.id}:legacy` })));
        continue;
      }

      if (isPlainObject(raw?.startPickers) && Object.keys(raw.startPickers).length > 0) {
        const startExtras = expandPickerCounts(s.starts, raw.startPickers, picker => ({
          eventType: 'playback-start',
          userInitiated: picker === 'user',
          ...(picker ? { pickedBy: picker } : {}),
        }));
        startExtras.forEach((extra, i) => push('start', i, extra));
      } else {
        for (let i = 0; i < s.starts; i += 1) {
          const isUser = i < s.userStarts;
          push('start', i, { eventType: 'playback-start', userInitiated: isUser, ...(isUser ? { pickedBy: 'user' } : {}) });
        }
      }
      for (let i = 0; i < s.completes; i += 1) push('complete', i, { eventType: 'playback-complete' });
      for (let i = 0; i < s.djCompletes; i += 1) {
        push('dj-complete', i, { eventType: 'dj-transition', positionSeconds: 180, durationSeconds: 200 });
      }
      const earlyExtras = expandPickerCounts(s.earlySkips, raw?.earlySkipPickers, picker => ({
        eventType: 'user-skip',
        userInitiated: true,
        positionSeconds: 15,
        secondsPlayed: 15,
        ...(picker ? { pickedBy: picker } : {}),
      }));
      earlyExtras.forEach((extra, i) => push('early', i, extra));
      const lateExtras = expandPickerCounts(s.lateSkips, raw?.lateSkipPickers, picker => ({
        eventType: 'user-skip',
        userInitiated: true,
        positionSeconds: 120,
        secondsPlayed: 120,
        ...(picker ? { pickedBy: picker } : {}),
      }));
      lateExtras.forEach((extra, i) => push('late', i, extra));
      const storedSeconds = Number(raw?.listenedSeconds) || 0;
      if (storedSeconds > 0) {
        const emittedSeconds = s.djCompletes * 180 + s.earlySkips * 15 + s.lateSkips * 120;
        const remaining = Math.max(0, storedSeconds - emittedSeconds);
        push('listening', 0, { eventType: 'playback-stop', positionSeconds: remaining, summaryListeningTime: true });
      }
    }
  }
  return events;
}

/** Reconcile raw rows with represented IDs and anonymous per-song/day counts. */
export function dropShadowedSynthetic(events = []) {
  const scope = event => `${utcDay(event.createdAt)}\0${event.songKey || ''}`;
  const category = event => {
    if (event.eventType === 'playback-start') return 'start';
    if (event.eventType === 'playback-complete' || event.eventType === 'complete') return 'complete';
    if (isQualifyingDjTransition(event)) return 'dj-complete';
    if (event.eventType === 'user-skip') return eventPosition(event) < EARLY_SKIP_SECONDS ? 'early-skip' : 'late-skip';
    return null;
  };
  const rawIds = new Set();
  const raw = [];
  const represented = new Set();
  // Raw plays only matter to summary counts of the same song, so the rest of a long history is never keyed.
  const countedSongs = new Set();
  let hasSynthetic = false;
  for (const event of events) {
    if (!event) continue;
    if (event.synthetic) {
      hasSynthetic = true;
      if (event.sourceEventId) represented.add(`${scope(event)}\0${event.sourceEventId}`);
      else countedSongs.add(event.songKey);
      continue;
    }
    const id = event.id || event.eventId;
    const key = id && `${scope(event)}\0${id}`;
    if (key && rawIds.has(key)) continue;
    if (key) rawIds.add(key);
    raw.push(event);
  }
  if (!hasSynthetic) return raw;
  const available = new Map();
  for (const event of raw) {
    if (!event.songKey || !countedSongs.has(event.songKey)) continue;
    const id = event.id || event.eventId;
    if (id && represented.has(`${scope(event)}\0${id}`)) continue;
    const type = category(event);
    if (!type || !utcDay(event.createdAt)) continue;
    const key = `${scope(event)}\0${type}`;
    const rows = available.get(key) || [];
    rows.push(event);
    available.set(key, rows);
  }
  const seen = new Set();
  const synthetic = [];
  const adjustments = new Map();
  for (const event of events) {
    if (!event?.synthetic) continue;
    const key = event.sourceEventId ? `${scope(event)}\0source:${event.sourceEventId}` : `synthetic:${event.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (event.sourceEventId && rawIds.has(`${scope(event)}\0${event.sourceEventId}`)) continue;
    if (!event.sourceEventId) {
      const match = `${scope(event)}\0${category(event)}`;
      const candidates = available.get(match);
      if (candidates?.length) {
        const matched = candidates.shift();
        const key = scope(event);
        adjustments.set(key, (adjustments.get(key) || 0) + eventPosition(event) - eventPosition(matched));
        continue;
      }
    }
    synthetic.push(event);
  }
  for (const event of synthetic) {
    if (!event.summaryListeningTime) continue;
    const key = scope(event);
    event.positionSeconds = Math.max(0, eventPosition(event) + (adjustments.get(key) || 0));
    adjustments.delete(key);
  }
  return [...raw, ...synthetic];
}

/** Raw Drive events plus synthetic events from summaries, without double counting. */
export function driveLogToEvents({ events = [], dailySummaries = {} } = {}) {
  return dropShadowedSynthetic([...events, ...summariesToEvents(dailySummaries)]);
}

const LOCK_STORAGE_PREFIX = 'sisic:lock:';
const DEFAULT_LOCK_LEASE_MS = 30000;
const DEFAULT_LOCK_VERIFY_MS = 10;
const DEFAULT_LOCK_RETRY_MS = 25;

const waitMs = ms => new Promise(resolve => setTimeout(resolve, ms));

function getLockStorage(explicitStorage) {
  if (explicitStorage) return explicitStorage;
  try {
    const candidate = globalThis.localStorage;
    if (candidate && typeof candidate.getItem === 'function' && typeof candidate.setItem === 'function' && typeof candidate.removeItem === 'function') {
      return candidate;
    }
  } catch { /* storage can be unavailable */ }
  return null;
}

function readLeaseRecord(storage, key) {
  try {
    const raw = storage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed.owner === 'string' && Number.isFinite(parsed.expiresAt) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Cross-tab safety relies on Web Locks; the Web Storage lease is only a best-effort fallback.
 * Uses write-then-verify with a unique owner token and a bounded renewable TTL.
 */
export async function requestCrossTabLock(lockName, fn, {
  storage: explicitStorage,
  leaseMs = DEFAULT_LOCK_LEASE_MS,
  verifyMs = DEFAULT_LOCK_VERIFY_MS,
  retryMs = DEFAULT_LOCK_RETRY_MS,
} = {}) {
  if (!lockName) return fn();
  if (typeof globalThis.navigator?.locks?.request === 'function') {
    return globalThis.navigator.locks.request(lockName, fn);
  }
  const storage = getLockStorage(explicitStorage);
  if (!storage) return fn();

  const key = `${LOCK_STORAGE_PREFIX}${lockName}`;
  const token = globalThis.crypto?.randomUUID?.()
    || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;

  while (true) {
    const now = Date.now();
    const existing = readLeaseRecord(storage, key);
    if (existing && existing.expiresAt > now && existing.owner !== token) {
      await waitMs(retryMs + Math.floor(Math.random() * 15));
      continue;
    }
    try {
      storage.setItem(key, JSON.stringify({ owner: token, expiresAt: now + leaseMs }));
    } catch {
      return fn();
    }
    await waitMs(verifyMs);
    const verified = readLeaseRecord(storage, key);
    if (verified?.owner === token) break;
    await waitMs(retryMs + Math.floor(Math.random() * 15));
  }

  let renewTimer = null;
  const renewEvery = Math.max(50, Math.floor(leaseMs / 3));
  if (typeof setInterval === 'function') {
    renewTimer = setInterval(() => {
      try {
        const current = readLeaseRecord(storage, key);
        if (current?.owner === token) {
          storage.setItem(key, JSON.stringify({ owner: token, expiresAt: Date.now() + leaseMs }));
        }
      } catch { /* ignore lease renewal errors */ }
    }, renewEvery);
  }

  try {
    return await fn();
  } finally {
    if (renewTimer !== null) clearInterval(renewTimer);
    try {
      const current = readLeaseRecord(storage, key);
      if (current?.owner === token) storage.removeItem(key);
    } catch { /* ignore lease release errors */ }
  }
}

function defaultRequestLock(lockName, fn) {
  return requestCrossTabLock(lockName, fn);
}

/**
 * Serialized, batched writer. `write(events)` performs ONE Drive write.
 * `onFailure(events, error)` receives a failed batch (caller re-queues it).
 * `submit(events)` shares the same chain and rejects on failure (outbox retry).
 */
export function createPlaybackLogSyncer({
  write,
  onFailure = () => {},
  maxBatch = FLUSH_BATCH_SIZE,
  delayMs = FLUSH_DELAY_MS,
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = handle => clearTimeout(handle),
  lockName = '',
  requestLock = defaultRequestLock,
} = {}) {
  let buffer = [];
  let timer = null;
  let chain = Promise.resolve();

  const clear = () => {
    if (timer !== null) { clearTimer(timer); timer = null; }
  };

  // Every write goes through one chain (and optional cross-tab Web Lock), so two writes never overlap.
  const submit = events => {
    const batch = events.slice();
    const run = chain.then(() => (lockName ? requestLock(lockName, () => write(batch)) : write(batch)));
    chain = run.catch(() => {});
    return run;
  };

  const flush = () => {
    clear();
    if (!buffer.length) return chain;
    const batch = buffer;
    buffer = [];
    return submit(batch).catch(error => { onFailure(batch, error); });
  };

  const add = event => {
    buffer.push(event);
    if (buffer.length >= maxBatch) return flush();
    if (timer === null) timer = setTimer(() => { timer = null; flush(); }, delayMs);
    return null;
  };

  return { add, flush, submit, pending: () => buffer.length, dispose: clear };
}
