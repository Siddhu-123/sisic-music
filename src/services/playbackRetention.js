import { canCompactPlaybackEvent, compactEventsIntoSummaries, summariesToEvents, utcDay } from './playbackLogSync.js';

export const PLAYBACK_LIMIT = 5000;
export const RETENTION_BATCH_SIZE = 500;
const MAX_RETENTION_BATCHES_PER_RUN = 500;
const INCREMENTAL_READ_MAX_DELTA = 32;
const DAY_MS = 24 * 60 * 60 * 1000;
const RETENTION_KEY = 'playbackRetentionLastRun';
const RETENTION_LOCK_NAME = 'sisic:playback-retention';
const activeRetentionDbs = new WeakSet();

// The newest `limit` events, returned oldest-first as every consumer expects.
export async function newestPlaybackEvents(table, limit = PLAYBACK_LIMIT) {
  return (await table.orderBy('createdAt').reverse().limit(limit).toArray()).reverse();
}

const TABLE_TRACKERS = new WeakMap();

function ensureTableTracker(table) {
  if (!table || typeof table !== 'object' || typeof table.hook !== 'function') return null;
  let tracker = TABLE_TRACKERS.get(table);
  if (tracker) return tracker;
  tracker = {
    seq: 0,
    nonAppendSeq: 0,
    recentCreates: [],
  };
  table.hook('creating', (_primKey, obj) => {
    tracker.seq += 1;
    tracker.recentCreates.push({ seq: tracker.seq, createdAt: obj?.createdAt ?? '' });
    if (tracker.recentCreates.length > INCREMENTAL_READ_MAX_DELTA * 2) {
      tracker.recentCreates.shift();
    }
  });
  table.hook('updating', () => {
    tracker.seq += 1;
    tracker.nonAppendSeq += 1;
  });
  table.hook('deleting', () => {
    tracker.seq += 1;
    tracker.nonAppendSeq += 1;
  });
  TABLE_TRACKERS.set(table, tracker);
  return tracker;
}

function isAtOrAfterCreatedAt(candidate, baseline) {
  if (!baseline) return candidate !== '' && candidate != null;
  if (candidate === '' || candidate == null) return false;
  if (typeof candidate === 'number' && typeof baseline === 'number') return candidate >= baseline;
  const candidateMs = Date.parse(candidate);
  const baselineMs = Date.parse(baseline);
  if (Number.isFinite(candidateMs) && Number.isFinite(baselineMs)) return candidateMs >= baselineMs;
  return String(candidate) >= String(baseline);
}

/**
 * Incremental reader for `useLiveQuery` on `playbackEvents`: only when table
 * mutation hooks confirm an append-only batch (`1..32` rows at the newest end,
 * with no updates, deletes, or unhooked/cross-tab writes), reads `delta + 1`
 * rows instead of loading and reversing all `PLAYBACK_LIMIT` events.
 */
