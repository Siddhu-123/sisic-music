import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { GripVertical, Search, X } from 'lucide-react';
import { AsyncArtworkImage } from './AsyncArtworkImage.jsx';
import { displayTrackTitle } from '../services/titleClean.js';
import { queueItemKey } from '../queueManager.js';
import { selectUpcomingQueueItems } from '../services/libraryViewModel.js';
import { pickedByLabel } from '../services/memoryView.js';
import { isAppPick } from '../services/listeningMemory.js';
import { queueEdits } from '../services/queueEdits.js';
import { useSongMenu } from '../hooks/useSongMenu.js';

const STEP = 50;

function queueStatus(song, jobBySongKey) {
  const job = jobBySongKey?.get(song.songKey) || song.downloadJob;
  // Playable is the normal case, so only the exceptions get a label.
  if (song.driveFileId) return null;
  if (job?.status === 'error' || job?.status === 'failed') return { label: 'Failed', className: 'queue-pill--error' };
  if (job?.status === 'downloading') return { label: 'Downloading', className: 'queue-pill--working' };
  if (job?.status === 'queued') return { label: 'Queued', className: 'queue-pill--queued' };
  return null;
}

export function QueueStatus({ song, jobBySongKey, onRetry }) {
  const status = queueStatus(song, jobBySongKey);
  if (!status) return null;
  return (
    <span className={`queue-pill ${status.className}`}>
      {status.label}
      {(status.className === 'queue-pill--error' || status.className === 'queue-pill--queued') && onRetry && (
        <button type="button" className="queue-pill__retry" onClick={() => onRetry(song)} aria-label={`Retry ${displayTrackTitle(song.track)}`}>Retry</button>
      )}
    </span>
  );
}

/**
 * The one list of what comes next, shown in the queue panel and in the open player's drawer. `lead` puts the next
 * record in front, large; `editing` adds the search, the handles and the crosses. `leaving` is the position being taken out.
 */
