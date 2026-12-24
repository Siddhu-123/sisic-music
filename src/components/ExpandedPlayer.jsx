import { displayTrackTitle } from '../services/titleClean.js';
import { usePlaybackProgress } from '../hooks/usePlaybackProgress.js';
import { songLinkProps } from './songActions.js';
import { ProgressSlider } from './ProgressSlider.jsx';
import { LyricsPanel } from './LyricsPanel.jsx';
import { useSongLyrics } from '../services/syncedLyrics.js';
import { useBestPartStart } from '../services/bestPart.js';
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ChevronDown, Flame, Heart, Info, ListEnd, ListMusic, ListPlus, LoaderCircle, Pause, Play, RefreshCw,
  Repeat, Repeat1, Search, Shuffle, SkipBack, SkipForward, Sliders, Sparkles, Trash2, Download, ListStart,
} from 'lucide-react';
import { Turntable } from './Turntable.jsx';
import { formatTime } from './componentUtils.jsx';
import { AsyncArtworkImage } from './AsyncArtworkImage.jsx';
import { useDialogFocus } from '../hooks/useDialogFocus.js';
import { useSwipeDown } from '../hooks/useSwipeDown.js';
import { useCoverColour } from '../hooks/useCoverColour.js';
import { SongDetails } from './SongDetails.jsx';
import { PlaybackSettings } from './PlaybackSettings.jsx';
import { selectUpcomingQueueItems } from '../services/libraryViewModel.js';

// Bare background only. The gaps between the transport buttons are left out: a near miss must not close the page.
const EMPTY = '.expanded-player, .expanded-player__header, .expanded-player__body, .expanded-player__deck, .expanded-player__info, .expanded-player__panel, .expanded-details, .expanded-lyrics-box';

const TABS = [['lyrics', 'Lyrics'], ['next', 'Up next'], ['details', 'Details']];

