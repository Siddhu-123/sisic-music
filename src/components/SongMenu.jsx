import { useRef } from 'react';
import { createPortal } from 'react-dom';
import { LoaderCircle, X } from 'lucide-react';
import { AsyncArtworkImage } from './AsyncArtworkImage.jsx';
import { allSongActions } from './songActions.js';
import { SONG_ICONS } from './songIcons.js';
import { useDialogFocus } from '../hooks/useDialogFocus.js';
import { useOfflineSong } from '../hooks/useOfflineSong.js';
import { displayTrackTitle } from '../services/titleClean.js';

/** Everything that can be done with a song, for every place that is not a tile. Tiles show the same list around their cover. */
export function SongMenu({ song, handlers, isLiked, isDownloading, onClose }) {
  const dialogRef = useDialogFocus(true, onClose);
  // The finger that held the song is still down when the menu opens; lifting it must not choose what lies under it.
  const pressedRef = useRef(false);
  const { ui: offline, toggle } = useOfflineSong(song);
  const items = allSongActions(song, { ...handlers, onToggleOffline: toggle }, { isLiked, isDownloading, offline }).filter(item => item.action);
  return createPortal(
    <div className="modal-backdrop navigation-actions-backdrop" onPointerDownCapture={() => { pressedRef.current = true; }} onClickCapture={event => { if (!pressedRef.current && event.detail) event.stopPropagation(); }} onMouseDown={event => { if (pressedRef.current && event.target === event.currentTarget) onClose(); }}>
      <section ref={dialogRef} className="navigation-actions" role="dialog" aria-modal="true" aria-label={`Actions for ${displayTrackTitle(song.track)}`} tabIndex={-1}>
        <header className="song-menu__head">
          <AsyncArtworkImage song={song} size={96} sizes="48px" alt="" className="song-menu__art" />
          <span className="track-row__name"><strong>{displayTrackTitle(song.track)}</strong><small>{song.artist}</small></span>
          <button type="button" data-dialog-autofocus className="icon-btn" onClick={onClose} aria-label="Close actions"><X size={20} /></button>
        </header>
        {items.map(({ slot, label, title, action, disabled, busy, danger }) => {
          const Icon = busy ? LoaderCircle : SONG_ICONS[slot];
          return (
            <button type="button" key={slot} className={`panel-action-btn${danger ? ' panel-action-btn--danger' : ''}`} disabled={disabled} title={title} onClick={() => { onClose(); action(song); }}>
              <Icon size={20} className={busy ? 'is-spinning' : undefined} />{label}
            </button>
          );
        })}
      </section>
    </div>,
    document.body,
  );
}
