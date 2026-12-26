import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { AsyncArtworkImage } from './AsyncArtworkImage.jsx';
import { BackCover } from './BackCover.jsx';
import { SongEditForm } from './SongEditForm.jsx';
import { useDialogFocus } from '../hooks/useDialogFocus.js';
import { useOfflineSong } from '../hooks/useOfflineSong.js';
import { closeUp, closeUpPlace, coverTurn } from '../services/coverTurn.js';
import { mergeKnown } from '../services/songFacts.js';

const HOLD_MS = 240;
const PRINT_SCALE = 2.25; // how much larger than shown the print is laid out (player.css, .print)

/**
 * The back of the sleeve: the cover comes off the wall, turns over and fills the screen, square as it is, printed like the
 * back of a record in the cover's own colours. Held, it is read up close. `sleeveRef` is the cover it turns from and back
 * into, `label` what is stuck on it.
 */
export function SleeveBack({ song: shown, sleeveRef, label, onClose, library = [], songsByKey, onSave }) {
  const song = useMemo(() => mergeKnown(songsByKey?.get(shown.songKey), shown, library.find(item => item.songKey === shown.songKey)), [library, shown, songsByKey]);
  const cardRef = useRef(null);
  const turnsRef = useRef([]);
  const [editing, setEditing] = useState(false);
  const { ui: offline, toggle: toggleOffline } = useOfflineSong(song);

  // Each side turns by itself and they change places edge-on. Safari shows the print through the cover when it is left to
  // hide the far side of one card, and a perspective of its own keeps the edge-on moment exactly halfway.
  const turnOver = useCallback((backwards, onDone) => {
    const cover = sleeveRef.current, place = cover?.getBoundingClientRect(), card = cardRef.current?.getBoundingClientRect();
    if (!place?.width || !card?.width || window.matchMedia('(prefers-reduced-motion: reduce)').matches) { onDone?.(); return; }
    const deck = cover.closest('.expanded-player')?.querySelector('.expanded-player__deck')?.getBoundingClientRect();
    const { duration, front, back, behind } = coverTurn({ place, card, deck, backwards });
    const sides = cardRef.current.children, move = (element, frames) => element.animate(frames, { duration, fill: 'both' });
    turnsRef.current = [move(sides[1], back), move(sides[0], front), ...(behind.length ? [move(cardRef.current, behind)] : [])];
    turnsRef.current[0].onfinish = () => { if (onDone) onDone(); else turnsRef.current.forEach(turn => turn.cancel()); };
  }, [sleeveRef]);
  useLayoutEffect(() => {
    turnOver(false);
    return () => turnsRef.current.forEach(turn => turn.cancel());
  }, [turnOver]);
  const leavingRef = useRef(false);
  const close = useCallback(() => {
    if (leavingRef.current) return;
    leavingRef.current = true;
    cardRef.current.parentElement.classList.add('is-leaving');
    const [first] = turnsRef.current;
    if (first?.playState !== 'running') { turnOver(true, onClose); return; }
    turnsRef.current.forEach(turn => turn.reverse()); // caught while still turning
    first.onfinish = onClose;
  }, [onClose, turnOver]);

  // Held, the back is looked at up close and moves under the finger; let go, it is whole again.
  const holdRef = useRef(null);
  const look = event => {
    const box = cardRef.current.getBoundingClientRect(), zoom = closeUp(box.width);
    const { x, y } = closeUpPlace((event.clientX - box.left) / box.width, (event.clientY - box.top) / box.height, zoom);
    cardRef.current.querySelector('.print').style.transform = `translate(${-x * zoom * box.width}px, ${-y * zoom * box.width}px) scale(${zoom / PRINT_SCALE})`;
  };
  const press = event => {
    if (event.button || !event.isPrimary || leavingRef.current) return;
    const hold = { id: event.pointerId, x: event.clientX, y: event.clientY, close: false };
    const card = event.currentTarget, at = { clientX: hold.x, clientY: hold.y };
    hold.timer = setTimeout(() => {
      hold.close = true;
      try { card.setPointerCapture(hold.id); } catch { /* the finger has just left */ }
      navigator.vibrate?.(8);
      look(at);
      hold.settle = setTimeout(() => card.classList.add('is-close'), 240);
    }, HOLD_MS);
    holdRef.current = hold;
  };
  const slide = event => {
    const hold = holdRef.current;
    if (hold?.id !== event.pointerId) return;
    if (hold.close) look(event);
    else if (Math.hypot(event.clientX - hold.x, event.clientY - hold.y) > 12) { clearTimeout(hold.timer); hold.moved = true; }
  };
  const letGo = event => {
    const hold = holdRef.current;
    if (hold?.id !== event.pointerId) return;
    clearTimeout(hold.timer); clearTimeout(hold.settle);
    event.currentTarget.classList.remove('is-close');
    cardRef.current.querySelector('.print').style.transform = '';
    holdRef.current = { quiet: hold.close || hold.moved };
  };
  // The click at the end of a hold is no tap.
  const tap = () => { if (!holdRef.current?.quiet) close(); holdRef.current = null; };
  useEffect(() => () => { clearTimeout(holdRef.current?.timer); clearTimeout(holdRef.current?.settle); }, []);

  const dialogRef = useDialogFocus(true, close);

  return (
    <div ref={dialogRef} className="turnover" role="dialog" aria-modal="true" aria-labelledby="sleeve-back-title" tabIndex={-1}>
      <button type="button" className="turnover__shade" onClick={close} aria-hidden="true" tabIndex={-1} />
      <div ref={cardRef} className="turnover__card" onClick={tap} onPointerDown={press} onPointerMove={slide} onPointerUp={letGo} onPointerCancel={letGo} onContextMenu={event => event.preventDefault()}>
        <div className="turnover__front" aria-hidden="true"><AsyncArtworkImage song={shown} size={500} alt="" priority />{label}</div>
        <BackCover song={song} />
      </div>
      <p className="turnover__hint">Hold the cover to read it up close</p>
      <div className="turnover__keys">
        <button type="button" data-dialog-autofocus onClick={close}>Turn back</button>
        {song.driveFileId && !song.isDeleted && <button type="button" onClick={toggleOffline} disabled={offline.busy} title={offline.badgeTitle || undefined}>{offline.actionLabel}</button>}
        {onSave && <button type="button" onClick={() => setEditing(true)}>Edit details</button>}
      </div>
      {editing && <EditSheet song={song} onSave={onSave} onClose={() => setEditing(false)} />}
    </div>
  );
}

function EditSheet({ song, onSave, onClose }) {
  const dialogRef = useDialogFocus(true, onClose);
  return (
    <div className="modal-backdrop modal-backdrop--side" role="presentation" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
      <section ref={dialogRef} className="song-info-panel" role="dialog" aria-modal="true" aria-label="Edit details" tabIndex={-1}>
        <div className="panel-header">
          <span className="panel-header__label">Edit details</span>
          <button data-dialog-autofocus type="button" className="icon-btn" onClick={onClose} aria-label="Close without saving"><X size={20} /></button>
        </div>
        <SongEditForm song={song} onSave={onSave} onDone={onClose} />
      </section>
    </div>
  );
}