export function ExpandedPlayer({
  player,
  onGoToArtist,
  onGoToAlbum,
  onGoToGenre,
  onClose,
  onToggleLike,
  isLiked = false,
  onToggleQueue,
  onOpenSongInfo,
  onAddToPlaylist,
  onDelete,
  onReview,
  onPrepare,
  onPlayNext,
  onAddToQueue,
  onOpenEqualizer,
  onMoreLikeThis,
  onSearchLibrary,
  onPlay,
  library,
  songsByKey,
}) {
  const { progress, duration } = usePlaybackProgress(player);
  const bestPartAt = useBestPartStart(player.currentSong, duration);
  const {
    currentSong,
    isPlaying,
    isSpinningDown,
    isBuffering,
    shuffleMode,
    togglePlay,
    seek,
    playNext,
    playPrev,
    toggleShuffle,
    repeatMode,
    toggleRepeat,
    rpm,
    setRpm,
    pitchModifier,
    pitchRange,
    setPitchModifier,
    setPitchRange,
    beginScratch,
    setScratchAngularVelocity,
    endScratch,
    setNeedleLifted,
    queue,
    queueIndex,
    playQueueItem,
    stop,
  } = player;

  const [progressPreview, setProgressPreview] = useState(null);
  const [libraryQuery, setLibraryQuery] = useState('');
  const [chosenTab, setTab] = useState('');
  const lyrics = useSongLyrics(player.currentSong);
  const room = useCoverColour(currentSong);
  const displayedProgress = progressPreview ?? progress;
  const isOpen = Boolean(currentSong);
  // Until a tab is picked: the lyrics, or the details for a song without any.
  const tab = chosenTab || (lyrics?.synced || lyrics?.plain || currentSong?.lyrics ? 'lyrics' : 'details');
  useEffect(() => {
    if (!isOpen) return undefined;
    // The player is portalled so sibling dialogs can open above it. Only the
    // background surfaces become inert; the app's dialog layers stay usable.
    const surfaces = [...document.querySelectorAll('.sidebar, .main-view, .player-bar, .mobile-nav')];
    const previous = surfaces.map(element => element.inert);
    surfaces.forEach(element => { element.inert = true; });
    return () => surfaces.forEach((element, index) => { element.inert = previous[index]; });
  }, [isOpen]);
  const dialogRef = useDialogFocus(isOpen, onClose);
  useSwipeDown(dialogRef, isOpen, onClose);

  // Tapping empty space closes the player. The press has to start and end on the same bare spot, so dragging
  // the record, selecting text or shutting the settings menu never counts.
  const pressRef = useRef(null);
  const startPress = event => { pressRef.current = event.currentTarget.querySelector('.playback-settings[open]') ? null : event.target; };
  const closeFromEmpty = event => { if (event.target === pressRef.current && event.target.matches(EMPTY)) onClose(); };

  if (!currentSong) return null;

  const upNext = selectUpcomingQueueItems({ queue, queueIndex, currentSong });
  const waiting = player.isBuffering && player.isPlayRequested;
  const subtitle = [currentSong.album, currentSong.year].filter(Boolean).join(' · ');
  const onDrive = Boolean(currentSong.driveFileId);
  const actions = [
    onToggleLike && { label: isLiked ? 'Liked' : 'Like', icon: Heart, run: onToggleLike, on: isLiked },
    { label: 'Playlist', name: 'Add to playlist', icon: ListPlus, run: onAddToPlaylist },
    { label: 'Play next', icon: ListStart, run: onPlayNext },
    { label: 'Queue', name: 'Add to queue', icon: ListEnd, run: onAddToQueue },
    onMoreLikeThis && { label: 'Similar', name: 'Similar songs', icon: Sparkles, run: onMoreLikeThis },
    { label: 'Info', name: 'Song info', icon: Info, run: onOpenSongInfo },
    onDrive
      ? { label: 'Fix source', name: 'Review the source', icon: RefreshCw, run: onReview }
      : { label: 'Get song', name: 'Prepare on Drive', icon: Download, run: onPrepare },
    { label: 'Delete', icon: Trash2, run: onDelete, danger: true },
  ].filter(Boolean);
  const moveTab = event => {
    const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    const next = TABS[(TABS.findIndex(([id]) => id === tab) + step + TABS.length) % TABS.length][0];
    setTab(next);
    event.currentTarget.querySelector(`[data-tab="${next}"]`)?.focus();
  };

  return createPortal(
    <div
      ref={dialogRef}
      className="expanded-player"
      style={{ '--room': room }}
      role="dialog"
      aria-modal="true"
      aria-labelledby="expanded-player-title"
      tabIndex={-1}
      onPointerDownCapture={startPress}
      onClick={closeFromEmpty}
    >
      <header className="expanded-player__header">
        <button type="button" data-dialog-autofocus className="icon-btn icon-btn--close" onClick={onClose} aria-label="Minimize player" title="Minimize player">
          <ChevronDown size={24} />
        </button>
        {onSearchLibrary && (
          <form className="expanded-player__search search-box" role="search" onSubmit={event => {
            event.preventDefault();
            onSearchLibrary(libraryQuery.trim());
            onClose();
          }}>
            <Search size={16} className="search-box__icon" />
            <input
              type="search"
              placeholder="Search your library"
              aria-label="Search library by song or artist"
              value={libraryQuery}
              onChange={event => setLibraryQuery(event.target.value)}
            />
          </form>
        )}
        <div className="expanded-player__tools">
          {onOpenEqualizer && (
            <button type="button" className="icon-btn" onClick={onOpenEqualizer} aria-label="Equalizer" title="Equalizer">
              <Sliders size={20} />
            </button>
          )}
          <PlaybackSettings player={player} />
          <button type="button" className="icon-btn" onClick={onToggleQueue} aria-label="Queue" title="Queue">
            <ListMusic size={21} />
          </button>
        </div>
      </header>

      <div className="expanded-player__body">
        <div className="expanded-player__deck">
          <Turntable
            showCrate={false}
            currentSong={currentSong}
            artwork={<AsyncArtworkImage song={currentSong} alt={`${displayTrackTitle(currentSong.track)} cover`} className="turntable__art" size={400} priority />}
            isPlaying={isPlaying}
            isBraking={isSpinningDown}
            isBuffering={isBuffering}
            progress={displayedProgress}
            duration={duration}
            rpm={rpm}
            pitchModifier={pitchModifier}
            pitchRange={pitchRange}
            queue={queue}
            queueIndex={queueIndex}
            onTogglePlay={togglePlay}
            onSeek={seek}
            onScratchStart={beginScratch}
            onScratchVelocity={setScratchAngularVelocity}
            onScratchEnd={endScratch}
            onNeedleLift={setNeedleLifted}
            onEject={stop}
            onProgressPreview={setProgressPreview}
            onLoadSong={song => {
              const nextIndex = queue.findIndex(item => (item.songKey || item.id) === (song.songKey || song.id));
              if (nextIndex >= 0) playQueueItem(nextIndex);
            }}
            onPitchChange={setPitchModifier}
            onPitchRangeChange={setPitchRange}
            onRpmChange={setRpm}
          />
        </div>

        <div className={`expanded-player__side${tab === 'lyrics' ? '' : ' expanded-player__side--long'}`}>
          <div className="expanded-player__info">
            <h2 id="expanded-player-title" className="expanded-player__title">{displayTrackTitle(currentSong.track)}</h2>
            <p className="expanded-player__artist"><a {...songLinkProps('artist', currentSong, onGoToArtist)}>{currentSong.artist}</a></p>
            {subtitle && <p className="expanded-player__subtitle">{subtitle}</p>}
          </div>

          <div className="expanded-progress">
            <ProgressSlider key={currentSong.songKey || currentSong.id} player={player} progress={displayedProgress} />
            <div className="expanded-progress__times">
              <span className="time-label">{formatTime((displayedProgress / 100) * duration)}</span>
              {bestPartAt != null && duration > 0 && (
                <button type="button" className="best-part-btn" onClick={() => seek((bestPartAt / duration) * 100)} title="Jump to the most replayed part">
                  <Flame size={15} /> Best part at {formatTime(bestPartAt)}
                </button>
              )}
              <span className="time-label">{formatTime(duration)}</span>
            </div>
          </div>

          <div className="expanded-controls">
            <button type="button" className={`icon-btn ${shuffleMode !== 'off' ? 'icon-btn--active' : ''}`} onClick={toggleShuffle} aria-label={`Shuffle: ${shuffleMode}`} title={`Shuffle: ${shuffleMode}`}>
              <Shuffle size={20} />
            </button>
            <button type="button" className="icon-btn expanded-controls__skip" onClick={() => playPrev({ reason: 'user-prev' })} aria-label="Previous">
              <SkipBack size={28} fill="currentColor" />
            </button>
            <button type="button" className="play-btn play-btn--large" onClick={togglePlay} aria-label={isPlaying || waiting ? 'Pause' : 'Play'}>
              {waiting ? <LoaderCircle className="spin" size={28} /> : isPlaying ? <Pause size={28} fill="currentColor" /> : <Play size={28} fill="currentColor" />}
            </button>
            <button type="button" className="icon-btn expanded-controls__skip" onClick={() => playNext({ reason: 'user-next' })} aria-label="Next">
              <SkipForward size={28} fill="currentColor" />
            </button>
            <button type="button" className={`icon-btn ${repeatMode !== 'off' ? 'icon-btn--active' : ''}`} onClick={toggleRepeat} aria-label={`Repeat: ${repeatMode}`} title={`Repeat: ${repeatMode}`}>
              {repeatMode === 'one' ? <Repeat1 size={20} /> : <Repeat size={20} />}
            </button>
          </div>

          <div className="expanded-player__actions" role="group" aria-label="Song actions">
            {actions.map(({ label, name, icon: Icon, run, on, danger }) => (
              <button
                key={label}
                type="button"
                className={`expanded-action${on ? ' is-on' : ''}${danger ? ' expanded-action--danger' : ''}`}
                aria-label={name || label}
                title={name || label}
                aria-pressed={on === undefined ? undefined : Boolean(on)}
                onClick={() => run?.(currentSong)}
              >
                <Icon size={20} fill={on ? 'currentColor' : 'none'} />
                <span>{label}</span>
              </button>
            ))}
          </div>

          <section className="expanded-player__more">
            <div className="tabs" role="tablist" aria-label="About this song" onKeyDown={moveTab}>
              {TABS.map(([id, label]) => (
                <button key={id} type="button" role="tab" data-tab={id} id={`player-tab-${id}`} aria-controls="player-tabpanel" aria-selected={tab === id} tabIndex={tab === id ? 0 : -1} className={`tabs__tab${tab === id ? ' is-active' : ''}`} onClick={() => setTab(id)}>
                  {label}{id === 'next' && upNext.length > 0 && <small>{upNext.length}</small>}
                </button>
              ))}
            </div>
            <div className="expanded-player__panel" role="tabpanel" id="player-tabpanel" aria-labelledby={`player-tab-${tab}`}>
              {tab === 'lyrics' && <LyricsPanel player={player} song={currentSong} />}
              {tab === 'next' && (upNext.length ? (
                <div className="expanded-next">
                  {upNext.slice(0, 20).map(({ song, position }) => (
                    <button key={`${song.songKey || song.id}:${position}`} type="button" className="track-row" onClick={() => playQueueItem(position)}>
                      <span className="track-row__art"><AsyncArtworkImage song={song} size={96} sizes="48px" alt="" /><Play fill="currentColor" aria-hidden="true" /></span>
                      <span className="track-row__name"><strong>{displayTrackTitle(song.track)}</strong><small>{song.artist}</small></span>
                    </button>
                  ))}
                  {upNext.length > 20 && <button type="button" className="panel-action-btn" onClick={onToggleQueue}>Open the full queue</button>}
                </div>
              ) : <p className="expanded-player__empty">Nothing queued. When this song ends, similar songs follow.</p>)}
              {tab === 'details' && (
                <div className="expanded-details">
                  {currentSong.description && <p className="expanded-details__text">{currentSong.description}</p>}
                  <SongDetails song={currentSong} seconds={duration} library={library} songsByKey={songsByKey} onPlay={onPlay} onGoToArtist={onGoToArtist} onGoToAlbum={onGoToAlbum} onGoToGenre={onGoToGenre} />
                </div>
              )}
            </div>
          </section>
        </div>
      </div>
    </div>,
    document.body,
  );
}
