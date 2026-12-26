import { fetchMyEvents, isUserDataApiAvailable, postMyEvents } from './userDataApi.js';
import { keepIndexCopy, packText, readIndexCopy, unpackText } from './indexCopies.js';

const MIGRATION_KEY = 'sisic_history_migrated_v1';
let migrationInFlight = null;

function parseContext(value) {
  try {
    const context = typeof value === 'string' ? JSON.parse(value) : value;
    return context && typeof context === 'object' && !Array.isArray(context) ? context : null;
  } catch {
    return null;
  }
}

export function rowToPlaybackEvent(row) {
  return {
    id: row.id,
    songKey: row.song_key || '',
    eventType: row.event_type || 'playback-event',
    secondsPlayed: Number(row.seconds_played ?? 0),
    durationSeconds: Number(row.duration_seconds ?? 0),
    skipReason: row.skip_reason || '',
    sessionId: row.session_id || '',
    context: parseContext(row.context_json),
    sourceSurface: row.source_surface || 'player',
    createdAt: new Date(Number(row.created_at)).toISOString(),
    artist: '',
    track: '',
    driveFileId: '',
    positionSeconds: Number(row.seconds_played ?? 0),
    expectedFullPlay: false,
    userInitiated: false,
    message: '',
    createdBy: '',
  };
}

export function playbackEventToApi(event) {
  return {
    id: event.id,
    song_key: event.songKey || '',
    event_type: event.eventType || 'playback-event',
    seconds_played: Number(event.secondsPlayed ?? event.positionSeconds ?? 0),
    duration_seconds: Number(event.durationSeconds ?? 0),
    skip_reason: event.skipReason || '',
    session_id: event.sessionId || '',
    context_json: parseContext(event.context) ? JSON.stringify(parseContext(event.context)) : null,
    source_surface: event.sourceSurface || event.source || 'player',
    created_at: event.createdAt == null ? Date.now() : new Date(event.createdAt).getTime(),
  };
}

const MOST = 2000; // server cap: newest 2,000 events keeps the free-tier CPU budget safe
const DAY = 24 * 60 * 60 * 1000;
const deviceCopy = {
  read: async () => { const packed = await readIndexCopy('my-play-events', 1); return packed ? JSON.parse(await unpackText(packed)) : null; },
  write: async copy => keepIndexCopy('my-play-events', 1, await packText(JSON.stringify(copy))),
};

// The newest rows, of which this device mostly has all but a few. Three days are asked for again, for what another device
// sent late, and once a week everything. Its own newest row must be in the answer, or the copy is not of this account.
async function newestRows(copy, now) {
  const kept = await copy.read().catch(() => null);
  if (kept?.rows?.length && now - kept.fullAt < 7 * DAY) {
    const fresh = await fetchMyEvents({ limit: MOST, since: Math.max(0, kept.rows[0].created_at - 3 * DAY) });
    if (fresh.some(row => row.id === kept.rows[0].id)) {
      const known = new Set(fresh.map(row => row.id));
      const rows = [...fresh, ...kept.rows.filter(row => !known.has(row.id))].sort((a, b) => b.created_at - a.created_at).slice(0, MOST);
      return { rows, fullAt: kept.fullAt };
    }
  }
  return { rows: (await fetchMyEvents({ limit: MOST })).slice(0, MOST), fullAt: now };
}

export async function loadMyPlaybackEvents({ driveService, folderId, copy = deviceCopy, now = Date.now() }) {
  if (await isUserDataApiAvailable()) {
    const newest = await newestRows(copy, now);
    copy.write(newest).catch(() => {}); // only costs the saving next time
    return { events: newest.rows.map(rowToPlaybackEvent), source: 'api' };
  }
  const { events } = await driveService.readPlaybackLog(folderId);
  return { events, source: 'drive' };
}

export async function writePlaybackEvents({ driveService, folderId, events = [] }) {
  if (await isUserDataApiAvailable()) {
    for (let offset = 0; offset < events.length; offset += 200) {
      await postMyEvents(events.slice(offset, offset + 200).map(playbackEventToApi));
    }
    return;
  }
  return driveService.appendPlaybackLogs(folderId, events);
}

export async function writePlaybackEvent({ driveService, folderId, event }) {
  if (await isUserDataApiAvailable()) {
    return postMyEvents([playbackEventToApi(event)]);
  }
  return driveService.appendPlaybackLog(folderId, event);
}

async function migrateLegacyDriveHistory({ driveService, folderId }) {
  if (!await isUserDataApiAvailable()) return;
  try {
    if (globalThis.localStorage?.getItem(MIGRATION_KEY) === '1') return;
  } catch { /* Storage may be disabled. API history still prevents reimporting. */ }
  if ((await fetchMyEvents({ limit: 1 })).length) return;
  if (!await driveService.isFolderOwnedByMe(folderId)) return;
  const { events } = await driveService.readPlaybackLog(folderId);
  for (let offset = 0; offset < events.length; offset += 200) {
    await postMyEvents(events.slice(offset, offset + 200).map(playbackEventToApi));
  }
  try {
    globalThis.localStorage?.setItem(MIGRATION_KEY, '1');
  } catch { /* Successful migration must not block history loading. */ }
}

export async function migrateLegacyDriveHistoryOnce(options) {
  if (!migrationInFlight) {
    migrationInFlight = migrateLegacyDriveHistory(options).finally(() => {
      migrationInFlight = null;
    });
  }
  return migrationInFlight;
}
