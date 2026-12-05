// Playback-log helpers shared by GoogleDriveService (pure merge/compaction) and
// App.jsx (serialized, batched flush). No browser or Drive dependencies.

export const PLAYBACK_LOG_SCHEMA_VERSION = 2;
export const MAX_PLAYBACK_LOG_EVENTS = 2000;
export const EARLY_SKIP_SECONDS = 60;
export const FLUSH_BATCH_SIZE = 20;
export const FLUSH_DELAY_MS = 8000;

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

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
  return { starts: 0, userStarts: 0, appStarts: 0, completes: 0, earlySkips: 0, lateSkips: 0, lastPlayedAt: '', lastSkippedAt: '' };
}

function laterIso(a, b) {
  return timeOf(b) > timeOf(a) ? b : a;
}

function eventPosition(event) {
  const n = Number(event.positionSeconds ?? event.secondsPlayed ?? 0);
  return Number.isFinite(n) ? n : 0;
}

/** Fold raw events into a copy of dailySummaries (per UTC day, per songKey). */
export function compactEventsIntoSummaries(summaries, events) {
  const out = { ...(isPlainObject(summaries) ? summaries : {}) };
  for (const event of events) {
    const day = utcDay(event.createdAt);
    const songKey = event.songKey;
    if (!day || !songKey) continue;
    const type = String(event.eventType || '');
    const isStart = type === 'playback-start';
    const isComplete = type === 'playback-complete' || type === 'complete';
    const isSkip = type === 'user-skip';
    if (!isStart && !isComplete && !isSkip) continue;
    const dayBucket = out[day] = { ...(out[day] || {}) };
    const s = dayBucket[songKey] = { ...emptySummary(), ...(dayBucket[songKey] || {}) };
    if (isStart) {
      s.starts += 1;
      const user = event.userInitiated === true || event.startedBy === 'user' || event.pickedBy === 'user';
      if (user) s.userStarts += 1; else s.appStarts += 1;
      s.lastPlayedAt = laterIso(s.lastPlayedAt, event.createdAt);
    } else if (isComplete) {
      s.completes += 1;
      s.lastPlayedAt = laterIso(s.lastPlayedAt, event.createdAt);
    } else {
      if (eventPosition(event) < EARLY_SKIP_SECONDS) s.earlySkips += 1; else s.lateSkips += 1;
      s.lastSkippedAt = laterIso(s.lastSkippedAt, event.createdAt);
    }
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
      for (let i = 0; i < s.starts; i += 1) {
        push('start', i, { eventType: 'playback-start', userInitiated: i < s.userStarts });
      }
      for (let i = 0; i < s.completes; i += 1) push('complete', i, { eventType: 'playback-complete' });
      for (let i = 0; i < s.earlySkips; i += 1) {
        push('early', i, { eventType: 'user-skip', userInitiated: true, positionSeconds: 15, secondsPlayed: 15 });
      }
      for (let i = 0; i < s.lateSkips; i += 1) {
        push('late', i, { eventType: 'user-skip', userInitiated: true, positionSeconds: 120, secondsPlayed: 120 });
      }
    }
  }
  return events;
}

/** Drop synthetic events for any UTC day that has real (non-synthetic) events. */
export function dropShadowedSynthetic(events = []) {
  const realDays = new Set();
  for (const event of events) {
    if (!event.synthetic) {
      const day = utcDay(event.createdAt);
      if (day) realDays.add(day);
    }
  }
  return events.filter(event => !event.synthetic || !realDays.has(utcDay(event.createdAt)));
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
