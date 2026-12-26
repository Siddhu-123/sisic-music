import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { AsyncArtworkImage } from './AsyncArtworkImage.jsx';
import { BackCover } from './BackCover.jsx';
import { SongEditForm } from './SongEditForm.jsx';
import { useDialogFocus } from '../hooks/useDialogFocus.js';
import { useOfflineSong } from '../hooks/useOfflineSong.js';
import { mergeKnown } from '../services/songFacts.js';

const TURN_MS = 620;

/**
 * The back of the sleeve: the cover comes off the wall, turns over and fills the screen, square as it is, printed like the
 * back of a record in the cover's own colours. `sleeveRef` is the cover it turns from and back into, `label` what is stuck on it.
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
    const from = sleeveRef.current?.getBoundingClientRect(), to = cardRef.current?.getBoundingClientRect();
    if (!from?.width || !to?.width || window.matchMedia('(prefers-reduced-motion: reduce)').matches) { onDone?.(); return; }
    const across = from.left + (from.width / 2) - to.left - (to.width / 2), down = from.top + (from.height / 2) - to.top - (to.height / 2);
    const timing = { duration: backwards ? TURN_MS * 0.8 : TURN_MS, easing: backwards ? 'cubic-bezier(.5,0,.3,1)' : 'cubic-bezier(.3,.05,.15,1)', direction: backwards ? 'reverse' : 'normal', fill: 'both' };
    const side = (element, start, first) => element.animate([
      { transform: `translate(${across}px, ${down}px) perspective(1600px) rotateY(${start}deg) scale(${from.width / to.width})`, opacity: first },
      { opacity: first, offset: 0.5 }, { opacity: 1 - first, offset: 0.5 },
      { transform: `translate(0px, 0px) perspective(1600px) rotateY(${start + 180}deg) scale(1)`, opacity: 1 - first },
    ], timing);
    const [front, back] = cardRef.current.children;
    turnsRef.current = [side(front, 0, 1), side(back, -180, 0)];
    turnsRef.current[1].onfinish = () => { if (onDone) onDone(); else turnsRef.current.forEach(turn => turn.cancel()); };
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
    const [front, back] = turnsRef.current;
    if (back?.playState !== 'running') { turnOver(true, onClose); return; }
    front.reverse(); back.reverse(); // caught while still turning
    back.onfinish = onClose;
  }, [onClose, turnOver]);
  const dialogRef = useDialogFocus(true, close);

  return (
    <div ref={dialogRef} className="turnover" role="dialog" aria-modal="true" aria-labelledby="sleeve-back-title" tabIndex={-1}>
      <button type="button" className="turnover__shade" onClick={close} aria-hidden="true" tabIndex={-1} />
      <div ref={cardRef} className="turnover__card" onClick={close}>
        <div className="turnover__front" aria-hidden="true"><AsyncArtworkImage song={shown} size={500} alt="" priority />{label}</div>
        <BackCover song={song} />
      </div>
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
