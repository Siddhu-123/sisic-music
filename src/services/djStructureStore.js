// In-memory store of djStructure records (schema v1), loaded once from the one-file index
// `sisic-dj-structure.json` ({ schemaVersion: 1, songs: { <songKey or driveFileId>: record } }).
const records = new Map();

export function loadDjStructures(index) {
  if (index?.schemaVersion !== 1 || !index.songs) return 0;
  for (const [key, record] of Object.entries(index.songs)) {
    if (record?.structureVersion === 1) records.set(key, record);
  }
  return records.size;
}

export function getDjStructure(song) {
  if (!song) return null;
  return song.djStructure || records.get(song.songKey) || records.get(song.driveFileId) || null;
}

export function clearDjStructures() {
  records.clear();
}
