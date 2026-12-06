const identity = entry => entry && typeof entry === 'object'
  ? entry.id || entry.eventId || entry.jobId || entry.playlistId || entry.songKey
  : null;

const timestamp = entry => Date.parse(entry?.updatedAt || entry?.deletedAt || '') || 0;
const deleted = entry => Boolean(entry?.deleted || entry?.tombstone || entry?.deletedAt);

function mergeArray(remote, local, base = []) {
  const result = [...remote];
  const original = new Map(base.map(entry => [identity(entry), entry]).filter(([id]) => id));
  const positions = new Map();
  result.forEach((entry, index) => { const id = identity(entry); if (id && !positions.has(id)) positions.set(id, index); });
  for (const entry of local) {
    const id = identity(entry);
    if (!id) {
      if (!result.some(item => JSON.stringify(item) === JSON.stringify(entry))) result.push(entry);
      continue;
    }
    const index = positions.has(id) ? positions.get(id) : -1;
    if (index < 0) {
      if (!original.has(id) || JSON.stringify(original.get(id)) !== JSON.stringify(entry)) { positions.set(id, result.length); result.push(entry); }
      continue;
    }
    const other = result[index];
    const unchanged = original.has(id) && JSON.stringify(original.get(id)) === JSON.stringify(entry);
    if (unchanged) continue;
    if (original.has(id) && JSON.stringify(original.get(id)) === JSON.stringify(other)) {
      result[index] = entry;
      continue;
    }
    const localTime = timestamp(entry);
    const remoteTime = timestamp(other);
    if (localTime > remoteTime || (localTime === remoteTime && (deleted(entry) || !deleted(other)))) {
      result[index] = entry;
    }
  }
  // A local removal applies only to entries that have not changed remotely.
  const localIds = new Set(local.map(identity).filter(Boolean));
  return result.filter(entry => {
    const id = identity(entry);
    return !id || localIds.has(id) || !original.has(id) ||
      JSON.stringify(original.get(id)) !== JSON.stringify(entry);
  });
}

export function mergeDriveIndexes(remote = {}, local = {}, base = {}) {
  const merged = { ...remote, ...local };
  for (const key of new Set([...Object.keys(remote), ...Object.keys(local)])) {
    if (Array.isArray(remote[key]) && Array.isArray(local[key])) {
      merged[key] = mergeArray(remote[key], local[key], Array.isArray(base[key]) ? base[key] : []);
    }
  }
  return merged;
}
