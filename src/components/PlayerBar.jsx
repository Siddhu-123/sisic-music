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
import { ExpandedPlayer } from './ExpandedPlayer.jsx';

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

  const actions = currentSong ? songActions(currentSong, { onPlay, onPlayNext, onAddToQueue, onAddToPlaylist, onToggleLike, onMoreLikeThis, onInfo: onOpenSongInfo, onGoToArtist, onGoToAlbum }, isLiked) : [];
  return (
    <div className="player-bar">
      <div className="player-song-info">
        {currentSong ? (
          <>
            <button
              type="button"
              className="player-song-info__open"
              onClick={() => setIsExpanded(true)}
              aria-label={`Open player for ${currentSong.track} by ${currentSong.artist}`}
            >
              <AsyncArtworkImage song={currentSong} className="player-thumb" fallbackSize={16} size={96} sizes="64px" priority />
              <span className="player-meta">
                <span className="player-track">{currentSong.track}</span>
                <span className="player-artist">{currentSong.artist}</span>
              </span>
            </button>
            <button className="icon-btn player-actions-btn" aria-label="Song actions" onClick={() => openPanel('actions')}>•••</button>
            <button className="icon-btn player-info-btn" onClick={event => { event.stopPropagation(); onOpenSongInfo?.(currentSong); }} aria-label="Song info" title="Song info" style={{ marginLeft: 'auto' }}>
              <Info size={16} />
            </button>
          </>
        ) : (
          <span className="player-artist">Nothing playing</span>
        )}
      </div>

      <div className="player-controls">
        <div className="player-buttons">
          <button
            className={`icon-btn ${shuffleMode !== 'off' ? 'icon-btn--active' : ''}`}
            onClick={toggleShuffle}
            aria-label={`Shuffle: ${shuffleMode}`}
            title={`Shuffle: ${shuffleMode}`}
          >
            <Shuffle size={16} />
          </button>
          <button className="icon-btn" onClick={() => playPrev({ reason: 'user-prev' })} aria-label="Previous">
            <SkipBack size={20} />
          </button>
          <button className="play-btn" disabled={!player.queue.length} onClick={togglePlay} aria-label={player.isPlayRequested ? 'Pause' : 'Play'}>
            {player.isBuffering && player.isPlayRequested ? <LoaderCircle className="spin" size={22} /> : isPlaying ? <Pause size={22} fill="black" /> : <Play size={22} fill="black" />}
          </button>
          <button className="icon-btn" onClick={() => playNext({ reason: 'user-next' })} aria-label="Next">
            <SkipForward size={20} />
          </button>
          <button className={`icon-btn ${player.repeatMode !== 'off' ? 'icon-btn--active' : ''}`} onClick={player.toggleRepeat} aria-label={`Repeat: ${player.repeatMode}`} title={`Repeat: ${player.repeatMode}`}>
            {player.repeatMode === 'one' ? <Repeat1 size={16} /> : <Repeat size={16} />}
          </button>
          <button className="icon-btn player-queue-btn" onClick={onToggleQueue} aria-label="Queue" title="Queue">
            <ListMusic size={16} />
          </button>
        </div>
        <div className="progress-row">
          <span className="time-label">{formatTime((progress / 100) * duration)}</span>
          <ProgressSlider key={player.currentSongKey || 'empty'} player={player} />
          <span className="time-label">{formatTime(duration)}</span>
        </div>
      </div>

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

      {actionsOpen && currentSong && createPortal(<div className="modal-backdrop navigation-actions-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) closePanel('actions'); }}>
        <section ref={actionsRef} className="navigation-actions" role="dialog" aria-modal="true" aria-label={`Actions for ${currentSong.track}`} tabIndex={-1}>
          <button data-dialog-autofocus className="panel-action-btn" onClick={() => closePanel('actions')}>Close actions</button>
          {actions.map(action => <button key={action.slot} className="panel-action-btn" disabled={action.disabled} onClick={() => action.action(currentSong)}>{action.label}</button>)}
        </section>
      </div>, document.body)}

      {isExpanded && (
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
      )}
    </div>
  );
}