export function QueueList({ player, jobBySongKey, onRetry, addToast, onPlayItem, editing = true, lead = false, leaving = null }) {
  const { queue, queueIndex, currentSong, reorderQueue } = player;
  const songMenu = useSongMenu();
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState(STEP);
  const [dragTarget, setDragTarget] = useState(null);
  const drag = useRef(null);
  const listRef = useRef(null);
  const positions = useRef(new Map());
  const firstUpcoming = currentSong ? queueIndex + 1 : Math.max(0, queueIndex);
  const upcoming = useMemo(() => selectUpcomingQueueItems({ queue, queueIndex, currentSong })
    .map(item => ({ ...item, words: `${item.song.track || ''} ${item.song.artist || ''} ${item.song.album || ''}`.toLocaleLowerCase() })), [queue, queueIndex, currentSong]);
  const wanted = editing ? query.trim().toLocaleLowerCase() : '';
  const found = useMemo(() => (wanted ? upcoming.filter(item => item.words.includes(wanted)) : upcoming), [upcoming, wanted]);

  // Rows glide to their new places after a move.
  useLayoutEffect(() => {
    const rows = [...(listRef.current?.querySelectorAll('[data-song-key]') || [])];
    const next = new Map();
    const sameRows = positions.current.size === rows.length && rows.every(row => positions.current.has(row.dataset.songKey));
    rows.forEach(row => {
      const top = row.offsetTop, oldTop = positions.current.get(row.dataset.songKey);
      next.set(row.dataset.songKey, top);
      if (sameRows && oldTop != null && top !== oldTop && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        row.getAnimations().forEach(animation => animation.cancel());
        row.animate([{ transform: `translateY(${oldTop - top}px)` }, { transform: 'translateY(0)' }], { duration: 180, easing: 'ease-out' });
      }
    });
    positions.current = next;
  }, [queue, query, queueIndex, editing]);

  const cancelDrag = () => { drag.current = null; setDragTarget(null); };
  const moveDrag = event => {
    if (drag.current?.pointerId !== event.pointerId) return;
    const list = listRef.current, box = list.getBoundingClientRect();
    if (event.clientY < box.top + 40) list.scrollTop -= 16;
    if (event.clientY > box.bottom - 40) list.scrollTop += 16;
    const row = document.elementFromPoint(event.clientX, event.clientY)?.closest('[data-song-key]');
    if (row && list.contains(row)) { drag.current.target = row.dataset.songKey; setDragTarget(row.dataset.songKey); }
  };
  const finishDrag = () => {
    if (drag.current?.target) {
      const from = queue.findIndex(song => String(queueItemKey(song)) === drag.current.key);
      const to = queue.findIndex(song => String(queueItemKey(song)) === drag.current.target);
      if (from >= firstUpcoming && to >= firstUpcoming) reorderQueue(from, to);
    }
    cancelDrag();
  };
  const moveWithKeys = (event, position) => {
    const to = position + ({ ArrowUp: -1, ArrowDown: 1 }[event.key] || 0);
    if (to === position) return;
    event.preventDefault();
    event.stopPropagation();
    if (to >= firstUpcoming && to < queue.length) reorderQueue(position, to);
  };

  const why = song => {
    // Rows from the list you started need no explanation; only the app's own picks do.
    const picker = song._pickedBy || 'context', label = pickedByLabel(picker);
    if (!label || !isAppPick(picker)) return null;
    const reasons = song.reasons?.length ? song.reasons.slice(0, 2).join(' · ') : null;
    return <span className="queue-why"><span className={`pick-chip pick-chip--${picker}`} title={`Picked by: ${label}`}>{label}</span>{reasons && <span className="queue-why__text" title={song.reasons.join(' · ')}>{reasons}</span>}</span>;
  };

  return (
    <>
      {editing && upcoming.length > 0 && <label className="queue-search search-box"><Search size={16} className="search-box__icon" /><input type="search" aria-label="Filter queue" placeholder="Find in queue" value={query} onChange={event => { setQuery(event.target.value); setLimit(STEP); }} /></label>}
      <div className={`queue-list${lead && !editing ? ' queue-list--lead' : ''}`} ref={listRef}>
        {!found.length && <div className="empty-state queue-empty" role="status"><h3>{wanted ? 'No songs match' : 'Nothing queued'}</h3>{lead && !wanted && <p>Similar songs follow when this one ends.</p>}</div>}
        {found.slice(0, limit).map(({ song, position }) => {
          const key = String(queueItemKey(song)), title = displayTrackTitle(song.track);
          return (
            <div key={key} data-song-key={key} {...songMenu.hold(song, () => onPlayItem(position))} className={`queue-item${dragTarget === key ? ' queue-item--drop-target' : ''}${leaving === position ? ' is-leaving' : ''}`}>
              {editing && <button type="button" className="icon-btn queue-drag-handle" aria-label={`Drag to reorder ${title}, or use the up and down keys`} title="Drag to reorder"
                onPointerDown={event => {
                  if (event.button !== 0) return;
                  event.preventDefault(); event.stopPropagation();
                  event.currentTarget.focus();
                  drag.current = { key, pointerId: event.pointerId };
                  event.currentTarget.setPointerCapture(event.pointerId);
                }} onPointerMove={moveDrag} onPointerUp={finishDrag} onPointerCancel={cancelDrag} onLostPointerCapture={cancelDrag} onKeyDown={event => moveWithKeys(event, position)}
              ><GripVertical size={18} /></button>}
              <button type="button" className="queue-item__play" onClick={() => onPlayItem(position)} title={`Play ${title}`}>
                <span className="queue-item__sleeve"><span className="disc" /><AsyncArtworkImage song={song} size={lead ? 500 : 96} alt="" /></span>
                <span className="queue-item__info"><strong className="queue-item__title">{title}</strong><span className="queue-item__artist">{song.artist}</span>{why(song)}</span>
              </button>
              <QueueStatus song={song} jobBySongKey={jobBySongKey} onRetry={onRetry} />
              {editing && <button type="button" className="icon-btn" onClick={() => queueEdits(player, addToast).remove(position)} aria-label={`Remove ${title} from queue`} title="Remove"><X size={16} /></button>}
            </div>
          );
        })}
        {found.length > limit && <button type="button" className="load-more-btn" onClick={() => setLimit(value => value + STEP)}>Show more ({(found.length - limit).toLocaleString()})</button>}
      </div>
    </>
  );
}
