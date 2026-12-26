import { useCallback, useEffect, useRef, useState } from 'react';
import { ListOrdered, X } from 'lucide-react';
import { AsyncArtworkImage } from './AsyncArtworkImage.jsx';
import { displayTrackTitle } from '../services/titleClean.js';

const SHOWN = 100;             // the list itself holds the rest
const LEAVE_MS = 260;
const EDGE_PX = 28;           // at the screen's right edge a swipe always means the drawer
// Places where a sideways drag already means something.
const BUSY = '.turntable__vinyl, .turntable__tonearm, .pitch, input, [role="slider"], .putaway, .playback-settings';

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
 * to open it, tap a record to play it.
 */
export function RecordDrawer({ pageRef, upNext, open, onOpenChange, onPlayItem, onEditList }) {
  const layerRef = useRef(null);
  const boxRef = useRef(null);
  const [leaving, setLeaving] = useState(null); // the position being taken out
  const [visible, setVisible] = useState(open); // stays drawn while it slides shut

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
      const free = open || !event.target.closest(BUSY) || touch.clientX > window.innerWidth - EDGE_PX;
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
      if (Math.abs(event.deltaX) <= Math.abs(event.deltaY) || event.target.closest('.putaway__folders')) return;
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
    const onKey = event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); } };
    window.addEventListener('keydown', onKey, true);
    return () => { window.removeEventListener('keydown', onKey, true); before?.focus?.({ preventScroll: true }); };
  }, [close, open]);

  if (!visible) return null;

  const take = position => {
    if (leaving != null) return;
    setLeaving(position);
    setTimeout(() => { onPlayItem(position); setLeaving(null); close(); }, LEAVE_MS);
  };
  return (
    <div ref={layerRef} className={`drawer-layer${open ? ' is-open' : ''}`}>
      <button type="button" className="drawer-layer__shade" onClick={close} aria-label="Close up next" tabIndex={-1} />
      <section className="drawer" aria-label="Up next">
        <header className="drawer__top">
          <h3>Up next{upNext.length > 0 && <small>{upNext.length}</small>}</h3>
          <button type="button" className="icon-btn" onClick={onEditList} aria-label="Edit the list" title="Edit the list"><ListOrdered size={20} /></button>
          <button type="button" className="icon-btn" onClick={close} aria-label="Close up next" title="Close"><X size={22} /></button>
        </header>
        <div ref={boxRef} className="drawer__box" tabIndex={-1}>
          {upNext.slice(0, SHOWN).map(({ song, position }, index) => (
            <button key={`${song.songKey || song.id}:${position}`} type="button" className={`drawer__record${index ? '' : ' drawer__record--next'}${leaving === position ? ' is-leaving' : ''}`} onClick={() => take(position)}>
              <span className="drawer__sleeve"><span className="disc" /><AsyncArtworkImage song={song} size={index ? 96 : 500} alt="" /></span>
              <span className="drawer__song"><strong>{displayTrackTitle(song.track)}</strong><span>{song.artist}</span></span>
            </button>
          ))}
          {!upNext.length && <p className="drawer__empty">Nothing queued. Similar songs follow when this one ends.</p>}
          {upNext.length > SHOWN && <button type="button" className="drawer__more" onClick={onEditList}>All {upNext.length} songs</button>}
        </div>
      </section>
    </div>
  );
}
