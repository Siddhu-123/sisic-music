import { displayTrackTitle } from '../services/titleClean.js';
import { X, Shuffle, Repeat, Repeat1 } from 'lucide-react';
import { DialogHeader } from './Dialog.jsx';
import { AsyncArtworkImage } from './AsyncArtworkImage.jsx';
import { QueueList, QueueStatus } from './QueueList.jsx';
import { queueEdits } from '../services/queueEdits.js';
import { countOf } from '../utils/format.js';
import { REPEAT_LABELS, SHUFFLE_LABELS } from './componentUtils.jsx';
import { useSongMenu } from '../hooks/useSongMenu.js';
import { useDialogFocus } from '../hooks/useDialogFocus';

/** The queue beside the pages. The open player shows the same list in its own drawer. */
export function QueuePanel({ player, jobBySongKey, onClose, onRetry, addToast }) {
  const panelRef = useDialogFocus(true, onClose);
  const { currentSong, queue, queueIndex, shuffleMode, toggleShuffle, repeatMode, toggleRepeat, playQueueItem } = player;
  const edits = queueEdits(player, addToast);
  const songMenu = useSongMenu();
  const waiting = Math.max(0, queue.length - (currentSong ? queueIndex + 1 : queueIndex));

  return (
    <aside ref={panelRef} className="queue-panel" role="dialog" aria-modal="true" aria-labelledby="queue-panel-title" tabIndex={-1}>
      <DialogHeader title="Queue" titleId="queue-panel-title" onClose={onClose} />
      <div className="queue-panel__actions">
        <button className={`explore-chip${shuffleMode !== 'off' ? ' is-active' : ''}`} aria-pressed={shuffleMode !== 'off'} onClick={toggleShuffle} title={SHUFFLE_LABELS[shuffleMode]} aria-label={SHUFFLE_LABELS[shuffleMode]}>
          <Shuffle size={16} />
          {shuffleMode === 'smart' ? 'Smart shuffle' : 'Shuffle'}
        </button>
        <button className={`explore-chip${repeatMode !== 'off' ? ' is-active' : ''}`} aria-pressed={repeatMode !== 'off'} onClick={toggleRepeat} title={REPEAT_LABELS[repeatMode]} aria-label={REPEAT_LABELS[repeatMode]}>
          {repeatMode === 'one' ? <Repeat1 size={16} /> : <Repeat size={16} />}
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
              <AsyncArtworkImage song={currentSong} size={96} sizes="48px" alt="" className="queue-item__art" />
              <span className="queue-item__info"><strong className="queue-item__title">{displayTrackTitle(currentSong.track)}</strong><span className="queue-item__artist">{currentSong.artist}</span></span>
            </button>
            <QueueStatus song={currentSong} jobBySongKey={jobBySongKey} onRetry={onRetry} />
            <button type="button" className="icon-btn" onClick={() => edits.remove(queueIndex, currentSong)} aria-label="Remove current song from queue"><X size={20} /></button>
          </div>
        </div>
      )}
      <div className="queue-section">
        {waiting > 0 && <div className="queue-section__label">Next <small>{countOf(waiting, 'song')}</small></div>}
        <QueueList player={player} jobBySongKey={jobBySongKey} onRetry={onRetry} addToast={addToast} onPlayItem={playQueueItem} />
      </div>
    </aside>
  );
}
