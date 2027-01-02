import { fetchMyEvents, isUserDataInDrive, postMyEvents } from './userDataApi.js';
import { accountStorage, currentAccount } from './accountStore.js';
import { driveLogToEvents } from './playbackLogSync.js';
import { keepIndexCopy, packText, readIndexCopy, unpackText } from './indexCopies.js';

const MIGRATION_KEY = 'sisic_history_migrated_v1'; // '1': single plays only; '2': also those folded into days
const LEFT_OUT_KEY = 'sisic_history_left_out_v1'; // how many of them were too old for the account
export const ACCOUNT_KEEPS_DAYS = 730; // as RETENTION_MS in functions/api/me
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
  // The server has one column for time, which holds the position; the seconds heard travel with the context, as does who chose the song.
  const { heardSeconds, pickedBy, ...context } = parseContext(row.context_json) || {};
  return {
    id: row.id,
    songKey: row.song_key || '',
    eventType: row.event_type || 'playback-event',
    secondsPlayed: Number(row.seconds_played ?? 0),
    durationSeconds: Number(row.duration_seconds ?? 0),
    skipReason: row.skip_reason || '',
    sessionId: row.session_id || '',
    context: Object.keys(context).length ? context : null,
    ...(Number.isFinite(heardSeconds) ? { heardSeconds } : {}),
    ...(typeof pickedBy === 'string' ? { pickedBy } : {}),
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
  const context = { ...parseContext(event.context), ...(Number.isFinite(event.heardSeconds) ? { heardSeconds: event.heardSeconds } : {}),
    ...(event.pickedBy ? { pickedBy: event.pickedBy } : {}) };
  return {
    id: event.id,
    song_key: event.songKey || '',
    event_type: event.eventType || 'playback-event',
    seconds_played: Number(event.secondsPlayed ?? event.positionSeconds ?? 0),
    duration_seconds: Number(event.durationSeconds ?? 0),
    skip_reason: event.skipReason || '',
    session_id: event.sessionId || '',
    context_json: Object.keys(context).length ? JSON.stringify(context) : null,
    source_surface: event.sourceSurface || event.source || 'player',
    created_at: event.createdAt == null ? Date.now() : new Date(event.createdAt).getTime(),
  };
}

const PAGE = 2000; // the most the server gives at once, which keeps it within its free CPU time
const KEEP = 6000; // the newest ones a device works with: about 1 MB, and merged with each new play in a few milliseconds
const DAY = 24 * 60 * 60 * 1000;
const deviceCopy = {
  read: async () => { const packed = await readIndexCopy('my-play-events', 2); return packed ? JSON.parse(await unpackText(packed)) : null; },
  write: async copy => keepIndexCopy('my-play-events', 2, await packText(JSON.stringify(copy))),
};

/** The newest rows, at most `most`, and whether there may be older ones. */
async function readRows({ since, most }) {
  const rows = [];
  for (let last; rows.length < most; last = rows.at(-1)) {
    const limit = Math.min(PAGE, most - rows.length);
    const page = await fetchMyEvents({ since, limit, before: last?.created_at, beforeId: last?.id });
    if (last && page.some(row => row.id === last.id)) throw new Error('The server gave the same plays again.');
    rows.push(...page);
    if (page.length < limit) return { rows, more: false };
  }
  return { rows, more: true };
}

// The newest rows, of which this device mostly has all but a few. Three days are asked for again, for what another device
// sent late, and once a week everything. Its own newest row must be in the answer, or the copy is not of this account.
async function newestRows(copy, now) {
  const kept = await copy.read().catch(() => null);
  if (kept?.rows?.length && now - kept.fullAt < 7 * DAY) {
    const { rows: fresh, more } = await readRows({ most: KEEP, since: Math.max(0, kept.rows[0].created_at - 3 * DAY) });
    if (fresh.some(row => row.id === kept.rows[0].id)) {
      const known = new Set(fresh.map(row => row.id));
      const rows = [...fresh, ...kept.rows.filter(row => !known.has(row.id))].sort((a, b) => b.created_at - a.created_at);
      return { rows: rows.slice(0, KEEP), more: more || kept.more || rows.length > KEEP, fullAt: kept.fullAt };
    }
  }
  return { ...await readRows({ most: KEEP }), fullAt: now };
}

