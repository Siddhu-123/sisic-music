import { compactEventsIntoSummaries, utcDay } from './playbackLogSync.js';

export const PLAYBACK_LIMIT = 5000;
export const RETENTION_BATCH_SIZE = 500;
const DAY_MS = 24 * 60 * 60 * 1000;
const RETENTION_KEY = 'playbackRetentionLastRun';

// The newest `limit` events, returned oldest-first as every consumer expects.
export async function newestPlaybackEvents(table, limit = PLAYBACK_LIMIT) {
  return (await table.orderBy('createdAt').reverse().limit(limit).toArray()).reverse();
}

// Only delete records the shared compactor can actually represent.
export function compactPlaybackBatch(summaries, events) {
  const normalized = events.map(event => ({ ...event, id: event.eventId || event.id }));
  const next = compactEventsIntoSummaries(summaries, normalized);
  const compactedIds = events.filter((event, index) => {
    const day = utcDay(event.createdAt);
    const represented = next[day]?.[event.songKey]?.represented;
    return event.eventId && normalized[index].id && Array.isArray(represented)
      && represented.some(item => item.id === normalized[index].id);
  }).map(event => event.eventId);
  return { summaries: next, compactedIds };
}

export async function compactRetentionBatch(db, cutoff) {
  return db.transaction('rw', db.playbackEvents, db.playbackSummaries, async () => {
    // Filtering avoids getting stuck behind unrepresentable records.
    const rows = await db.playbackEvents.where('createdAt').below(cutoff)
      .filter(event => {
        if (!event.eventId || !event.songKey || !utcDay(event.createdAt)) return false;
        if (['playback-start', 'playback-complete', 'complete', 'user-skip', 'playback-stop', 'playback-pause', 'playback-short-ended', 'user-prev', 'playback-stream-error', 'playback-resume'].includes(event.eventType)) return true;
        const position = Number(event.positionSeconds ?? event.secondsPlayed ?? event.currentTime ?? 0);
        const duration = Number(event.durationSeconds ?? event.duration ?? 0);
        return event.eventType === 'dj-transition' && duration > 0 && position / duration >= 0.8;
      }).limit(RETENTION_BATCH_SIZE).toArray();
    if (!rows.length) return 0;
    const keys = [...new Map(rows.map(row => {
      const day = utcDay(row.createdAt);
      return [JSON.stringify([day, row.songKey]), [day, row.songKey]];
    })).values()];
    const existing = await db.playbackSummaries.bulkGet(keys);
    const summaries = {};
    for (const row of existing) if (row) (summaries[row.day] ||= {})[row.songKey] = row.summary;
    const result = compactPlaybackBatch(summaries, rows);
    await db.playbackSummaries.bulkPut(keys.map(([day, songKey]) => ({ day, songKey, summary: result.summaries[day][songKey] })));
    await db.playbackEvents.bulkDelete(result.compactedIds);
    return result.compactedIds.length;
  });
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

// Not scheduled yet: taste and listening-time code must read the summaries before raw events are deleted.
export function schedulePlaybackRetention(db) {
  idle(async () => {
    try {
      const now = Date.now();
      const claimed = await db.transaction('rw', db.metadata, async () => {
        const previous = await db.metadata.get(RETENTION_KEY);
        if (now - Number(previous?.value || 0) < DAY_MS) return false;
        await db.metadata.put({ key: RETENTION_KEY, value: now });
        return true;
      });
      if (!claimed) return;
      const cutoff = new Date(now - 180 * DAY_MS).toISOString();
      const nextBatch = async () => {
        try {
          if (await compactRetentionBatch(db, cutoff) === RETENTION_BATCH_SIZE) idle(nextBatch);
        } catch (error) { console.error('Playback retention failed:', error); }
      };
      await nextBatch();
    } catch (error) { console.error('Playback retention failed:', error); }
  });
}
