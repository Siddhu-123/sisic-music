import { displayTrackTitle } from '../services/titleClean.js';
import { Suspense } from 'react';
import { usePlaybackProgress } from '../hooks/usePlaybackProgress.js';
import { createPortal } from 'react-dom';
import { useHashRoute } from '../hooks/useHashRoute.js';
import { songActions } from './songActions.js';
import { useDialogFocus } from '../hooks/useDialogFocus.js';
import { Heart, Info, ListMusic, LoaderCircle, Pause, Play, Repeat, Repeat1, Shuffle, SkipBack, SkipForward, SlidersVertical, Volume2, VolumeX } from 'lucide-react';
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
  library,
  songsByKey,
}) {
  const { progress, duration } = usePlaybackProgress(player);
  const { route, openPanel, closePanel } = useHashRoute();
  // Stays open underneath when the queue, equalizer or song info opens over it.
  const isExpanded = route.panels.includes('expanded');
  const setIsExpanded = value => value ? openPanel('expanded') : closePanel('expanded');
  const actionsOpen = route.panel === 'actions';
  const actionsRef = useDialogFocus(actionsOpen, () => closePanel('actions'));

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

  const isLoadingPlayback = Boolean(player.isBuffering && player.isPlayRequested);
  const playActionLabel = isPlaying || isLoadingPlayback ? 'Pause' : 'Play';
  const actions = currentSong ? songActions(currentSong, { onPlay, onPlayNext, onAddToQueue, onAddToPlaylist, onToggleLike, onMoreLikeThis, onInfo: onOpenSongInfo, onGoToArtist, onGoToAlbum }, isLiked) : [];
  // Anywhere on the bar that is not a control opens the player. Dialogs drawn from here are elsewhere on the page.
  const openFromEmpty = event => {
    if (currentSong && event.currentTarget.contains(event.target) && !event.target.closest('button, a, input, details')) setIsExpanded(true);
  };
  return (
    <div className={`player-bar${currentSong ? '' : ' player-bar--idle'}`} onClick={openFromEmpty}>
      <div className="player-song-info">
        {currentSong ? (
          <>
            <button
              type="button"
              className="player-song-info__open"
              onClick={() => setIsExpanded(true)}
              aria-label={`Open player for ${displayTrackTitle(currentSong.track)} by ${currentSong.artist}`}
            >
              <AsyncArtworkImage song={currentSong} className="player-thumb" size={96} sizes="64px" priority alt="" />
              <span className="player-meta">
                <span className="player-track">{displayTrackTitle(currentSong.track)}</span>
                <span className="player-artist">{currentSong.artist}</span>
              </span>
            </button>
            <button
              type="button"
              className={`icon-btn player-btn--like${isLiked ? ' icon-btn--active' : ''}`}
              onClick={() => onToggleLike?.(currentSong)}
              aria-label={isLiked ? 'Unlike' : 'Like'}
              aria-pressed={Boolean(isLiked)}
              title={isLiked ? 'Unlike' : 'Like'}
            >
              <Heart size={18} fill={isLiked ? 'currentColor' : 'none'} />
            </button>
            <button type="button" className="icon-btn player-info-btn" onClick={() => onOpenSongInfo?.(currentSong)} aria-label="Song info" title="Song info">
              <Info size={18} />
            </button>
          </>
        ) : (
          <span className="player-idle">Pick a song to start listening</span>
        )}
      </div>

      <div className="player-controls">
        <div className="player-buttons">
          <button
            type="button"
            className={`icon-btn player-btn--shuffle ${shuffleMode !== 'off' ? 'icon-btn--active' : ''}`}
            onClick={toggleShuffle}
            aria-label={`Shuffle: ${shuffleMode}`}
            title={`Shuffle: ${shuffleMode}`}
          >
            <Shuffle size={18} />
          </button>
          <button type="button" className="icon-btn player-btn--prev" onClick={() => playPrev({ reason: 'user-prev' })} aria-label="Previous" title="Previous">
            <SkipBack size={20} fill="currentColor" />
          </button>
          <button type="button" className="play-btn" disabled={!player.queue.length} onClick={togglePlay} aria-label={playActionLabel} title={playActionLabel}>
            {isLoadingPlayback ? <LoaderCircle className="spin" size={22} /> : isPlaying ? <Pause size={20} fill="currentColor" /> : <Play size={20} fill="currentColor" />}
          </button>
          <button type="button" className="icon-btn player-btn--next" onClick={() => playNext({ reason: 'user-next' })} aria-label="Next" title="Next">
            <SkipForward size={20} fill="currentColor" />
          </button>
          <button type="button" className={`icon-btn player-btn--repeat ${player.repeatMode !== 'off' ? 'icon-btn--active' : ''}`} onClick={player.toggleRepeat} aria-label={`Repeat: ${player.repeatMode}`} title={`Repeat: ${player.repeatMode}`}>
            {player.repeatMode === 'one' ? <Repeat1 size={18} /> : <Repeat size={18} />}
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
          className={`dj-switch${player.djModeEnabled ? ' is-on' : ''}`}
          onClick={() => player.setDjModeEnabled(!player.djModeEnabled)}
          title={player.djModeEnabled
            ? (player.djPlan?.candidateTitle ? `DJ will blend into ${player.djPlan.candidateTitle}` : 'DJ picks and blends the next song')
            : 'Let the DJ pick and blend the next song'}
          aria-pressed={Boolean(player.djModeEnabled)}
        >
          DJ {player.djModeEnabled ? 'on' : 'off'}
        </button>
        <button type="button" className={`icon-btn player-btn--eq${player.eqEnabled ? ' icon-btn--active' : ''}`} onClick={() => onOpenEqualizer?.()} aria-label="Open audio equalizer" title="Equalizer">
          <SlidersVertical size={18} />
        </button>
        <button type="button" className="icon-btn player-btn--queue" onClick={onToggleQueue} aria-label="Queue" title="Queue">
          <ListMusic size={19} />
        </button>
        <div className="player-volume">
          <button type="button" className="icon-btn" onClick={player.toggleMute} aria-label={player.muted ? 'Unmute' : 'Mute'} title={player.muted ? 'Unmute' : 'Mute'}>{player.muted || volume === 0 ? <VolumeX size={19} /> : <Volume2 size={19} />}</button>
          <input
            type="range"
            className="volume-bar"
            min={0}
            max={1}
            step={0.01}
            value={player.muted ? 0 : volume}
            style={{ '--progress': `${(player.muted ? 0 : volume) * 100}%` }}
            onChange={event => changeVolume(Number(event.target.value))}
            aria-label="Volume"
          />
        </div>
        <PlaybackSettings player={player} />
      </div>

      {actionsOpen && currentSong && createPortal(<div className="modal-backdrop navigation-actions-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) closePanel('actions'); }}>
        <section ref={actionsRef} className="navigation-actions" role="dialog" aria-modal="true" aria-label={`Actions for ${displayTrackTitle(currentSong.track)}`} tabIndex={-1}>
          {actions.map(action => <button type="button" key={action.slot} className="panel-action-btn" disabled={action.disabled} onClick={() => action.action(currentSong)}>{action.label}</button>)}
          <button type="button" data-dialog-autofocus className="panel-action-btn" onClick={() => closePanel('actions')}>Close</button>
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
              library={library}
              songsByKey={songsByKey}
            />
          </Suspense>
        </AsyncBoundary>
      )}
    </div>
  );
}