/**
 * `since` is the time of the oldest play given here when the account has older ones, which `loadAllMyPlaybackEvents` reads.
 * It is '' when these are all there are, and null when the account could not be asked.
 */
export async function loadMyPlaybackEvents({ driveService, folderId, copy = deviceCopy, account = currentAccount(), now = Date.now() }) {
  if (isUserDataInDrive()) return { events: (await driveService.readPlaybackLog(folderId)).events, source: 'drive' };
  let newest;
  try {
    newest = await newestRows(copy, now);
  } catch (error) {
    const kept = await copy.read().catch(() => null);
    if (!account || kept?.account !== account || !kept.rows?.length) throw error; // only the server tells whose an unnamed copy is
    console.warn('The account\'s plays could not be read; showing the ones kept here:', error);
    return { events: kept.rows.map(rowToPlaybackEvent), source: 'device', since: null };
  }
  copy.write({ ...newest, account }).catch(() => {}); // only costs the saving next time
  const events = newest.rows.map(rowToPlaybackEvent);
  return { events, source: 'api', since: newest.more ? events.at(-1).createdAt : '' };
}

export const loadAllMyPlaybackEvents = async () => (await readRows({ most: Infinity })).rows.map(rowToPlaybackEvent);

export async function writePlaybackEvents({ driveService, folderId, events = [] }) {
  if (isUserDataInDrive()) return driveService.appendPlaybackLogs(folderId, events);
  for (let offset = 0; offset < events.length; offset += 200) {
    await postMyEvents(events.slice(offset, offset + 200).map(playbackEventToApi));
  }
}

export async function writePlaybackEvent({ driveService, folderId, event }) {
  if (isUserDataInDrive()) return driveService.appendPlaybackLog(folderId, event);
  return postMyEvents([playbackEventToApi(event)]);
}

// An old log folds plays into a count per song and day. They keep the id they had, or get one that is the same every time.
const foldedPlay = event => {
  const id = event.sourceEventId || event.id;
  let hash = 0;
  for (const char of id) hash = (Math.imul(hash, 31) + char.codePointAt(0)) >>> 0;
  return {
    ...event,
    id: id.length > 128 ? `${id.slice(0, 80)} ${hash.toString(36)} ${id.slice(-36)}` : id,
  };
};

async function migrateLegacyDriveHistory({ driveService, folderId }) {
  if (isUserDataInDrive()) return;
  const storage = accountStorage();
  const moved = storage?.getItem(MIGRATION_KEY);
  if (moved === '2') return;
  // Plays already there do not say that all of the old ones are: an earlier try may have broken off. They are sent once
  // more, and the server skips what it has. Only a browser that cannot keep the mark leaves it at that.
  if (!storage && (await fetchMyEvents({ limit: 1 })).length) return;
  if (!await driveService.isFolderOwnedByMe(folderId)) return;
  const log = await driveService.readPlaybackLog(folderId);
  const folded = driveLogToEvents(log).filter(event => event.synthetic).map(foldedPlay);
  const single = moved === '1' ? [] : log.events.map(event => (event.id ? event : { ...event, id: `legacy ${event.createdAt} ${event.eventType} ${event.songKey}`.slice(0, 128) }));
  const events = [...single, ...folded];
  let leftOut = moved === '1' ? log.events.filter(event => Date.parse(event.createdAt) < Date.now() - ACCOUNT_KEEPS_DAYS * DAY).length : 0;
  for (let offset = 0; offset < events.length; offset += 200) {
    leftOut += (await postMyEvents(events.slice(offset, offset + 200).map(playbackEventToApi))).tooOld || 0;
  }
  try { storage?.setItem(LEFT_OUT_KEY, String(leftOut)); storage?.setItem(MIGRATION_KEY, '2'); } catch { /* must not block history loading */ }
}

/** How many plays of the old log in Drive the account did not take, because they are older than what it keeps. */
export const playsLeftOut = () => Number(accountStorage()?.getItem(LEFT_OUT_KEY)) || 0;

export async function migrateLegacyDriveHistoryOnce(options) {
  if (!migrationInFlight) {
    migrationInFlight = migrateLegacyDriveHistory(options).finally(() => {
      migrationInFlight = null;
    });
  }
  return migrationInFlight;
}