export function createNewestPlaybackEventsReader(limit = PLAYBACK_LIMIT) {
  let cachedRows = null;
  let cachedCount = 0;
  let lastCreatedAt = '';
  let lastEventId = '';
  let lastSeq = null;
  let lastNonAppendSeq = null;

  const reset = (rows, seq = null, nonAppendSeq = null) => {
    cachedRows = rows;
    const tail = rows[rows.length - 1];
    lastCreatedAt = tail?.createdAt ?? '';
    lastEventId = tail?.eventId || tail?.id || '';
    lastSeq = seq;
    lastNonAppendSeq = nonAppendSeq;
    return rows;
  };

  return async function readNewest(table) {
    const tracker = ensureTableTracker(table);
    const startSeq = tracker ? tracker.seq : null;
    const startNonAppendSeq = tracker ? tracker.nonAppendSeq : null;

    if (typeof table?.count !== 'function') {
      const rows = await newestPlaybackEvents(table, limit);
      const clean = tracker && tracker.seq === startSeq && tracker.nonAppendSeq === startNonAppendSeq;
      return reset(rows, clean ? startSeq : null, clean ? startNonAppendSeq : null);
    }

    const totalCount = await table.count();
    const delta = totalCount - cachedCount;
    const createdSinceLast = tracker && lastSeq !== null
      ? tracker.recentCreates.filter(entry => entry.seq > lastSeq && entry.seq <= startSeq)
      : [];
    const knownAppendOnly = Boolean(
      tracker
      && lastSeq !== null
      && lastNonAppendSeq !== null
      && cachedRows
      && cachedRows.length > 0
      && delta > 0
      && delta <= INCREMENTAL_READ_MAX_DELTA
      && startNonAppendSeq === lastNonAppendSeq
      && (startSeq - lastSeq) === delta
      && createdSinceLast.length === delta
      && createdSinceLast.every(entry => isAtOrAfterCreatedAt(entry.createdAt, lastCreatedAt)),
    );

    if (knownAppendOnly) {
      const tail = await table.orderBy('createdAt').reverse().limit(delta + 1).toArray();
      const anchor = tail[delta];
      const anchorId = anchor?.eventId || anchor?.id || '';
      const stillClean = tracker.seq === startSeq && tracker.nonAppendSeq === startNonAppendSeq;
      if (stillClean && tail.length === delta + 1 && anchorId === lastEventId && (anchor?.createdAt ?? '') === lastCreatedAt) {
        const appended = tail.slice(0, delta).reverse();
        const combined = cachedRows.concat(appended);
        const nextRows = combined.length > limit ? combined.slice(combined.length - limit) : combined;
        cachedCount = totalCount;
        return reset(nextRows, startSeq, startNonAppendSeq);
      }
    }

    const rows = await newestPlaybackEvents(table, limit);
    cachedCount = totalCount;
    const clean = tracker && tracker.seq === startSeq && tracker.nonAppendSeq === startNonAppendSeq;
    return reset(rows, clean ? startSeq : null, clean ? startNonAppendSeq : null);
  };
}

// Only delete records the shared compactor can actually represent.
export function compactPlaybackBatch(summaries, events) {
  const normalized = events.map(event => ({
    ...event,
    id: event.eventId || event.id,
    positionSeconds: event.positionSeconds ?? event.secondsPlayed ?? event.currentTime,
    durationSeconds: event.durationSeconds ?? event.duration,
  }));
  const next = compactEventsIntoSummaries(summaries, normalized);
  for (const event of normalized) {
    if (!event.id) continue;
    const day = utcDay(event.createdAt);
    const summary = next[day]?.[event.songKey];
    const index = summary?.represented?.findIndex(entry => entry.id === event.id);
    if (index == null || index < 0) continue;
    const extra = {};
    for (const key of ['context', 'sourceSurface', 'source']) {
      if (event[key] != null) extra[key] = event[key];
    }
    if (Object.keys(extra).length) {
      const represented = [...summary.represented];
      represented[index] = { ...represented[index], ...extra };
      next[day] = { ...next[day], [event.songKey]: { ...summary, represented } };
    }
  }
  const compactedSet = new Set();
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index];
    const normalizedId = normalized[index].id;
    if (!event?.eventId || !normalizedId) continue;
    const day = utcDay(event.createdAt);
    const represented = next[day]?.[event.songKey]?.represented;
    if (Array.isArray(represented) && represented.some(item => item.id === normalizedId)) {
      compactedSet.add(event.eventId);
    }
  }
  return { summaries: next, compactedIds: [...compactedSet] };
}

export function expandPlaybackSummaries(summaries) {
  const extras = new Map();
  for (const [day, songs] of Object.entries(summaries || {})) {
    for (const [songKey, summary] of Object.entries(songs || {})) {
      for (const entry of summary?.represented || []) {
        if (!entry?.id) continue;
        const extra = {};
        for (const key of ['context', 'sourceSurface', 'source']) {
          if (entry[key] != null) extra[key] = entry[key];
        }
        extras.set(JSON.stringify([day, songKey, entry.id]), extra);
      }
    }
  }
  return summariesToEvents(summaries).map(event => ({
    ...event,
    ...extras.get(JSON.stringify([utcDay(event.createdAt), event.songKey, event.sourceEventId])),
  }));
}

