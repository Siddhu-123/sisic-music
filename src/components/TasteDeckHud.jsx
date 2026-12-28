import { displayTrackTitle } from '../services/titleClean.js';
import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ArrowRight, Pause, Play, Search, MessageCircle } from 'lucide-react';
import { buildTasteDeck, songCosine } from '../services/tasteDeck.js';
import { computeTasteDeckAsync } from '../services/recsWorkerClient.js';
import { homeTaste, keepHomeTaste, readHomeTaste } from '../services/homeTaste.js';
import { selectUpcomingQueueItems } from '../services/libraryViewModel.js';
import { AsyncArtworkImage } from './AsyncArtworkImage.jsx';
import { useCoverColour } from '../hooks/useCoverColour.js';
import { calibrateMatchCosine } from '../services/matchCalibration.js';
import { getDriveChipLabel, getPrecisionTracklist, getSearchShortcutLabel } from './studioDisplay.js';
import { useSongMenu } from '../hooks/useSongMenu.js';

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

/** How close a song is to the nearest of the listener's tastes; someone who loves two styles has two. */
function calibratedMatchPct(song, tasteVectors, gemmaVectors, packRevision) {
  const row = gemmaVectors?.get?.(song?.songKey);
  const entry = packRevision && row?.packRevision !== packRevision ? undefined : row;
  const vec = entry?.vector || song?.vector;
  if (!vec) return null;
  const cosines = tasteVectors.map(target => songCosine(vec, target)).filter(cos => cos != null);
  return cosines.length ? calibrateMatchCosine(Math.max(...cosines), entry?.embeddingModel) : null;
}

function TrackList({ title, songs, getMatchPercent, onPlaySong, matchLabel }) {
  const { rows, showBpm, showMatch } = getPrecisionTracklist(songs, getMatchPercent);
  const songMenu = useSongMenu();
  return (
    <section className="track-list">
      <header>
        <h2>{title}</h2>
        {showBpm && <span>BPM</span>}
        {showMatch && <span>{matchLabel}</span>}
      </header>
      {rows.map(({ song, bpm, match }, index) => (
        <button key={`${song.songKey}-${index}`} type="button" className="track-row" {...songMenu.hold(song, () => onPlaySong?.(song, songs))} onClick={() => onPlaySong?.(song, songs)}>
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

const sameInputs = (a, b) => Boolean(a) && a.every((value, index) => Object.is(value, b[index]));

// The worker does it, one at a time and only for the newest inputs. Until it answers, Home shows the previous answer:
// from this visit, or the one kept on the device.
let turn = Promise.resolve();
function useTasteDeck(songs, playbackEvents, gemmaVectors, likedSongKeys) {
  const [answer, setAnswer] = useState(() => homeTaste.last);
  const kept = useMemo(() => (answer || !songs.length ? null : readHomeTaste(songs)), [answer, songs]);
  const shown = answer?.deck || kept;
  // The sound vectors load a moment after the songs; an answer without them would only flash past.
  const waitForSound = Boolean(shown?.usesAudio && !gemmaVectors?.size);
  useEffect(() => {
    const current = [songs, playbackEvents, gemmaVectors, likedSongKeys];
    if (!songs.length) homeTaste.last = null; // signed out: never show the last person's songs
    if (!songs.length || sameInputs(homeTaste.last?.inputs, current)) return undefined;
    let active = true;
    const timer = setTimeout(() => {
      turn = turn.then(() => (active ? computeTasteDeckAsync({ songs, playbackEvents, gemmaVectors, likedSongKeys }) : null)).then(deck => {
        if (!deck || !active) return;
        homeTaste.last = { inputs: current, deck };
        setAnswer(homeTaste.last);
        keepHomeTaste(deck);
      }).catch(error => console.warn('Your taste could not be worked out:', error));
    }, waitForSound ? 5000 : 0);
    return () => { active = false; clearTimeout(timer); };
  }, [songs, playbackEvents, gemmaVectors, likedSongKeys, waitForSound]);
  return (songs.length && shown) || EMPTY_DECK;
}

// It waits a few seconds after the last play is logged, so it never runs at the moment one song hands over to the next.
const SETTLE_MS = 4000;
const NO_EVENTS = [];
const EMPTY_DECK = buildTasteDeck({});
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
  const telemetry = useTasteDeck(songs, playbackEvents, gemmaVectors, likedSongKeys);
  const upNext = useMemo(() => selectUpcomingQueueItems({ queue, queueIndex, currentSong })
    .map(entry => entry.song)
    .filter(song => song && !song.isDeleted && !song.isDuplicate)
    .slice(0, 5), [queue, queueIndex, currentSong]);

  const getMatchPercent = song => (
    telemetry.hasSignal
      ? calibratedMatchPct(song, telemetry.tasteVectors, telemetry.usesAudio ? gemmaVectors : null, telemetry.packRevision)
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
              (telemetry !== EMPTY_DECK || !songs.length) && <p className="taste-card__empty">{hasSignal ? 'Play a few more songs to see your sides.' : 'Play or like a few songs and the sounds you return to show up here.'}</p>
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
