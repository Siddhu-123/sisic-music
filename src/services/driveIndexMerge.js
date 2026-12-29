import { canonicalAudioFilename } from '../songIdentity.js';
import { compactEventsIntoSummaries } from './playbackLogSync.js';

// What makes an entry the same one, for the lists where the general order below would not say.
const LIST_IDENTITY = {
  decisions: entry => `${entry.songKey} ${entry.candidateId || entry.sourceUrl}`, // one song has a decision per candidate
  playlists: entry => entry.playlistKey || entry.playlistId || entry.id,
  imports: entry => entry.entityKey || entry.songKey,
  deleted: entry => `${entry.songKey} ${entry.previousDriveFileId || ''}`, // a song can be deleted, downloaded again and deleted again
};
const anyIdentity = entry => entry.id || entry.eventId || entry.jobId || entry.playlistId || entry.songKey;

const timestamp = entry => Date.parse(entry?.updatedAt || entry?.deletedAt || '') || 0;
const deleted = entry => Boolean(entry?.deleted || entry?.tombstone || entry?.deletedAt);
const isObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/** The same text for the same content, whatever order its fields were set in. The order inside lists counts. */
const plain = value => JSON.stringify(value, (_key, item) => (isObject(item) ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item));
const same = (one, other) => one === other || JSON.stringify(one) === JSON.stringify(other) || plain(one) === plain(other);

/** Two devices changed different fields of one song: both changes stay. For one field changed twice, `winner` decides. */
function mergeFields(base, winner, other) {
  const merged = { ...winner };
  for (const key of new Set([...Object.keys(base), ...Object.keys(other)])) {
    if (!same(other[key], base[key]) && same(winner[key], base[key])) {
      if (key in other) merged[key] = other[key]; else delete merged[key];
    }
  }
  return merged;
}

// Once the Mac has a job, or is done with it, stopping or restarting it from a list that was older does not count.
const takenUp = job => ['downloading', 'done'].includes(job.status);
const notBegun = job => ['queued', 'cancelled'].includes(job.status);

const JOB_DESCRIPTION = ['artist', 'track', 'title', 'album', 'description', 'lyrics', 'genre', 'releaseDate', 'coverArtUrl', 'metadataStatus', 'metadataSource', 'metadataUpdatedAt'];
/**
 * A download request holds how the song is described, which people edit, and how far the download is, which only makes
 * sense as a whole. The description is merged field by field; the rest comes from the side that changed it.
 */
function mergeJobs(base, winner, other) {
  const described = mergeFields(...[base, winner, other].map(job => Object.fromEntries(JOB_DESCRIPTION.filter(key => key in job).map(key => [key, job[key]]))));
  const progress = job => ({ ...job, updatedAt: '', expectedFilename: '', ...Object.fromEntries(JOB_DESCRIPTION.map(key => [key, ''])) });
  const byTheMac = takenUp(other) && other.status !== base.status && notBegun(winner);
  const further = byTheMac || same(progress(winner), progress(base)) ? other : winner;
  const merged = { ...further, ...described, updatedAt: winner.updatedAt };
  for (const key of JOB_DESCRIPTION) if (!(key in described)) delete merged[key];
  if (merged.artist !== further.artist || merged.track !== further.track) merged.expectedFilename = canonicalAudioFilename(merged);
  return merged;
}
const MERGE_ENTRY = { songs: mergeFields, jobs: mergeJobs };

function mergeArray(name, remote, local, base = []) {
  const identity = entry => (isObject(entry) ? (LIST_IDENTITY[name] || anyIdentity)(entry) : null);
  const result = [...remote];
  const original = new Map(base.map(entry => [identity(entry), entry]).filter(([id]) => id));
  const positions = new Map();
  result.forEach((entry, index) => { const id = identity(entry); if (id && !positions.has(id)) positions.set(id, index); });
  for (const entry of local) {
    const id = identity(entry);
    if (!id) {
      if (!result.some(item => same(item, entry))) result.push(entry);
      continue;
    }
    const index = positions.has(id) ? positions.get(id) : -1;
    const before = original.get(id);
    if (index < 0) {
      if (!before || !same(before, entry)) { positions.set(id, result.length); result.push(entry); }
      continue;
    }
    const other = result[index];
    if (before && same(before, entry)) continue;
    if (before && same(before, other)) {
      result[index] = entry;
      continue;
    }
    const localTime = timestamp(entry);
    const remoteTime = timestamp(other);
    const localWins = localTime > remoteTime || (localTime === remoteTime && (deleted(entry) || !deleted(other)));
    const merge = before && MERGE_ENTRY[name];
    if (merge) result[index] = localWins ? merge(before, entry, other) : merge(before, other, entry);
    else if (name === 'jobs' && takenUp(entry) !== takenUp(other) && notBegun(takenUp(entry) ? other : entry)) result[index] = takenUp(entry) ? entry : other;
    else if (localWins) result[index] = entry;
  }
  // A local removal applies only to entries that have not changed remotely.
  const localIds = new Set(local.map(identity).filter(Boolean));
  return result.filter(entry => {
    const id = identity(entry);
    return !id || localIds.has(id) || !original.has(id) || !same(original.get(id), entry);
  });
}

const EVENT_TYPE = { start: 'playback-start', complete: 'playback-complete', 'dj-complete': 'dj-transition', 'early-skip': 'user-skip', 'late-skip': 'user-skip' };

/** Plays counted per day and song. Where both sides counted the same song on the same day, the plays only we have are added. */
function mergeSummaries(remote, local, base) {
  let merged = { ...remote };
  for (const [day, songs] of Object.entries(local)) {
    for (const [songKey, ours] of Object.entries(songs || {})) {
      const theirs = remote[day]?.[songKey], before = base[day]?.[songKey];
      if (same(ours, theirs) || (before && same(ours, before))) continue;
      if (!theirs || (before && same(theirs, before))) {
        merged[day] = { ...merged[day], [songKey]: ours };
        continue;
      }
      const counted = new Set([...(theirs.represented || []), ...(before?.represented || [])].map(item => item?.id));
      merged = compactEventsIntoSummaries(merged, (ours.represented || []).filter(item => item?.id && !counted.has(item.id))
        .map(({ kind, ...item }) => ({ ...item, songKey, eventType: item.eventType || EVENT_TYPE[kind] })));
    }
  }
  return merged;
}

/** The same entries and fields, in whatever order the merges left them. `madeFrom` is about the write, not the content. */
export function sameIndex(one, other) {
  const rows = ({ madeFrom: _, ...body }) => plain(Object.fromEntries(Object.entries(body).map(([key, value]) => [key, Array.isArray(value) ? value.map(plain).sort() : value])));
  return rows(one) === rows(other);
}

/** `base` is what `local` and `remote` were both made from: what is in it and missing on one side was taken out there. */
export function mergeDriveIndexes(remote = {}, local = {}, base = {}) {
  const merged = { ...remote, ...local };
  for (const key of new Set([...Object.keys(remote), ...Object.keys(local)])) {
    if (Array.isArray(remote[key]) && Array.isArray(local[key])) {
      merged[key] = mergeArray(key, remote[key], local[key], Array.isArray(base?.[key]) ? base[key] : []);
    }
  }
  if (isObject(remote.dailySummaries) && isObject(local.dailySummaries)) {
    merged.dailySummaries = mergeSummaries(remote.dailySummaries, local.dailySummaries, isObject(base?.dailySummaries) ? base.dailySummaries : {});
  }
  return merged;
}
