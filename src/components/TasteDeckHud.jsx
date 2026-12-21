import { cleanTrackTitle } from '../services/titleClean.js';
import { createResultCache } from '../services/exploreCache.js';
import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Activity, Cpu, Database, Play, Search, Sparkles } from 'lucide-react';
import { buildContextualTasteProfile, rankContextualSongs } from '../services/contextualRecommendationService.js';
import { outcomeWeight } from '../services/behaviourLearning.js';
import { appendClusterDetail, chooseGalaxySpace, labelClusters } from '../services/galaxyService.js';
import { RECS_V4_MODEL } from '../services/gemmaVectors.js';
import { EMBEDDING_DIMENSIONS } from '../services/tasteEmbeddingService.js';
import { selectUpcomingQueueItems } from '../services/libraryViewModel.js';
import { dot } from '../services/tasteInterests.js';
import { getSongKey } from '../songIdentity.js';
import { PhoneSheet } from './PhoneLayout.jsx';
import { useCompactLayout } from '../hooks/useCompactLayout.js';
import { calibrateMatchCosine } from '../services/matchCalibration.js';
import { getDriveChipLabel, getPrecisionTracklist, getSearchShortcutLabel, getSoundMatchDisplay } from './studioDisplay.js';

const CLUSTER_PALETTE = [
  'var(--obsidian-cyan)',
  'var(--obsidian-amber)',
  'var(--accent-purple)',
  'var(--accent-emerald)',
];
const CHILL_ENERGY_THRESHOLD = 0.58; // 0..1 audio energy scale
const COMPACT_SEARCH_QUERY = '(max-width: 768px), (pointer: coarse), (hover: none)';

function subscribeToCompactSearch(callback) {
  const query = window.matchMedia(COMPACT_SEARCH_QUERY);
  query.addEventListener('change', callback);
  return () => query.removeEventListener('change', callback);
}

function getCompactSearch() {
  return window.matchMedia(COMPACT_SEARCH_QUERY).matches;
}

