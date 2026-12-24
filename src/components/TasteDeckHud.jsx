import { displayTrackTitle } from '../services/titleClean.js';
import { createResultCache } from '../services/exploreCache.js';
import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ArrowRight, Pause, Play, Search, MessageCircle } from 'lucide-react';
import { buildContextualTasteProfile, rankContextualSongs } from '../services/contextualRecommendationService.js';
import { outcomeWeight } from '../services/behaviourLearning.js';
import { chooseGalaxySpace, labelClusters } from '../services/galaxyService.js';
import { RECS_V4_MODEL } from '../services/gemmaVectors.js';
import { EMBEDDING_DIMENSIONS } from '../services/tasteEmbeddingService.js';
import { selectUpcomingQueueItems } from '../services/libraryViewModel.js';
import { dot } from '../services/tasteInterests.js';
import { getSongKey } from '../songIdentity.js';
import { AsyncArtworkImage } from './AsyncArtworkImage.jsx';
import { useCoverColour } from '../hooks/useCoverColour.js';
import { calibrateMatchCosine } from '../services/matchCalibration.js';
import { getDriveChipLabel, getPrecisionTracklist, getSearchShortcutLabel } from './studioDisplay.js';

const CLUSTER_PALETTE = ['var(--ink-1)', 'var(--ink-3)', 'var(--ink-2)', 'var(--ink-4)'];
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
  readyCount = null,
  searchQuery = '',
  placeholder = 'Search',
  onSearchChange,
  onSearchSubmit,
  onOpenStorage,
  onReconnect,
  onAsk,
}) {
  const inputRef = useRef(null);
  const compactSearch = useSyncExternalStore(subscribeToCompactSearch, getCompactSearch, () => false);
  const shortcutLabel = useMemo(() => getSearchShortcutLabel(), []);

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

  const driveLabel = getDriveChipLabel({ isSyncing, isAuthenticated, isDev: import.meta.env.DEV, hasLocalData });
  const songCount = Number.isFinite(readyCount) ? `${readyCount.toLocaleString()} ${readyCount === 1 ? 'song' : 'songs'}` : '';
  const tone = isSyncing ? 'busy' : isAuthenticated ? 'ok' : 'off';

  return (
    <header className="topbar" aria-label="Library search and status">
      <form className="topbar__search" onSubmit={event => { event.preventDefault(); onSearchSubmit?.(searchQuery); }}>
        <Search size={18} aria-hidden="true" />
        <input
          ref={inputRef}
          type="search"
          placeholder={placeholder}
          value={searchQuery}
          onChange={event => onSearchChange?.(event.target.value)}
          aria-label="Search your library"
          autoComplete="off"
        />
        {!compactSearch && !searchQuery && <kbd>{shortcutLabel}</kbd>}
      </form>
      {onAsk && <button type="button" className="topbar__ask" onClick={onAsk} title="Ask for music"><MessageCircle size={20} /><span>Ask</span></button>}
      <button
        type="button"
        className={`drive-status drive-status--${tone}`}
        onClick={isAuthenticated ? onOpenStorage : onReconnect}
        aria-label={isAuthenticated ? `${driveLabel}, ${songCount}. Open storage` : `${driveLabel}. Reconnect Google Drive`}
        title={isAuthenticated ? 'Open storage' : 'Reconnect Google Drive'}
      >
        <i aria-hidden="true" />
        <span>{driveLabel}</span>
        {songCount && <small>{songCount}</small>}
      </button>
    </header>
  );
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

/** How close a song is to the nearest of the listener's tastes; someone who loves two styles has two. */
function calibratedMatchPct(song, tasteVectors, gemmaVectors) {
  const entry = gemmaVectors?.get?.(song?.songKey);
  const vec = entry?.vector || song?.vector;
  if (!vec) return null;
  const cosines = tasteVectors.map(target => songCosine(vec, target)).filter(cos => cos != null);
  return cosines.length ? calibrateMatchCosine(Math.max(...cosines), entry?.embeddingModel) : null;
}

function TrackList({ title, songs, getMatchPercent, onPlaySong, matchLabel }) {
  const { rows, showBpm, showMatch } = getPrecisionTracklist(songs, getMatchPercent);
  return (
    <section className="track-list">
      <header>
        <h2>{title}</h2>
        {showBpm && <span>BPM</span>}
        {showMatch && <span>{matchLabel}</span>}
      </header>
      {rows.map(({ song, bpm, match }, index) => (
        <button key={`${song.songKey}-${index}`} type="button" className="track-row" onClick={() => onPlaySong?.(song, songs)}>
          <span className="track-row__art">
            <AsyncArtworkImage song={song} size={96} alt="" />
            <Play size={16} fill="currentColor" aria-hidden="true" />
          </span>
          <span className="track-row__name" title={`${displayTrackTitle(song.track)}, ${song.artist}`}>
            <strong>{displayTrackTitle(song.track)}</strong>
            <small>{song.artist}</small>
          </span>
          {showBpm && <span className="track-row__num">{bpm ?? ''}</span>}
          {showMatch && <span className="track-row__num">{match !== null ? `${match}%` : ''}</span>}
        </button>
      ))}
    </section>
  );
}

function SpotlightCard({ song, label, isPlaying, onPlay, onOpen }) {
  const colour = useCoverColour(song);
  const title = displayTrackTitle(song.track);
  return (
    <section className="spotlight" style={{ background: colour }} aria-label={label}>
      <button type="button" className="spotlight__art" onClick={onOpen || onPlay} aria-label={onOpen ? `Open player for ${title}` : `Play ${title}`}>
        <AsyncArtworkImage song={song} size={440} priority alt="" />
      </button>
      <div className="spotlight__copy">
        <p>{label}</p>
        <h1 title={title}>{title}</h1>
        <span>{song.artist}</span>
        <button type="button" className="spotlight__play" onClick={onPlay}>
          {isPlaying ? <Pause size={18} fill="currentColor" /> : <Play size={18} fill="currentColor" />}
          {isPlaying ? 'Pause' : 'Play'}
        </button>
      </div>
    </section>
  );
}

const tasteTelemetryCache = createResultCache(4);

// Reading a long history takes about a second. It waits a few seconds after the last play is logged,
// so it never runs at the moment one song hands over to the next.
const SETTLE_MS = 4000;
const NO_EVENTS = [];
function useSettledEvents(events) {
  const [settled, setSettled] = useState(events);
  const isFirst = !settled?.length;
  useEffect(() => {
    const timer = setTimeout(() => setSettled(events), isFirst ? 0 : SETTLE_MS);
    return () => clearTimeout(timer);
  }, [events, isFirst]);
  return settled;
}

export function TasteDeckHud({
  songs = [],
  playbackEvents: latestEvents = NO_EVENTS,
  gemmaVectors,
  likedSongKeys,
  queue = [],
  queueIndex = 0,
  currentSong,
  isPlaying = false,
  resumeSong,
  onTogglePlay,
  onOpenPlayer,
  onPlaySong,
  onOpenTasteProfile,
}) {
  const playbackEvents = useSettledEvents(latestEvents);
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

    return tasteTelemetryCache.set(key, {
      interests,
      activeVectors,
      hasSignal: profile.hasSignal,
      tasteVectors: [...interests.map(interest => interest.vector), profile.vector].filter(Boolean),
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
      ? calibratedMatchPct(song, telemetry.tasteVectors, telemetry.activeVectors)
      : null
  );

  const { interests, trajectory, focusMixes, focusRanked, hasSignal } = telemetry;
  const spotlight = currentSong || resumeSong || focusRanked[0];
  const shareTotal = interests.reduce((sum, interest) => sum + (interest.pct || 0), 0);

  return (
    <>
      {spotlight && (
        <div className="home-top">
          <SpotlightCard
            song={spotlight}
            label={currentSong ? (isPlaying ? 'Playing now' : 'Paused') : resumeSong ? 'Pick up where you left off' : 'Start with this'}
            isPlaying={Boolean(currentSong && isPlaying)}
            onPlay={() => (currentSong ? onTogglePlay?.() : onPlaySong?.(spotlight, [spotlight]))}
            onOpen={currentSong ? onOpenPlayer : undefined}
          />
          <section className="taste-card" aria-label="What you listen to">
            <header>
              <h2>What you listen to</h2>
              <button type="button" className="text-btn" onClick={onOpenTasteProfile}>Your taste <ArrowRight size={15} /></button>
            </header>
            {interests.length > 0 ? (
              <>
                {shareTotal > 0 && (
                  <div className="share-bar" aria-hidden="true">
                    {interests.map(interest => <span key={interest.id} style={{ flexGrow: interest.pct || 1, background: interest.color }} />)}
                  </div>
                )}
                <ul className="share-list">
                  {interests.map(interest => (
                    <li key={interest.id}>
                      <i style={{ background: interest.color }} aria-hidden="true" />
                      <span title={interest.label}>{interest.label}</span>
                      <strong>{interest.pct !== null ? `${interest.pct}%` : '–'}</strong>
                    </li>
                  ))}
                </ul>
              </>
            ) : (
              <p className="taste-card__empty">{hasSignal ? 'Play a few more songs to see your sides.' : 'Play or like a few songs and the sounds you return to show up here.'}</p>
            )}
            {trajectory && (
              <figure className="taste-card__trend">
                <svg viewBox="0 0 200 52" preserveAspectRatio="none" aria-hidden="true">
                  {trajectory.amber && <polyline points={trajectory.amber} className="is-energy" />}
                  <polyline points={trajectory.cyan} className="is-enjoyed" />
                </svg>
                <figcaption>
                  <span className="is-enjoyed">How much you stayed with songs</span>
                  {trajectory.amber && <span className="is-energy">Their energy</span>}
                </figcaption>
              </figure>
            )}
          </section>
        </div>
      )}

      {focusMixes.length > 0 && (
        <section className="shelf" aria-label="Mixes for you">
          <header className="shelf__head"><div><h2>Mixes for you</h2></div></header>
          <div className="mix-row">
            {focusMixes.map((mix, index) => (
              <button key={mix.id} type="button" className="mix-card" style={{ '--ink': `var(--ink-${[1, 3, 4, 2][index]})` }} onClick={() => onPlaySong?.(mix.tracks[0], mix.tracks)} aria-label={`Play ${mix.title}, ${mix.tracks.length} songs`}>
                <span className="mix-card__copy">
                  <strong title={mix.title}>{mix.title}</strong>
                  <small>{mix.note}</small>
                </span>
                <span className="mix-card__covers" aria-hidden="true">
                  {mix.tracks.slice(0, 3).map(song => <AsyncArtworkImage key={song.songKey} song={song} size={200} alt="" />)}
                </span>
                <Play size={18} fill="currentColor" className="mix-card__play" aria-hidden="true" />
              </button>
            ))}
          </div>
        </section>
      )}

      {(focusRanked.length > 0 || upNext.length > 0) && (
        <div className="track-lists">
          {focusRanked.length > 0 && <TrackList title="Picked for you" songs={focusRanked} getMatchPercent={getMatchPercent} onPlaySong={onPlaySong} matchLabel="Match" />}
          {upNext.length > 0 && <TrackList title="Up next" songs={upNext} getMatchPercent={getMatchPercent} onPlaySong={onPlaySong} matchLabel="Fit" />}
        </div>
      )}
    </>
  );
}
