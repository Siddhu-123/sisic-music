// What Home shows about your taste: your sides, mixes and picks. Pure, so it can run in the recommendations worker.
import { buildContextualTasteProfile, rankContextualSongs } from './contextualRecommendationService.js';
import { outcomeWeight } from './behaviourLearning.js';
import { chooseGalaxySpace, labelClusters } from './galaxyService.js';
import { RECS_V4_MODEL } from './gemmaVectors.js';
import { EMBEDDING_DIMENSIONS } from './tasteEmbeddingService.js';
import { dot } from './tasteInterests.js';
import { getSongKey } from '../songIdentity.js';

const CLUSTER_PALETTE = ['var(--ink-1)', 'var(--ink-3)', 'var(--ink-2)', 'var(--ink-4)'];
const CHILL_ENERGY_THRESHOLD = 0.58; // 0..1 audio energy scale

export function songCosine(vecA, vecB) {
  if (!vecA || !vecB || vecA.length !== vecB.length) return null;
  return dot(vecA, vecB);
}

/**
 * Computes real chronological listening & energy trajectory points directly from
 * `playbackEvents` + song `energy` (returns null when there are fewer than 2 events).
 */
function buildRealTrajectory(playbackEvents = [], songByKey = new Map()) {
  const ordered = playbackEvents
    .filter(evt => evt && (evt.songKey || evt.track))
    .map(evt => ({
      ...evt,
      ts: Date.parse(evt.createdAt || evt.timestamp || '') || 0,
    }))
    .sort((a, b) => a.ts - b.ts);

  if (ordered.length < 2) return null;

  const bucketCount = Math.min(18, ordered.length);
  const bucketSize = ordered.length / bucketCount;
  const engagementPts = [];
  const energyPts = [];

  for (let b = 0; b < bucketCount; b++) {
    const start = Math.floor(b * bucketSize);
    const end = Math.max(start + 1, Math.floor((b + 1) * bucketSize));
    const slice = ordered.slice(start, end);
    let netOutcome = 0;
    let energySum = 0;
    let energyCount = 0;
    for (const evt of slice) {
      netOutcome += outcomeWeight(evt);
      const song = songByKey.get(evt.songKey);
      if (song && song.energy != null && song.energy !== '' && Number.isFinite(Number(song.energy))) {
        energySum += Number(song.energy);
        energyCount++;
      }
    }
    const meanOutcome = Math.max(-1, Math.min(1, netOutcome / slice.length));
    const engagementNorm = (meanOutcome + 1) * 0.5; // [0..1]

    const x = 6 + (b / Math.max(1, bucketCount - 1)) * 188;
    const yCyan = 46 - engagementNorm * 38;
    engagementPts.push(`${x.toFixed(1)},${yCyan.toFixed(1)}`);
    if (energyCount > 0) {
      const energyNorm = Math.max(0, Math.min(1, energySum / energyCount));
      const yAmber = 46 - energyNorm * 38;
      energyPts.push(`${x.toFixed(1)},${yAmber.toFixed(1)}`);
    }
  }

  return {
    cyan: engagementPts.join(' '),
    amber: energyPts.length >= 2 ? energyPts.join(' ') : null,
    sampleCount: ordered.length,
  };
}

