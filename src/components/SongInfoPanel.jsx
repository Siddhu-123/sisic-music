import { displayTrackTitle } from '../services/titleClean.js';
import { allSongActions, songLinkProps } from './songActions.js';
import { SONG_ICONS } from './songIcons.js';
import { useState } from 'react';
import { LoaderCircle } from 'lucide-react';
import { DialogHeader } from './Dialog.jsx';
import { closeOutside, useDialogFocus } from '../hooks/useDialogFocus.js';
import { songStatus } from './componentUtils.jsx';
import { AsyncArtworkImage } from './AsyncArtworkImage.jsx';
import { clockLabel } from '../services/memoryView.js';
import { cancelOffline } from '../services/offlineService.js';
import { countOf, formatBytes } from '../utils/format.js';
import { useOfflineSong } from '../hooks/useOfflineSong.js';
import { SongEditForm } from './SongEditForm.jsx';
import { SongDetails } from './SongDetails.jsx';

export function SongInfoPanel({ song, onClose, onPlay, onPlayNext, onAddToQueue, onAddToPlaylist, onReview, onDelete, onMarkDuplicate, onRestoreDuplicate, onSave, onPrepare, onGoToArtist, onGoToAlbum, onGoToGenre, onToggleLike, isLiked = false, onMoreLikeThis, isDownloading = false, listeningMemory = null, library = [], songsByKey }) {
  const dialogRef = useDialogFocus(true, onClose);
  const resting = (() => {
    const entry = listeningMemory?.memory?.get?.(song.songKey);
    if (!entry?.cooldownUntil || entry.cooldownUntil <= listeningMemory.now) return null;
    const skips = entry.reasons?.find(text => /skip/i.test(text));
    return `Resting from autoplay until ${clockLabel(entry.cooldownUntil)}${skips ? `, ${skips}` : ''}. Tapping it still plays.`;
  })();
  const [editing, setEditing] = useState(false);
  const offline = useOfflineSong(song);
  const { state: offlineState, ui: offlineUi, summary: offlineSummary, toggle: toggleOffline } = offline;
  const unavailable = !song?.track && !song?.artist;
  const saving = offlineState.status === 'saving';
  const all = allSongActions(song, { onPlay, onPlayNext, onAddToQueue, onAddToPlaylist, onToggleLike, onMoreLikeThis, onPrepare, onToggleOffline: toggleOffline, onMarkDuplicate, onRestoreDuplicate, onReview, onDelete }, { isLiked, isDownloading, offline: offlineUi });
  // The artist and album are links beside the cover.
  const actions = all.filter(item => item.action).flatMap(item => (item.slot === 'offline' && saving ? [item, { slot: 'offline-cancel', label: 'Cancel offline', action: cancelOffline }] : [item]));
  if (onSave) actions.splice(actions.at(-1)?.slot === 'delete' ? -1 : actions.length, 0, { slot: 'edit', label: editing ? 'Cancel edit' : 'Edit details', action: () => setEditing(value => !value) });

  return (
    <div className="modal-backdrop modal-backdrop--side" role="presentation" onMouseDown={closeOutside(onClose)}>
      <section ref={dialogRef} className="song-info-panel" role="dialog" aria-modal="true" aria-labelledby="song-info-heading" tabIndex={-1}>
        <DialogHeader title="Song info" titleId="song-info-heading" onClose={onClose} />

        <div className="song-info-panel__head">
          {!unavailable && <AsyncArtworkImage song={song} className="song-info-panel__art" alt={`${displayTrackTitle(song.track)} cover`} size={480} sizes="180px" priority />}
          <div className="song-info-panel__title">
            <h3>{unavailable ? 'Song unavailable' : displayTrackTitle(song.track)}</h3>
            {!unavailable && <p>{song.artist ? <a {...songLinkProps('artist', song, onGoToArtist)}>{song.artist}</a> : 'Unknown artist'}{song.album && <> · <a {...songLinkProps('album', song, onGoToAlbum)}>{song.album}</a></>}</p>}
          </div>
        </div>

        {unavailable ? <p className="song-info-panel__note" role="status">This song is not in your library right now. Close this and try again once the library has loaded.</p> : <>
        <div className="song-info-panel__status">
          <strong>{songStatus(song)}</strong>
          {offlineUi.badgeText && (
            <span title={offlineUi.badgeTitle}>
              {saving
                ? (offlineState.total
                  ? `Saving offline ${offlineState.progress ?? 0}% (${formatBytes(offlineState.loaded)} of ${formatBytes(offlineState.total)})`
                  : 'Saving offline…')
                : offlineState.status === 'saved' && offlineState.bytes > 0
                  ? `Available offline, ${formatBytes(offlineState.bytes)}`
                  : offlineUi.badgeText}
            </span>
          )}
          {resting && <span>{resting}</span>}
        </div>

        <div className="song-info-panel__actions">
          {actions.map(({ slot, label, title, action, disabled, busy, danger }) => {
            const Icon = busy ? LoaderCircle : SONG_ICONS[slot];
            return (
              <button type="button" key={slot} className={slot === 'play' ? 'btn-primary' : `panel-action-btn${danger ? ' panel-action-btn--danger' : ''}`} disabled={disabled} title={title} aria-expanded={slot === 'edit' ? editing : undefined} onClick={() => action(song)}>
                <Icon size={16} className={busy ? 'is-spinning' : undefined} fill={slot === 'play' ? 'currentColor' : 'none'} /> {label}
              </button>
            );
          })}
        </div>
        {offlineState.status === 'failed' && offlineState.error && <p role="alert" className="song-info-panel__note song-info-panel__note--error">{offlineState.error}</p>}

        {editing && <SongEditForm song={song} onSave={onSave} onDone={() => setEditing(false)} />}

        <SongDetails
          song={song} library={library} songsByKey={songsByKey} onPlay={onPlay} onGoToArtist={onGoToArtist} onGoToAlbum={onGoToAlbum} onGoToGenre={onGoToGenre}
          extraFileRows={offlineSummary && song.driveFileId && !song.isDeleted ? [['All offline songs', `${formatBytes(offlineSummary.offlineBytes)}${offlineSummary.budget > 0 ? ` of ${formatBytes(offlineSummary.budget)}` : ''}, ${countOf(offlineSummary.songCount, 'song')}`]] : []}
        />
        {song.description && <section className="song-info-panel__text"><h3>About</h3><p>{song.description}</p></section>}
        {song.lyrics && <section className="song-info-panel__text"><h3>Lyrics</h3><p>{song.lyrics}</p></section>}
        </>}
      </section>
    </div>
  );
}
