import { useEffect, useRef, useState } from 'react';
import { FolderOpen, Heart, X } from 'lucide-react';
import { AsyncArtworkImage } from './AsyncArtworkImage.jsx';
import { displayTrackTitle } from '../services/titleClean.js';

const LIFT_MS = 380;          // holding this long picks the sleeve up
const DOUBLE_MS = 260;        // a second tap within this time is a double tap
const EDGE_PX = 70;           // near the shelf's ends it scrolls by itself

/**
 * The record's sleeve, as big as the record. Tap: song information. Double tap: like, a heart sticker. Hold and
 * drag: put it with a playlist, take it to the market for another copy, or bin it. `shelf` (null, dragging or
 * open) is kept by the player, whose Put away button opens the same places for anyone who would rather press.
 */
export function RecordSleeve({ song, isLiked, playlists, previews, shelf, onShelf: setShelf, onInfo, onLike, onFile, onNewPlaylist, onMarket, onBin }) {
  const ghostRef = useRef(null);
  const sleeveRef = useRef(null);
  const shelfRef = useRef(null);
  const pressRef = useRef(null);
  const tapRef = useRef(null);
  const [over, setOver] = useState('');
  const title = displayTrackTitle(song.track);

  // While the cover is in the hand the page must not scroll under it.
  useEffect(() => {
    const sleeve = sleeveRef.current;
    const keepStill = event => { if (pressRef.current?.lifted && event.cancelable) event.preventDefault(); };
    sleeve.addEventListener('touchmove', keepStill, { passive: false });
    return () => { sleeve.removeEventListener('touchmove', keepStill); clearTimeout(pressRef.current?.timer); clearTimeout(tapRef.current); setShelf(null); };
  }, [setShelf]);
  useEffect(() => {
    if (!shelf) return undefined;
    const onKey = event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); pressRef.current = null; setShelf(null); setOver(''); } };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [setShelf, shelf]);
  // The shelf rolls along when the cover is held near one of its ends.
  useEffect(() => {
    if (shelf !== 'dragging') return undefined;
    let frame = 0;
    const place = ({ x, y }) => { if (ghostRef.current) ghostRef.current.style.translate = `${x}px ${y}px`; };
    if (pressRef.current) place(pressRef.current);
    const roll = () => {
      const press = pressRef.current, box = shelfRef.current?.getBoundingClientRect();
      if (press && box) {
        place(press);
        if (press.y > box.top && press.x < box.right + EDGE_PX) shelfRef.current.scrollLeft += press.x < box.left + EDGE_PX ? -9 : press.x > box.right - EDGE_PX ? 9 : 0;
      }
      frame = requestAnimationFrame(roll);
    };
    frame = requestAnimationFrame(roll);
    return () => cancelAnimationFrame(frame);
  }, [shelf]);

  const close = () => { setShelf(null); setOver(''); };
  const act = target => {
    close();
    if (target === 'market') onMarket(song);
    else if (target === 'bin') onBin(song);
    else if (target === 'new') onNewPlaylist(song);
    else { const playlist = playlists.find(item => `list:${item.playlistKey}` === target); if (playlist) onFile(song, playlist); }
  };

  const press = event => {
    if (event.button) return;
    const { pointerId, clientX: x, clientY: y, currentTarget } = event;
    clearTimeout(pressRef.current?.timer);
    const held = { id: pointerId, x, y, startX: x, startY: y, lifted: false };
    held.timer = setTimeout(() => {
      held.lifted = true;
      try { currentTarget.setPointerCapture(pointerId); } catch { /* the finger has just left */ }
      navigator.vibrate?.(14);
      setShelf('dragging');
    }, LIFT_MS);
    pressRef.current = held;
  };
  const move = event => {
    const held = pressRef.current;
    if (held?.id !== event.pointerId) return;
    held.x = event.clientX; held.y = event.clientY;
    if (!held.lifted) { if (Math.hypot(held.x - held.startX, held.y - held.startY) > 10) { clearTimeout(held.timer); held.timer = null; } return; }
    setOver(document.elementFromPoint(held.x, held.y)?.closest('[data-drop]')?.dataset.drop || '');
  };
  const release = event => {
    const held = pressRef.current;
    if (held?.id !== event.pointerId) return;
    clearTimeout(held.timer);
    if (!held.lifted) return;
    pressRef.current = { released: performance.now() };
    const target = event.type === 'pointerup' ? document.elementFromPoint(event.clientX, event.clientY)?.closest('[data-drop]') : null;
    if (!target) { close(); return; }
    // The cover drops into place before anything else happens.
    const box = target.getBoundingClientRect();
    const fall = ghostRef.current?.animate([{}, { translate: `${box.left + (box.width / 2)}px ${box.top + (box.height * 0.55)}px`, scale: 0.25, opacity: 0.2 }], { duration: 190, easing: 'cubic-bezier(.4,0,.7,.4)', fill: 'forwards' });
    const finish = () => act(target.dataset.drop);
    if (fall) fall.onfinish = finish; else finish();
  };
  const tap = () => {
    // A drag ends with a click too; that one is not a tap.
    if (shelf || performance.now() - (pressRef.current?.released || -Infinity) < 400) return;
    if (tapRef.current) { clearTimeout(tapRef.current); tapRef.current = null; onLike(song); return; }
    tapRef.current = setTimeout(() => { tapRef.current = null; onInfo(song); }, DOUBLE_MS);
  };

  const spot = { over, onPick: act };
  return (
    <>
      <div className={`sleeve${shelf === 'dragging' ? ' is-out' : ''}`}>
        <SleeveDisc song={song} className="sleeve__disc" />
        <button
          ref={sleeveRef}
          type="button"
          className="sleeve__cover"
          aria-label={`Information about ${title}`}
          onPointerDown={press}
          onPointerMove={move}
          onPointerUp={release}
          onPointerCancel={release}
          onClick={tap}
          onContextMenu={event => event.preventDefault()}
        >
          <AsyncArtworkImage song={song} size={500} priority alt={`${title} cover`} />
          {isLiked && <span className="sleeve__sticker" aria-hidden="true"><Heart fill="currentColor" /></span>}
        </button>
      </div>

      {shelf && (
        <div className={`putaway putaway--${shelf}`} role="group" aria-label={`Put ${title} away`}>
          <button type="button" className="putaway__back" onClick={close} aria-label="Close" tabIndex={-1} />
          <p className="putaway__hint" aria-live="polite">{over === 'market' ? 'Look for another copy' : over === 'bin' ? 'Delete this song' : over === 'new' ? 'Start a new playlist' : over ? `Put in ${playlists.find(item => `list:${item.playlistKey}` === over)?.name || ''}` : shelf === 'open' ? 'Where should it go?' : 'Drop it in a folder, the market or the bin'}</p>
          <DropSpot {...spot} id="market" className="market" label={song.driveFileId ? 'Look for another copy' : 'Get this song'}>
            <span className="market__awning" /><span className="market__stall"><strong>{song.driveFileId ? 'Swap the copy' : 'Get this song'}</strong><small>Fix source</small></span>
          </DropSpot>
          <div className="putaway__folders" ref={shelfRef}>
            {playlists.map(playlist => <DropSpot {...spot} key={playlist.playlistKey} id={`list:${playlist.playlistKey}`} className="folder" label={`Add to ${playlist.name}`}>
              <FolderCovers songs={previews?.get(playlist.playlistKey)} />
              <span className="folder__name"><strong>{playlist.name}</strong><small>{playlist.count}</small></span>
            </DropSpot>)}
            <DropSpot {...spot} id="new" className="folder folder--new" label="New playlist"><FolderCovers /><span className="folder__name"><strong>New playlist</strong></span></DropSpot>
          </div>
          <DropSpot {...spot} id="bin" className="dustbin" label="Delete this song"><span className="dustbin__lid" /><span className="dustbin__can" /><small>Bin</small></DropSpot>
          {shelf === 'open' && <button type="button" className="icon-btn putaway__close" onClick={close} aria-label="Close" autoFocus><X size={24} /></button>}
          {shelf === 'dragging' && <span ref={ghostRef} className="putaway__ghost"><SleeveDisc song={song} /><AsyncArtworkImage song={song} size={500} alt="" /></span>}
        </div>
      )}
    </>
  );
}

