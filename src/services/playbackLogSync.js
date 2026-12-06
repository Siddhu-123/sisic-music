// Playback-log helpers shared by GoogleDriveService (pure merge/compaction) and
// App.jsx (serialized, batched flush). No browser or Drive dependencies.

export const PLAYBACK_LOG_SCHEMA_VERSION = 2;
export const MAX_PLAYBACK_LOG_EVENTS = 2000;
export const EARLY_SKIP_SECONDS = 60;
export const FLUSH_BATCH_SIZE = 20;
export const FLUSH_DELAY_MS = 8000;

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

const COUNTED_PLAYBACK_KEY = 'sisic:counted-playback:v1';

export function createCountedPlaybackSet({ storage, getSessionId, getListenSeconds, limit = 500 } = {}) {
  if (!storage) {
    try { storage = globalThis.localStorage; } catch { /* storage can be unavailable */ }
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
  for (const event of ordered) {
    if (!event) continue;
    const day = utcDay(event.createdAt);
    const songKey = event.songKey;
    if (!day || !songKey) continue;
    const type = String(event.eventType || '');
    const isStart = type === 'playback-start';
    const isComplete = type === 'playback-complete' || type === 'complete';
    const isDjComplete = isQualifyingDjTransition(event);
    const isSkip = type === 'user-skip';
    const isSnapshot = ['playback-stop', 'playback-pause', 'playback-short-ended', 'user-prev', 'playback-stream-error', 'playback-resume'].includes(type);
    if (!isStart && !isComplete && !isDjComplete && !isSkip && !isSnapshot) continue;

    const dayBucket = out[day] = { ...(out[day] || {}) };
    const prev = dayBucket[songKey] || {};
    const represented = Array.isArray(prev.represented) ? [...prev.represented] : [];
    const seenIds = new Set(represented.map(item => item?.id).filter(Boolean));
    if (event.id && seenIds.has(event.id)) {
      if (isStart) {
        const picker = resolveCompactedPicker(event, 'context') || 'context';
        lastStartPicker.set(songKey, picker);
      }
      continue;
    }

    const s = {
      ...emptySummary(),
      ...prev,
      startPickers: isPlainObject(prev.startPickers) ? { ...prev.startPickers } : {},
      earlySkipPickers: isPlainObject(prev.earlySkipPickers) ? { ...prev.earlySkipPickers } : {},
      lateSkipPickers: isPlainObject(prev.lateSkipPickers) ? { ...prev.lateSkipPickers } : {},
      represented,
    };

    const details = { createdAt: event.createdAt, ...(event.sessionId ? { sessionId: event.sessionId } : {}),
      ...(event.sourceType ? { sourceType: event.sourceType } : {}),
      ...(event.positionSeconds != null ? { positionSeconds: event.positionSeconds } : {}),
      ...(event.durationSeconds != null ? { durationSeconds: event.durationSeconds } : {}) };
    if (isSnapshot) {
      s.represented.push({ id: event.id || null, kind: 'snapshot', eventType: type, ...details, ...(event.pickedBy ? { pickedBy: event.pickedBy } : {}) });
    } else if (isStart) {
      const picker = resolveCompactedPicker(event);
      lastStartPicker.set(songKey, picker);
      s.starts += 1;
      if (picker === 'user') s.userStarts += 1; else if (picker) s.appStarts += 1;
      if (picker) s.startPickers = incrementBucket(s.startPickers, picker);
      s.lastPlayedAt = laterIso(s.lastPlayedAt, event.createdAt);
      s.represented.push({ id: event.id || null, kind: 'start', ...(picker ? { pickedBy: picker } : {}), ...details });
    } else if (isComplete) {
      const picker = resolveCompactedPicker(event, lastStartPicker.get(songKey) || null);
      s.completes += 1;
      s.lastPlayedAt = laterIso(s.lastPlayedAt, event.createdAt);
      s.represented.push({ id: event.id || null, kind: 'complete', ...details, ...(picker ? { pickedBy: picker } : {}) });
    } else if (isDjComplete) {
      const picker = resolveCompactedPicker(event, lastStartPicker.get(songKey) || null);
      s.djCompletes += 1;
      s.lastPlayedAt = laterIso(s.lastPlayedAt, event.createdAt);
      s.represented.push({ id: event.id || null, kind: 'dj-complete', ...details, ...(picker ? { pickedBy: picker } : {}) });
    } else {
      const picker = resolveCompactedPicker(event, lastStartPicker.get(songKey) || null);
      const isEarly = eventPosition(event) < EARLY_SKIP_SECONDS;
      if (isEarly) {
        s.earlySkips += 1;
        if (picker) s.earlySkipPickers = incrementBucket(s.earlySkipPickers, picker);
      } else {
        s.lateSkips += 1;
        if (picker) s.lateSkipPickers = incrementBucket(s.lateSkipPickers, picker);
      }
      s.lastSkippedAt = laterIso(s.lastSkippedAt, event.createdAt);
      s.represented.push({ id: event.id || null, kind: isEarly ? 'early-skip' : 'late-skip', ...details, ...(picker ? { pickedBy: picker } : {}) });
    }
    dayBucket[songKey] = s;
  }
  return out;
}

/**
 * Merge a batch into an existing log body. Returns { events, dailySummaries }.
 * Dedupes by id (incoming wins), newest first, caps raw events and compacts
 * evicted ones into dailySummaries.
 */
export function mergePlaybackLog(current = {}, incoming = [], { cap = MAX_PLAYBACK_LOG_EVENTS } = {}) {
  const byId = new Map();
  const existing = Array.isArray(current.events) ? current.events : [];
  for (const event of [...existing, ...incoming]) {
    if (event && event.id) byId.set(event.id, event);
  }
  const sorted = [...byId.values()].sort((a, b) => timeOf(b.createdAt) - timeOf(a.createdAt));
  const events = sorted.slice(0, cap);
  const evicted = sorted.slice(cap);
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
        const counters = { start: 0, complete: 0, 'dj-complete': 0, early: 0, late: 0 };
        for (const entry of raw.represented) {
          if (!entry) continue;
          const idExtra = { sourceEventId: entry.id || null, ...(entry.createdAt ? { createdAt: entry.createdAt } : {}), ...(entry.sessionId ? { sessionId: entry.sessionId } : {}), ...(entry.positionSeconds != null ? { positionSeconds: entry.positionSeconds } : {}), ...(entry.durationSeconds != null ? { durationSeconds: entry.durationSeconds } : {}) };
          const pickerExtra = { ...(entry.pickedBy ? { pickedBy: entry.pickedBy } : {}), ...(entry.sourceType ? { sourceType: entry.sourceType } : {}) };
          if (entry.kind === 'snapshot') {
            push('snapshot', events.length, { eventType: entry.eventType, ...pickerExtra, ...idExtra });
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
    }
  }
  return events;
}

/**
 * Drop synthetic events that are already represented by raw events:
 * - Tracked summaries (carrying `sourceEventId`) are dropped only when that raw event id is present.
 * - Legacy summaries (without `sourceEventId`) fall back to day-level shadowing.
 */
export function dropShadowedSynthetic(events = []) {
  const rawIds = new Set();
  const realDays = new Set();
  for (const event of events) {
    if (!event?.synthetic) {
      const id = event?.id || event?.eventId;
      if (id) rawIds.add(id);
      const day = utcDay(event?.createdAt);
      if (day) realDays.add(day);
    }
  }
  return events.filter(event => {
    if (!event?.synthetic) return true;
    if ('sourceEventId' in event) {
      return !event.sourceEventId || !rawIds.has(event.sourceEventId);
    }
    return !realDays.has(utcDay(event.createdAt));
  });
}

/** Raw Drive events plus synthetic events from summaries, without double counting. */
export function driveLogToEvents({ events = [], dailySummaries = {} } = {}) {
  return dropShadowedSynthetic([...events, ...summariesToEvents(dailySummaries)]);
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
} = {}) {
  let buffer = [];
  let timer = null;
  let chain = Promise.resolve();

  const clear = () => {
    if (timer !== null) { clearTimer(timer); timer = null; }
  };

  // Every write goes through one chain, so two writes never overlap.
  const submit = events => {
    const batch = events.slice();
    const run = chain.then(() => write(batch));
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
