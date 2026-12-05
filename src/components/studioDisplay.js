import { GEMMA2_MODEL, LEGACY_RECS_V4_MODEL, RECS_V3_MODEL, RECS_V4_MODEL } from '../services/gemmaVectors.js';

export function getSoundMatchDisplay({ model, dimensions, vectorCount, readyCount }) {
  if (!vectorCount) {
    return {
      label: 'Sound match: Basic (metadata)',
      title: `Open taste profile. Uses ${dimensions}D vectors based on song metadata.`,
    };
  }

  let name = 'Audio';
  if (model === RECS_V4_MODEL || model === LEGACY_RECS_V4_MODEL) name = 'Fusion';
  else if (model === GEMMA2_MODEL) name = 'Gemma';
  else if (model === RECS_V3_MODEL) name = 'Classic audio';

  const count = vectorCount.toLocaleString();
  const coverage = readyCount >= vectorCount
    ? `${count} of ${readyCount.toLocaleString()} ready tracks`
    : `${count} tracks`;
  return {
    label: `Sound match: ${name} ${dimensions}D`,
    title: `Open taste profile. ${model || `${dimensions}D audio vectors`} · ${coverage} analysed.`,
  };
}

export function getSearchShortcutLabel(nav = typeof navigator !== 'undefined' ? navigator : null) {
  const platform = String(nav?.userAgentData?.platform || nav?.platform || nav?.userAgent || '');
  if (!platform) return '⌘K';
  return /mac|iphone|ipad|ipod/i.test(platform) ? '⌘K' : 'Ctrl+K';
}

export function getDriveChipLabel({ isSyncing, isAuthenticated, isDev, hasLocalData }) {
  if (isSyncing) return 'Syncing Drive';
  if (isAuthenticated) return 'Drive connected';
  if (isDev && hasLocalData) return 'Dev cache';
  return 'Drive disconnected';
}

export function getPrecisionTracklist(songs, getMatchPercent) {
  const rows = songs.slice(0, 4).map(song => {
    const bpm = Number(song.bpm);
    const match = getMatchPercent(song);
    return {
      song,
      bpm: Number.isFinite(bpm) && bpm > 0 ? Math.round(bpm) : null,
      match: Number.isFinite(match) ? match : null,
    };
  });
  return {
    rows,
    showBpm: rows.some(row => row.bpm !== null),
    showMatch: rows.some(row => row.match !== null),
  };
}
