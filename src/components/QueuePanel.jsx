import { displayTrackTitle } from '../services/titleClean.js';
import { X, Shuffle, Repeat } from 'lucide-react';
import { AsyncArtworkImage } from './AsyncArtworkImage.jsx';
import { QueueList, QueueStatus } from './QueueList.jsx';
import { queueEdits } from '../services/queueEdits.js';
import { useSongMenu } from '../hooks/useSongMenu.js';
import { useDialogFocus } from '../hooks/useDialogFocus';

const SHUFFLE_LABELS = { off: 'Off', shuffle: 'Shuffle', smart: 'Smart' };
const REPEAT_LABELS = { off: 'Repeat off', one: 'Repeat one', all: 'Repeat all' };

/** The queue beside the pages. The open player shows the same list in its own drawer. */
export function QueuePanel({ player, jobBySongKey, onClose, onRetry, addToast }) {
  const panelRef = useDialogFocus(true, onClose);
  const { currentSong, queue, queueIndex, shuffleMode, toggleShuffle, repeatMode, toggleRepeat, playQueueItem } = player;
  const edits = queueEdits(player, addToast);
  const songMenu = useSongMenu();
  const waiting = Math.max(0, queue.length - (currentSong ? queueIndex + 1 : queueIndex));

  return (
    <aside ref={panelRef} className="queue-panel" role="dialog" aria-modal="true" aria-labelledby="queue-panel-title" tabIndex={-1}>
      <div className="queue-panel__header">
        <h2 id="queue-panel-title">Queue</h2>
        <button data-dialog-autofocus className="icon-btn" onClick={onClose} aria-label="Close queue"><X size={20} /></button>
      </div>
      <div className="queue-panel__actions">
        <button className={`explore-chip${shuffleMode !== 'off' ? ' is-active' : ''}`} aria-pressed={shuffleMode !== 'off'} onClick={toggleShuffle} title={`Shuffle: ${SHUFFLE_LABELS[shuffleMode]}`} aria-label={`Shuffle: ${SHUFFLE_LABELS[shuffleMode]}`}>
          <Shuffle size={16} />
          {shuffleMode === 'smart' ? 'Smart shuffle' : 'Shuffle'}
        </button>
        <button className={`explore-chip${repeatMode !== 'off' ? ' is-active' : ''}`} aria-pressed={repeatMode !== 'off'} onClick={toggleRepeat} title={REPEAT_LABELS[repeatMode]} aria-label={REPEAT_LABELS[repeatMode]}>
          <Repeat size={16} />
          {repeatMode === 'one' ? 'Repeat one' : repeatMode === 'all' ? 'Repeat all' : 'Repeat'}
        </button>
        <span className="queue-panel__spacer" />
        {queue.length > 0 && <button className="text-btn" onClick={edits.clear} aria-label="Clear queue">Clear</button>}
      </div>

      {currentSong && (
        <div className="queue-section">
          <div className="queue-section__label">Playing</div>
          <div className="queue-item queue-item--active" {...songMenu.hold(currentSong, null)}>
            <button type="button" className="queue-item__play" onClick={() => playQueueItem(queueIndex)} title="Pause or resume">
              <span className={`queue-item__bars ${player.isPlaying ? '' : 'queue-item__bars--paused'}`}><span /><span /><span /></span>
              <AsyncArtworkImage song={currentSong} size={96} sizes="44px" alt="" className="queue-item__art" />
              <span className="queue-item__info"><strong className="queue-item__title">{displayTrackTitle(currentSong.track)}</strong><span className="queue-item__artist">{currentSong.artist}</span></span>
            </button>
            <QueueStatus song={currentSong} jobBySongKey={jobBySongKey} onRetry={onRetry} />
            <button type="button" className="icon-btn" onClick={() => edits.remove(queueIndex)} aria-label="Remove current track from queue"><X size={16} /></button>
          </div>
        </div>
      )}
      <div className="queue-section">
        {waiting > 0 && <div className="queue-section__label">Next <small>{waiting.toLocaleString()} {waiting === 1 ? 'song' : 'songs'}</small></div>}
        <QueueList player={player} jobBySongKey={jobBySongKey} onRetry={onRetry} addToast={addToast} onPlayItem={playQueueItem} />
      </div>
    </aside>
  );
}