/** Like and Put away, beside the title. */
export function SleeveTools({ song, isLiked, onLike, shelf, onShelf }) {
  return (
    <div className="sleeve__tools">
      <button type="button" className={`sleeve__tool${isLiked ? ' is-on' : ''}`} aria-pressed={Boolean(isLiked)} onClick={() => onLike(song)} aria-label={isLiked ? 'Unlike' : 'Like'} title={isLiked ? 'Unlike' : 'Like'}><Heart fill={isLiked ? 'currentColor' : 'none'} /></button>
      <button type="button" className="sleeve__tool" aria-expanded={shelf === 'open'} onClick={() => onShelf('open')} aria-label="Put away" title="Playlists, another copy, bin"><FolderOpen /></button>
    </div>
  );
}

/** The record inside a sleeve. */
export function SleeveDisc({ song, className = '' }) {
  return <span className={`disc ${className}`} aria-hidden="true"><span className="disc__label"><AsyncArtworkImage song={song} size={96} alt="" /></span></span>;
}

/** A playlist as a pile of its covers: the first in full, two more showing behind it. */
function FolderCovers({ songs = [] }) {
  return <span className="folder__pile">{[2, 1, 0].map(depth => <span key={depth} className="folder__cover" style={{ '--depth': depth }}>{songs[depth] && <AsyncArtworkImage song={songs[depth]} size={depth ? 96 : 300} alt="" />}</span>)}</span>;
}

function DropSpot({ id, className, label, over, onPick, children }) {
  return <button type="button" data-drop={id} className={`${className}${over === id ? ' is-over' : ''}`} onClick={() => onPick(id)} aria-label={label}>{children}</button>;
}
