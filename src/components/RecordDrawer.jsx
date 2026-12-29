import { useCallback, useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { AsyncArtworkImage } from './AsyncArtworkImage.jsx';
import { displayTrackTitle } from '../services/titleClean.js';
import { QueueList } from './QueueList.jsx';
import { queueEdits } from '../services/queueEdits.js';

const EDGE_PX = 28;           // at the screen's right edge a swipe always means the drawer
// Places where a sideways drag already means something.
const BUSY = '.turntable__vinyl, .turntable__tonearm, .pitch, input, [role="slider"], .putaway, .turnover, .playback-settings, .queue-drag-handle';

/** The records that come next, standing at the right edge as big as the one that plays. */
export function NextRecords({ upNext, onOpen }) {
  if (!upNext.length) return null;
  return (
    <button type="button" className="next-records" onClick={onOpen} aria-label={`Up next: ${displayTrackTitle(upNext[0].song.track)}. Open the list`} title="Up next">
      {upNext.slice(0, 3).reverse().map(({ song, position }, index, pile) => <span key={`${song.songKey || song.id}:${position}`} style={{ '--depth': pile.length - 1 - index }}><AsyncArtworkImage song={song} size={500} alt="" /></span>)}
    </button>
  );
}

/**
 * Up next: records in their sleeves, in a drawer that slides in from the right. Swipe left anywhere on the player
 * to open it, tap a record to play it, press Edit to move or remove records.
 */
export function RecordDrawer({ pageRef, upNext, open, onOpenChange, onPlayItem, player, tools }) {
  const layerRef = useRef(null);
  const boxRef = useRef(null);
  const [visible, setVisible] = useState(open); // stays drawn while it slides shut
  const [editing, setEditing] = useState(false);

  if (open && !visible) setVisible(true);
  const close = useCallback(() => onOpenChange(false), [onOpenChange]);

  // A finger drags the drawer itself; a trackpad's sideways scroll opens and shuts it.
  useEffect(() => {
    const page = pageRef.current;
    if (!page) return undefined;
    let start = null, turned = 0, rested = 0;
    const width = () => layerRef.current?.querySelector('.drawer').offsetWidth || window.innerWidth * 0.66;
    const settle = to => {
      layerRef.current?.classList.remove('is-dragged');
      layerRef.current?.style.removeProperty('--out');
      onOpenChange(to);
      if (!to && !open) setVisible(false);
    };
    const onStart = event => {
      const touch = event.touches[0];
      const free = (open && !event.target.closest('.queue-drag-handle')) || !event.target.closest(BUSY) || touch.clientX > window.innerWidth - EDGE_PX;
      start = event.touches.length === 1 && free ? { x: touch.clientX, y: touch.clientY, at: event.timeStamp, moving: false } : null;
    };
    const onMove = event => {
      if (!start) return;
      const across = event.touches[0].clientX - start.x, down = Math.abs(event.touches[0].clientY - start.y);
      if (!start.moving) {
        if (down > 10 && down > Math.abs(across)) { start = null; return; }
        if (Math.abs(across) < 10) return;
        if (open ? across < 0 : across > 0) { start = null; return; }
        start.moving = true;
        setVisible(true);
      }
      if (event.cancelable) event.preventDefault();
      start.across = across;
      const out = Math.max(0, Math.min(1, (open ? 1 : 0) - (across / width())));
      layerRef.current?.classList.add('is-dragged');
      layerRef.current?.style.setProperty('--out', out);
    };
    const onEnd = event => {
      if (!start?.moving) { start = null; return; }
      const speed = Math.abs(start.across) / Math.max(1, event.timeStamp - start.at);
      const far = Math.abs(start.across) > width() * 0.3 || speed > 0.45;
      start = null;
      settle(far && event.type === 'touchend' ? !open : open);
    };
    const onWheel = event => {
      if (Math.abs(event.deltaX) <= Math.abs(event.deltaY) || event.target.closest('.putaway, .turnover')) return;
      event.preventDefault(); // or the browser would go back a page
      if (event.timeStamp - rested > 250) turned = 0;
      rested = event.timeStamp;
      turned += event.deltaX;
      if (open ? turned < -60 : turned > 60) { turned = 0; onOpenChange(!open); }
    };
    page.addEventListener('touchstart', onStart, { passive: true });
    page.addEventListener('touchmove', onMove, { passive: false });
    page.addEventListener('touchend', onEnd);
    page.addEventListener('touchcancel', onEnd);
    page.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      page.removeEventListener('touchstart', onStart);
      page.removeEventListener('touchmove', onMove);
      page.removeEventListener('touchend', onEnd);
      page.removeEventListener('touchcancel', onEnd);
      page.removeEventListener('wheel', onWheel);
    };
  }, [onOpenChange, open, pageRef]);

  useEffect(() => {
    if (!open) {
      const timer = setTimeout(() => { if (!layerRef.current?.classList.contains('is-dragged')) setVisible(false); }, 360);
      return () => clearTimeout(timer);
    }
    const before = document.activeElement;
    boxRef.current?.focus({ preventScroll: true });
    // What stands over the drawer shuts first.
    const above = () => document.activeElement !== document.body && !layerRef.current?.contains(document.activeElement);
    const onKey = event => {
      if (above()) return;
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); }
      if (event.key !== 'Tab') return;
      // Tab goes round inside the drawer, not on into the player behind it.
      const stops = [...layerRef.current.querySelectorAll('.drawer :is(button, input, a[href])')].filter(stop => !stop.disabled && stop.getClientRects().length);
      const at = document.activeElement, ahead = event.shiftKey ? Node.DOCUMENT_POSITION_PRECEDING : Node.DOCUMENT_POSITION_FOLLOWING;
      if (at !== document.body && stops.some(stop => at.compareDocumentPosition(stop) & ahead)) return;
      event.preventDefault(); event.stopPropagation();
      stops.at(event.shiftKey ? -1 : 0).focus();
    };
    window.addEventListener('keydown', onKey, true);
    return () => { window.removeEventListener('keydown', onKey, true); before?.focus?.({ preventScroll: true }); };
  }, [close, open]);

  if (!visible) return null;

  const take = (position, song) => { onPlayItem(position, song); close(); };
  return (
    <div ref={layerRef} className={`drawer-layer${open ? ' is-open' : ''}`} inert={!open}>
      <button type="button" className="drawer-layer__shade" onClick={close} aria-label="Close up next" tabIndex={-1} />
      <section className="drawer" role="dialog" aria-modal="true" aria-label="Up next">
        <header className="drawer__top">
          <h3>Up next{upNext.length > 0 && <small>{upNext.length.toLocaleString()}</small>}</h3>
          {editing && upNext.length > 0 && <button type="button" className="text-btn" onClick={queueEdits(player, tools?.addToast).clearNext}>Clear</button>}
          {upNext.length > 0 && <button type="button" className="text-btn" aria-pressed={editing} onClick={() => setEditing(on => !on)}>{editing ? 'Done' : 'Edit'}</button>}
          <button type="button" className="icon-btn" onClick={close} aria-label="Close up next" title="Close"><X size={20} /></button>
        </header>
        <div ref={boxRef} className="drawer__box" tabIndex={-1}>
          <QueueList player={player} jobBySongKey={tools?.jobBySongKey} onRetry={tools?.onRetry} addToast={tools?.addToast} onPlayItem={take} editing={editing} lead />
        </div>
      </section>
    </div>
  );
}