export function buildTasteDeck({ songs = [], playbackEvents = [], gemmaVectors, likedSongKeys }) {
  const cleanSongs = [];
  const songByKey = new Map();
  const playableSongs = [];
  songs.forEach(song => {
    if (!song || song.isDuplicate || song.isDeleted) return;
    const key = song.songKey || getSongKey(song);
    if (key) {
      cleanSongs.push(song);
      songByKey.set(key, song);
      if (song.driveFileId) playableSongs.push(song);
    }
  });

  const localSpace = chooseGalaxySpace(cleanSongs, { gemmaVectors });
  const useAudioSpace = Boolean(
    localSpace.mode === 'audio'
    && localSpace.audio
    && (localSpace.audio.model !== RECS_V4_MODEL || localSpace.audio.packRevision),
  );
  const activeVectors = useAudioSpace && localSpace.audio.packRevision && gemmaVectors instanceof Map
    ? new Map([...gemmaVectors].filter(([, row]) => row.packRevision === localSpace.audio.packRevision))
    : (useAudioSpace ? gemmaVectors : null);

  const profile = buildContextualTasteProfile(cleanSongs, playbackEvents, {
    likedSongKeys,
    gemmaVectors: activeVectors,
    ...(useAudioSpace
      ? {
          targetSpace: 'learned-audio',
          targetModel: localSpace.audio.model,
          targetDimensions: localSpace.audio.dimensions,
        }
      : {
          targetSpace: 'metadata',
          targetDimensions: EMBEDDING_DIMENSIONS,
        }),
    maxInterests: 4,
  });

  const profileInterests = profile.interests || [];
  const songGroups = profileInterests.map(interest => (
    (interest.songKeys || [])
      .map(key => songByKey.get(key))
      .filter(Boolean)
  ));
  const labels = labelClusters(songGroups);
  const interests = profileInterests.map((interest, idx) => {
    const weight = interest?.weight != null && Number.isFinite(Number(interest.weight))
      ? Number(interest.weight)
      : null;
    return {
      id: `interest-${idx}`,
      label: labels[idx],
      pct: weight !== null ? Math.round(weight * 100) : null,
      size: interest.size || songGroups[idx].length,
      color: CLUSTER_PALETTE[idx % CLUSTER_PALETTE.length],
      weight: weight ?? 0,
      vector: interest.vector,
    };
  });

  const rankByVector = (candidates, targetVec, maxCount = 12) => {
    if (!targetVec || !activeVectors?.size) return [];
    return [...candidates]
      .map(song => {
        const vec = activeVectors.get(song.songKey)?.vector;
        return { song, sim: vec ? (songCosine(vec, targetVec) ?? -2) : -2 };
      })
      .filter(item => item.sim > -1.5)
      .sort((a, b) => b.sim - a.sim)
      .slice(0, maxCount)
      .map(item => item.song);
  };

  const focusMixes = [];
  interests.slice(0, 2).forEach((cluster, idx) => {
    const tracks = rankByVector(playableSongs, cluster.vector, 16);
    if (tracks.length >= 2) {
      focusMixes.push({
        id: `mix-cluster-${idx}`,
        title: cluster.label,
        note: idx === 0 ? 'What you play most' : 'Your other side',
        tracks,
      });
    }
  });

  // Mix 3: low-energy songs, if metadata has energy scores
  const chillTracks = [...playableSongs]
    .filter(s => s.energy != null && s.energy !== '' && Number.isFinite(Number(s.energy)) && Number(s.energy) <= CHILL_ENERGY_THRESHOLD)
    .sort((a, b) => Number(a.energy) - Number(b.energy))
    .slice(0, 16);
  if (chillTracks.length >= 2) {
    focusMixes.push({
      id: 'mix-chill',
      title: 'Late night',
      note: 'Your quietest songs',
      tracks: chillTracks,
    });
  }

  // Mix 4: never-played songs matching active interests
  const unexploredCandidates = playableSongs.filter(s => !(s.playCount > 0));
  const unexploredMix = rankContextualSongs(unexploredCandidates, {
    profile,
    likedSongKeys,
    gemmaVectors: activeVectors,
    limit: 16,
  });
  if (unexploredMix.length >= 2) {
    focusMixes.push({
      id: 'mix-unexplored',
      title: 'Never played',
      note: 'In your library, still waiting',
      tracks: unexploredMix,
    });
  }

  const focusRanked = playableSongs.length
    ? rankContextualSongs(playableSongs, {
        profile,
        likedSongKeys,
        gemmaVectors: activeVectors,
        limit: 5,
      })
    : [];

  return {
    interests,
    usesAudio: useAudioSpace,
    packRevision: (useAudioSpace && localSpace.audio.packRevision) || null,
    hasSignal: profile.hasSignal,
    tasteVectors: [...interests.map(interest => interest.vector), profile.vector].filter(Boolean),
    focusMixes: focusMixes.slice(0, 4),
    focusRanked,
    trajectory: buildRealTrajectory(playbackEvents, songByKey),
  };
}