export async function compactRetentionBatchDetailed(db, cutoff) {
  return db.transaction('rw', db.playbackEvents, db.playbackSummaries, async () => {
    // Shared predicate keeps filter-in aligned with what the compactor can represent.
    const rows = await db.playbackEvents.where('createdAt').below(cutoff)
      .filter(event => canCompactPlaybackEvent(event, { requireId: true }))
      .limit(RETENTION_BATCH_SIZE).toArray();
    if (!rows.length) return { scanned: 0, compacted: 0 };
    const keys = [...new Map(rows.map(row => {
      const day = utcDay(row.createdAt);
      return [JSON.stringify([day, row.songKey]), [day, row.songKey]];
    })).values()];
    const existing = await db.playbackSummaries.bulkGet(keys);
    const summaries = {};
    for (const row of existing) if (row) (summaries[row.day] ||= {})[row.songKey] = row.summary;
    const result = compactPlaybackBatch(summaries, rows);
    const toPut = [];
    const writtenIds = new Set();
    for (const [day, songKey] of keys) {
      const summary = result.summaries[day]?.[songKey];
      if (!summary || !Array.isArray(summary.represented)) continue;
      toPut.push({ day, songKey, summary });
      for (const entry of summary.represented) {
        if (entry?.id) writtenIds.add(entry.id);
      }
    }
    // Never delete a raw event unless its ID is present in a stored summary written before delete.
    const deletableIds = result.compactedIds.filter(id => writtenIds.has(id));
    if (toPut.length) await db.playbackSummaries.bulkPut(toPut);
    if (deletableIds.length) await db.playbackEvents.bulkDelete(deletableIds);
    return { scanned: rows.length, compacted: deletableIds.length };
  });
}

export async function compactRetentionBatch(db, cutoff) {
  const { compacted } = await compactRetentionBatchDetailed(db, cutoff);
  return compacted;
}

export async function getPlaybackSummaries(db) {
  const rows = await db.playbackSummaries.toArray();
  const summaries = {};
  for (const row of rows) (summaries[row.day] ||= {})[row.songKey] = row.summary;
  return summaries;
}

function idle(callback) {
  if (typeof globalThis.requestIdleCallback === 'function') globalThis.requestIdleCallback(callback, { timeout: 30000 });
  else setTimeout(callback, 1000);
}

function idleYield() {
  return new Promise(resolve => idle(resolve));
}

function hasBrowserWebLocks() {
  return typeof globalThis.navigator?.locks?.request === 'function';
}

// Claim a daily run across tabs (via Web Locks when available, or metadata transaction fallback).
export function schedulePlaybackRetention(db, { requestLock } = {}) {
  if (!db || activeRetentionDbs.has(db)) return;
  activeRetentionDbs.add(db);
  idle(async () => {
    try {
      const useLock = typeof requestLock === 'function' || hasBrowserWebLocks();
      const runWithLock = typeof requestLock === 'function'
        ? (name, fn) => requestLock(name, { ifAvailable: true }, lock => (lock ? fn() : false))
        : (name, fn) => globalThis.navigator.locks.request(name, { ifAvailable: true }, lock => (lock ? fn() : false));

      const execute = async () => {
        const now = Date.now();
        if (useLock) {
          const previous = await db.transaction('r', db.metadata, () => db.metadata.get(RETENTION_KEY));
          if (now - Number(previous?.value || 0) < DAY_MS) return;
        } else {
          const claimed = await db.transaction('rw', db.metadata, async () => {
            const previous = await db.metadata.get(RETENTION_KEY);
            if (now - Number(previous?.value || 0) < DAY_MS) return false;
            await db.metadata.put({ key: RETENTION_KEY, value: now });
            return true;
          });
          if (!claimed) return;
        }

        const cutoff = new Date(now - 180 * DAY_MS).toISOString();
        for (let batch = 0; batch < MAX_RETENTION_BATCHES_PER_RUN; batch += 1) {
          const { scanned, compacted } = await compactRetentionBatchDetailed(db, cutoff);
          if (compacted === 0 || scanned < RETENTION_BATCH_SIZE) break;
          await idleYield();
        }
        if (useLock) {
          await db.transaction('rw', db.metadata, () => db.metadata.put({ key: RETENTION_KEY, value: now }));
        }
      };

      if (useLock) await runWithLock(RETENTION_LOCK_NAME, execute);
      else await execute();
    } catch (error) {
      console.error('Playback retention failed:', error);
    } finally {
      activeRetentionDbs.delete(db);
    }
  });
}
