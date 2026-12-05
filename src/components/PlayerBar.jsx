import { Suspense } from 'react';
import { usePlaybackProgress } from '../hooks/usePlaybackProgress.js';
import { createPortal } from 'react-dom';
import { useHashRoute } from '../hooks/useHashRoute.js';
import { songActions } from './songActions.js';
import { useDialogFocus } from '../hooks/useDialogFocus.js';
import { Play, Pause, SkipForward, SkipBack, Volume2, VolumeX, Shuffle, Repeat, Repeat1, ListMusic, Info, LoaderCircle } from 'lucide-react';
import { formatTime } from './componentUtils.jsx';
import { AsyncArtworkImage } from './AsyncArtworkImage.jsx';
import { ProgressSlider } from './ProgressSlider.jsx';
import { PlaybackSettings } from './PlaybackSettings.jsx';
import { AsyncBoundary } from './AsyncBoundary.jsx';
import { lazyWithRetry } from '../utils/lazyWithRetry.js';

const ExpandedPlayer = lazyWithRetry(() => import('./ExpandedPlayer.jsx'), 'ExpandedPlayer');

export function PlayerBar({
  player,
  onPlay,
  onToggleLike,
  isLiked,
  onGoToArtist,
  onGoToAlbum,
  onGoToGenre,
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
}) {
  const { progress, duration } = usePlaybackProgress(player);
  const { route, openPanel, closePanel } = useHashRoute();
  const isExpanded = route.panel === 'expanded';
  const setIsExpanded = value => value ? openPanel('expanded') : closePanel('expanded');
  const actionsOpen = route.panel === 'actions';
  const actionsRef = useDialogFocus(actionsOpen, () => closePanel('actions'));
  const hue = player.currentSong ? (player.currentSong.track || 'S').charCodeAt(0) % 360 : 0;

  const {
    currentSong,
    isPlaying,
    volume,
    shuffleMode,
    togglePlay,
    changeVolume,
    playNext,
    playPrev,
    toggleShuffle,
  } = player;

  const djStatusLabel = player.djModeEnabled
    ? (player.djPlan
      ? `DJ · ${(player.djPlan.style || 'SEAM').toUpperCase()}`
      : 'ADAPTIVE DJ')
    : 'DJ OFF';
  const isLoadingPlayback = Boolean(player.isBuffering && player.isPlayRequested);
  const playActionLabel = isPlaying || isLoadingPlayback ? 'Pause' : 'Play';
  const actions = currentSong ? songActions(currentSong, { onPlay, onPlayNext, onAddToQueue, onAddToPlaylist, onToggleLike, onMoreLikeThis, onInfo: onOpenSongInfo, onGoToArtist, onGoToAlbum }, isLiked) : [];
  return (
    <div className="player-bar player-bar--floating">
      <div className="player-song-info">
        {currentSong ? (
          <>
            <button
              type="button"
              className="player-song-info__open"
              onClick={() => setIsExpanded(true)}
              aria-label={`Open player for ${currentSong.track} by ${currentSong.artist}`}
            >
              <AsyncArtworkImage defaultCover song={currentSong} className="player-thumb" fallbackSize={16} size={96} sizes="64px" priority />
              <span className="player-meta">
                <span className="player-track">{currentSong.track}</span>
                <span className="player-artist">{currentSong.artist}</span>
              </span>
            </button>
            <button className="icon-btn player-actions-btn" aria-label="Song actions" onClick={() => openPanel('actions')}>•••</button>
            <button className="icon-btn player-info-btn" onClick={event => { event.stopPropagation(); onOpenSongInfo?.(currentSong); }} aria-label="Song info" title="Song info">
              <Info size={16} />
            </button>
          </>
        ) : (
          <span className="player-artist">Ready for signal · Select a track</span>
        )}
      </div>

      <div className="player-controls">
        <div className="player-buttons">
          {currentSong && (
            <span className={`player-spectrum ${isPlaying ? 'is-playing' : ''}`} aria-hidden="true">
              <i /><i /><i /><i /><i /><i />
            </span>
          )}
          <button
            className={`icon-btn player-btn--shuffle ${shuffleMode !== 'off' ? 'icon-btn--active' : ''}`}
            onClick={toggleShuffle}
            aria-label={`Shuffle: ${shuffleMode}`}
            title={`Shuffle: ${shuffleMode}`}
          >
            <Shuffle size={16} />
          </button>
          <button className="icon-btn player-btn--prev" onClick={() => playPrev({ reason: 'user-prev' })} aria-label="Previous">
            <SkipBack size={20} />
          </button>
          <button className="play-btn" disabled={!player.queue.length} onClick={togglePlay} aria-label={playActionLabel}>
            {isLoadingPlayback ? <LoaderCircle className="spin" size={22} /> : isPlaying ? <Pause size={22} fill="black" /> : <Play size={22} fill="black" />}
          </button>
          <button className="icon-btn player-btn--next" onClick={() => playNext({ reason: 'user-next' })} aria-label="Next">
            <SkipForward size={20} />
          </button>
          <button className={`icon-btn player-btn--repeat ${player.repeatMode !== 'off' ? 'icon-btn--active' : ''}`} onClick={player.toggleRepeat} aria-label={`Repeat: ${player.repeatMode}`} title={`Repeat: ${player.repeatMode}`}>
            {player.repeatMode === 'one' ? <Repeat1 size={16} /> : <Repeat size={16} />}
          </button>
          <button className="icon-btn player-btn--queue" onClick={onToggleQueue} aria-label="Queue" title="Queue">
            <ListMusic size={16} />
          </button>
        </div>
        <div className={`progress-row${currentSong ? '' : ' progress-row--idle'}`}>
          <span className="time-label">{formatTime((progress / 100) * duration)}</span>
          <ProgressSlider key={player.currentSongKey || 'empty'} player={player} />
          <span className="time-label">{formatTime(duration)}</span>
        </div>
      </div>

      <div className="player-dock-right">
        <button
          type="button"
          className={`player-dj-pill ${player.djModeEnabled ? 'player-dj-pill--active' : ''}`}
          onClick={() => player.setDjModeEnabled(!player.djModeEnabled)}
          title={player.djPlan?.candidateTitle ? `Next DJ blend: ${player.djPlan.candidateTitle}` : 'Toggle Adaptive DJ seam transitions'}
          aria-pressed={Boolean(player.djModeEnabled)}
        >
          <span className="player-dj-pill__dot" aria-hidden="true" />
          {djStatusLabel}
        </button>
        <div className="player-volume">
          <button className="icon-btn" onClick={player.toggleMute} aria-label={player.muted ? 'Unmute' : 'Mute'}>{player.muted || volume === 0 ? <VolumeX size={18} /> : <Volume2 size={18} />}</button>
          <input
            type="range"
            className="volume-bar"
            min={0}
            max={1}
            step={0.01}
            value={player.muted ? 0 : volume}
            onChange={event => changeVolume(Number(event.target.value))}
            aria-label="Volume"
          />
        </div>
        <PlaybackSettings player={player} />
      </div>

      {actionsOpen && currentSong && createPortal(<div className="modal-backdrop navigation-actions-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) closePanel('actions'); }}>
        <section ref={actionsRef} className="navigation-actions" role="dialog" aria-modal="true" aria-label={`Actions for ${currentSong.track}`} tabIndex={-1}>
          <button data-dialog-autofocus className="panel-action-btn" onClick={() => closePanel('actions')}>Close actions</button>
          {actions.map(action => <button key={action.slot} className="panel-action-btn" disabled={action.disabled} onClick={() => action.action(currentSong)}>{action.label}</button>)}
        </section>
      </div>, document.body)}

      {isExpanded && (
        <AsyncBoundary label="the expanded player" variant="modal" onDismiss={() => setIsExpanded(false)}>
          <Suspense fallback={<div className="view-loading" role="status">Loading player…</div>}>
            <ExpandedPlayer
              player={player}
              onPlay={onPlay}
              onToggleLike={onToggleLike}
              isLiked={isLiked}
              onGoToArtist={onGoToArtist}
              onGoToAlbum={onGoToAlbum}
              onGoToGenre={onGoToGenre}
              onClose={() => setIsExpanded(false)}
              hue={hue}
              onToggleQueue={onToggleQueue}
              onOpenSongInfo={onOpenSongInfo}
              onAddToPlaylist={onAddToPlaylist}
              onDelete={onDelete}
              onReview={onReview}
              onPrepare={onPrepare}
              onPlayNext={onPlayNext}
              onAddToQueue={onAddToQueue}
              onOpenEqualizer={onOpenEqualizer}
              onMoreLikeThis={onMoreLikeThis}
              onSearchLibrary={onSearchLibrary}
            />
          </Suspense>
        </AsyncBoundary>
      )}
    </div>
  );
}