export function StudioTopBar({
  isAuthenticated,
  isSyncing,
  hasLocalData = false,
  libraryStats = null,
  vectorCount = 0,
  vectorDimensions = 64,
  vectorModel = '',
  readyCount = null,
  searchQuery = '',
  onSearchChange,
  onSearchSubmit,
  onOpenTasteProfile,
  onOpenStorage,
  onReconnect,
}) {
  const inputRef = useRef(null);
  const isPhone = useCompactLayout();
  const [statusOpen, setStatusOpen] = useState(false);
  const compactSearch = useSyncExternalStore(subscribeToCompactSearch, getCompactSearch, () => false);
  const shortcutLabel = useMemo(() => getSearchShortcutLabel(), []);
  const effectiveReadyCount = libraryStats?.ready ?? readyCount;
  const effectiveAnalysedCount = libraryStats?.analysed ?? vectorCount;

  useEffect(() => {
    const handleKeyDown = event => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        inputRef.current?.focus();
        inputRef.current?.select();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  const soundMatch = getSoundMatchDisplay({
    model: vectorModel,
    dimensions: vectorDimensions,
    vectorCount: effectiveAnalysedCount,
    readyCount: effectiveReadyCount,
  });
  const driveLabel = getDriveChipLabel({ isSyncing, isAuthenticated, isDev: import.meta.env.DEV, hasLocalData });

  const telemetryPills = (
      <div className="studio-telemetry-pills">
        <button
          type="button"
          className={`studio-pill ${isAuthenticated ? 'studio-pill--ok' : 'studio-pill--warn'}`}
          onClick={isAuthenticated ? onOpenStorage : onReconnect}
          title={isAuthenticated ? 'Google Drive connected' : 'Reconnect Google Drive'}
        >
          <span className="studio-pill__dot" aria-hidden="true" />
          {driveLabel}
        </button>
        <button
          type="button"
          className="studio-pill studio-pill--amber"
          onClick={onOpenTasteProfile}
          title={soundMatch.title}
        >
          <Cpu size={12} aria-hidden="true" />
          {soundMatch.label}
        </button>
        <button
          type="button"
          className="studio-pill studio-pill--cyan"
          onClick={onOpenStorage}
          title="Open Drive storage & sync dashboard"
        >
          <Database size={12} aria-hidden="true" />
          {Number.isFinite(effectiveReadyCount)
            ? `${effectiveReadyCount.toLocaleString()} ${effectiveReadyCount === 1 ? 'ready track' : 'ready tracks'}`
            : '— ready tracks'}
        </button>
      </div>
  );

  return (
    <header className="studio-topbar" aria-label="Library search and status">
      <form
        className="studio-command-search"
        onSubmit={event => {
          event.preventDefault();
          onSearchSubmit?.(searchQuery);
        }}
      >
        <Search size={15} className="studio-command-search__icon" aria-hidden="true" />
        <input
          ref={inputRef}
          type="search"
          className="studio-command-search__input"
          placeholder={compactSearch ? 'Search tracks or moods…' : 'Search tracks, moods, or similar sounds…'}
          value={searchQuery}
          onChange={event => onSearchChange?.(event.target.value)}
          aria-label="Universal library search"
          autoComplete="off"
        />
        {!compactSearch && <kbd className="studio-command-search__kbd">{shortcutLabel}</kbd>}
      </form>

      {isPhone ? (
        <>
          <button
            type="button"
            className={`studio-pill studio-status-trigger ${isAuthenticated ? 'studio-pill--ok' : 'studio-pill--warn'}`}
            aria-haspopup="dialog"
            aria-label="Library and Drive status"
            onClick={() => setStatusOpen(true)}
          >
            <span className="studio-pill__dot" aria-hidden="true" />
            {Number.isFinite(effectiveReadyCount) ? formatCompactCount(effectiveReadyCount) : '—'}
          </button>
          <PhoneSheet open={statusOpen} title="Library status" onClose={() => setStatusOpen(false)}>
            <div onClick={event => { if (event.target.closest('button')) setStatusOpen(false); }}>{telemetryPills}</div>
          </PhoneSheet>
        </>
      ) : telemetryPills}
    </header>
  );
}

function formatCompactCount(count) {
  return count >= 1000 ? `${(count / 1000).toFixed(1).replace(/\.0$/, '')}k` : count.toLocaleString();
}

function songCosine(vecA, vecB) {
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

/**
 * Computes mean consecutive seam cosine across tracks (`endVector -> startVector`,
 * falling back to full `vector` cosine) so card seam badges reflect real acoustic glue.
 */
function computeMixSeam(tracks = [], gemmaVectors) {
  if (!gemmaVectors || tracks.length < 2) return null;
  let sum = 0;
  let count = 0;
  for (let i = 0; i < Math.min(tracks.length - 1, 12); i++) {
    const cur = gemmaVectors.get(tracks[i].songKey);
    const nxt = gemmaVectors.get(tracks[i + 1].songKey);
    const cos = (cur?.endVector && nxt?.startVector)
      ? songCosine(cur.endVector, nxt.startVector)
      : (cur?.vector && nxt?.vector ? songCosine(cur.vector, nxt.vector) : null);
    if (cos != null) {
      sum += cos;
      count++;
    }
  }
  return count > 0 ? Math.max(0, Math.min(1, sum / count)) : null;
}

/**
 * Derives 26 bar heights [0.18..1.0] from actual track energies & vector norms in a focus mix.
 */
function buildCardWaveformBars(tracks = [], gemmaVectors) {
  const count = 26;
  return Array.from({ length: count }, (_, idx) => {
    if (!tracks.length) return 0.25;
    const song = tracks[idx % tracks.length];
    const energy = Number(song?.energy);
    const vec = gemmaVectors?.get?.(song?.songKey)?.vector;
    const vecVal = vec ? Math.abs(vec[idx % vec.length]) * 2.8 : 0.45;
    const raw = Number.isFinite(energy) ? energy * 0.72 + vecVal * 0.28 : 0.35 + vecVal * 0.55;
    return Math.max(0.16, Math.min(1, raw));
  });
}

function calibratedMatchPct(song, profileVector, clusterVector, gemmaVectors) {
  const entry = gemmaVectors?.get?.(song?.songKey);
  const vec = entry?.vector || song?.vector;
  if (!vec) return null;
  const target = clusterVector || profileVector;
  const cos = target ? songCosine(vec, target) : null;
  if (cos == null) return null;
  return calibrateMatchCosine(cos, entry?.embeddingModel);
}

function PrecisionTracklist({ title, songs, getMatchPercent, onPlaySong, isQueue = false, noTasteData = false }) {
  const { rows, showBpm, showMatch } = getPrecisionTracklist(songs, getMatchPercent);

  return (
    <div className="precision-table">
      <div className="precision-table__head">
        <span>{title}</span>
        {(showBpm || showMatch || (!isQueue && noTasteData)) && (
          <span className={`precision-row__metrics${isQueue ? '' : ' precision-row__metrics--with-play'}`}>
            {showBpm && <span>BPM</span>}
            {showMatch ? <span>{isQueue ? 'Fit' : 'Match'}</span> : (!isQueue && noTasteData && <span>No taste data yet</span>)}
          </span>
        )}
      </div>
      {rows.map(({ song, bpm, match }, index) => (
        <button
          key={`${song.songKey}-${index}`}
          type="button"
          className="precision-row"
          onClick={() => onPlaySong?.(song, songs)}
        >
          <span className="precision-row__idx">{index + 1}</span>
          <span className="precision-row__name" title={`${cleanTrackTitle(song.track)} — ${song.artist}`}>
            <strong>{cleanTrackTitle(song.track)}</strong>
            <small>{song.artist}</small>
          </span>
          <span className="precision-row__metrics">
            {showBpm && <span className="precision-bpm">{bpm ?? '—'}</span>}
            {showMatch && (
              <span className={`precision-match${isQueue ? ' precision-match--amber' : ''}`}>
                {match !== null ? `${match}%` : '—'}
              </span>
            )}
            {!isQueue && <Play size={12} className="precision-row__play" aria-hidden="true" />}
          </span>
        </button>
      ))}
    </div>
  );
}

const tasteTelemetryCache = createResultCache(4);

export function TasteDeckHud({
  songs = [],
  playbackEvents = [],
  gemmaVectors,
  likedSongKeys,
  queue = [],
  queueIndex = 0,
  currentSong,
  onPlaySong,
  onOpenTasteProfile,
}) {
  const telemetry = useMemo(() => {
    const key = [songs, playbackEvents, gemmaVectors, likedSongKeys];
    const cached = tasteTelemetryCache.get(key);
    if (cached) return cached;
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
          title: appendClusterDetail(cluster.label, idx === 0 ? 'Focus' : 'Peak'),
          tracks,
          seam: computeMixSeam(tracks, activeVectors),
          tone: idx === 0 ? 'cyan' : 'amber',
          bars: buildCardWaveformBars(tracks, activeVectors),
        });
      }
    });

    // Mix 3: Low-energy / late-night acoustic seams if metadata has energy scores
    const chillTracks = [...playableSongs]
      .filter(s => s.energy != null && s.energy !== '' && Number.isFinite(Number(s.energy)) && Number(s.energy) <= CHILL_ENERGY_THRESHOLD)
      .sort((a, b) => Number(a.energy) - Number(b.energy))
      .slice(0, 16);
    if (chillTracks.length >= 2) {
      focusMixes.push({
        id: 'mix-chill',
        title: 'Late Night Acoustic Seams',
        tracks: chillTracks,
        seam: computeMixSeam(chillTracks, activeVectors),
        tone: 'cyan',
        bars: buildCardWaveformBars(chillTracks, activeVectors),
      });
    }

    // Mix 4: Unexplored vault picks matching active interests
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
        title: 'Unexplored Vault Picks',
        tracks: unexploredMix,
        seam: computeMixSeam(unexploredMix, activeVectors),
        tone: 'cyan',
        bars: buildCardWaveformBars(unexploredMix, activeVectors),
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

    const activeDims = useAudioSpace
      ? localSpace.audio.dimensions
      : EMBEDDING_DIMENSIONS;

    return tasteTelemetryCache.set(key, {
      interests,
      activeDims,
      activeVectors,
      hasSignal: profile.hasSignal,
      sessionCount: profile.sessionCount || 0,
      profileVector: profile.vector || interests[0]?.vector || null,
      primaryClusterVec: interests[0]?.vector || profile.vector || null,
      focusMixes: focusMixes.slice(0, 4),
      focusRanked,
      trajectory: buildRealTrajectory(playbackEvents, songByKey),
    });
  }, [songs, playbackEvents, gemmaVectors, likedSongKeys]);
  const upNext = useMemo(() => selectUpcomingQueueItems({ queue, queueIndex, currentSong })
    .map(entry => entry.song)
    .filter(song => song && !song.isDeleted && !song.isDuplicate)
    .slice(0, 5), [queue, queueIndex, currentSong]);

  const getMatchPercent = song => (
    telemetry.hasSignal
      ? calibratedMatchPct(song, telemetry.profileVector, telemetry.primaryClusterVec, telemetry.activeVectors)
      : null
  );

  return (
    <div className="taste-deck-wrapper">
      <section className="taste-deck-hud" aria-label="Live taste model telemetry">
        <div className="taste-deck-hud__main">
          <div className="taste-deck-hud__header">
            <div className="taste-deck-hud__eyebrow">
              <span><Activity size={13} aria-hidden="true" /> Live taste model</span>
              <span>
                {telemetry.interests.length > 0
                  ? `${telemetry.interests.length} active cluster${telemetry.interests.length === 1 ? '' : 's'}`
                  : telemetry.hasSignal
                    ? `${telemetry.sessionCount} session${telemetry.sessionCount === 1 ? '' : 's'}`
                    : 'Baseline signal'}
              </span>
            </div>
            <button type="button" className="taste-deck-hud__action" onClick={onOpenTasteProfile}>
              <Sparkles size={12} aria-hidden="true" /> Inspect profile
            </button>
          </div>

          {telemetry.interests.length > 0 ? (
            <div className="taste-deck-hud__bars">
              {telemetry.interests.map(cluster => (
                <div key={cluster.id} className="taste-deck-bar">
                  <div className="taste-deck-bar__track">
                    {cluster.pct !== null && (
                      <span
                        className="taste-deck-bar__fill"
                        style={{
                          width: `${Math.max(12, Math.min(100, cluster.pct))}%`,
                          background: cluster.color,
                          boxShadow: `0 0 14px color-mix(in srgb, ${cluster.color} 40%, transparent)`,
                        }}
                      />
                    )}
                  </div>
                  <div className="taste-deck-bar__meta">
                    <span className="taste-deck-bar__label" style={{ color: cluster.color }} title={cluster.label}>
                      {cluster.label}
                    </span>
                    <strong
                      className="taste-deck-bar__pct"
                      title={cluster.pct !== null ? `${cluster.pct}% of your listening taste` : 'Share of listening unavailable'}
                    >
                      {cluster.pct !== null ? `${cluster.pct}%` : '—'}
                    </strong>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <p className="taste-deck-hud__empty">
              Play or like tracks to separate your listening modes into live {telemetry.activeDims}D clusters.
            </p>
          )}
        </div>

        <div
          className="taste-deck-sparkline"
          title={
            telemetry.trajectory
              ? (telemetry.trajectory.amber
                ? `Real session engagement (cyan) & energy (amber) across ${telemetry.trajectory.sampleCount} logged events`
                : `Real session engagement (cyan) across ${telemetry.trajectory.sampleCount} logged events (energy n/a)`)
              : undefined
          }
        >
          {telemetry.trajectory ? (
            <svg viewBox="0 0 200 52" preserveAspectRatio="none" aria-hidden="true">
              {telemetry.trajectory.amber && (
                <polyline fill="none" stroke="var(--obsidian-amber)" strokeOpacity="0.72" strokeWidth="1.6" points={telemetry.trajectory.amber} />
              )}
              <polyline fill="none" stroke="var(--obsidian-cyan)" strokeOpacity="0.92" strokeWidth="2" points={telemetry.trajectory.cyan} />
            </svg>
          ) : (
            <div className="taste-deck-sparkline__idle">Play a few songs to see this session’s mood</div>
          )}
        </div>
      </section>

      {telemetry.focusMixes.length > 0 && (
        <section className="focus-mix-deck" aria-label="For your current focus">
          <div className="focus-mix-deck__head">
            <span className="focus-mix-deck__eyebrow">For your current focus</span>
            <span className="focus-mix-deck__sub">Acoustic cluster &amp; seam continuity mixes</span>
          </div>
          <div className="focus-mix-deck__grid">
            {telemetry.focusMixes.map(mix => (
              <button
                key={mix.id}
                type="button"
                className="focus-mix-card"
                onClick={() => onPlaySong?.(mix.tracks[0], mix.tracks)}
              >
                <div className="focus-mix-card__title" title={mix.title}>{mix.title}</div>
                <div className="focus-mix-card__wave" aria-hidden="true">
                  {mix.bars.map((amp, idx) => (
                    <span
                      key={idx}
                      style={{ height: `${Math.round(amp * 100)}%` }}
                    />
                  ))}
                </div>
                <div className="focus-mix-card__badges">
                  <span className={`focus-mix-badge focus-mix-badge--${mix.tone}`}>
                    {mix.seam != null ? `SEAM ${mix.seam.toFixed(2)}` : `${mix.tracks.length} TRACKS`}
                  </span>
                  <span className="focus-mix-badge focus-mix-badge--muted">
                    {telemetry.activeVectors?.size ? `${telemetry.activeDims}D` : 'META'}
                  </span>
                </div>
              </button>
            ))}
          </div>
        </section>
      )}

      {(telemetry.focusRanked.length > 0 || upNext.length > 0) && (
        <section className="home-precision-split" aria-label="Precision recommendations and queue path">
          {telemetry.focusRanked.length > 0 && (
            <PrecisionTracklist
              title="Precision Tracklist · Focus Fit"
              songs={telemetry.focusRanked}
              getMatchPercent={getMatchPercent}
              onPlaySong={onPlaySong}
              noTasteData={!telemetry.hasSignal}
            />
          )}

          {upNext.length > 0 && (
            <PrecisionTracklist
              title="Active Queue Continuum"
              songs={upNext}
              getMatchPercent={getMatchPercent}
              onPlaySong={onPlaySong}
              isQueue
            />
          )}
        </section>
      )}
    </div>
  );
}
