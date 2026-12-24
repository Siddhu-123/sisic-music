import { displayTrackTitle } from '../services/titleClean.js';
import { songLinkProps } from './songActions.js';
import { Fragment, useEffect, useState } from 'react';
import { Play, SkipForward, Download, ListMusic, Plus, Trash2, RefreshCw, X, Copy, FolderOpen, Heart, Sparkles, Pencil } from 'lucide-react';
import { useDialogFocus } from '../hooks/useDialogFocus.js';
import { statusDetails } from './componentUtils.jsx';
import { AsyncArtworkImage } from './AsyncArtworkImage.jsx';
import { clockLabel } from '../services/memoryView.js';
import {
  cancelOffline,
  formatOfflineBytes,
  getOfflineState,
  getOfflineStorageSummary,
  isOffline,
  offlineStateAfterError,
  offlineStatusDetails,
  sameOfflineState,
  subscribeOffline,
  toggleOfflineAction,
} from '../services/offlineService.js';
import { songFileFacts } from '../services/songFacts.js';

// The form opens under the buttons, often below the fold.
const showEditForm = form => form?.scrollIntoView({ block: 'nearest' });

export function SongInfoPanel({ song, onClose, onPlay, onPlayNext, onAddToQueue, onAddToPlaylist, onReview, onDelete, onMarkDuplicate, onRestoreDuplicate, onSave, onPrepare, onGoToArtist, onGoToAlbum, onGoToGenre, onToggleLike, isLiked = false, onMoreLikeThis, isDownloading = false, listeningMemory = null }) {
  const dialogRef = useDialogFocus(true, onClose);
  const status = statusDetails(song);
  const genres = song.styles?.length ? song.styles : [song.genre].filter(Boolean);
  const resting = (() => {
    const entry = listeningMemory?.memory?.get?.(song.songKey);
    if (!entry?.cooldownUntil || entry.cooldownUntil <= listeningMemory.now) return null;
    const skips = entry.reasons?.find(text => /skip/i.test(text));
    return `Resting from autoplay until ${clockLabel(entry.cooldownUntil)}${skips ? ` — ${skips}` : ''}. Tapping it still plays.`;
  })();
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [offlineState, setOfflineState] = useState(() => getOfflineState(song));
  const [offlineSummary, setOfflineSummary] = useState(null);
  useEffect(() => {
    let active = true;
    const apply = () => {
      const next = getOfflineState(song);
      if (active) setOfflineState(prev => (sameOfflineState(prev, next) ? prev : next));
      return next;
    };
    const refreshSummary = () => {
      if (!song?.driveFileId || song?.isDeleted) return;
      getOfflineStorageSummary().then(summary => {
        if (active) setOfflineSummary(summary);
      }).catch(() => {});
    };
    const refresh = (changedFileId = '', revalidateSaved = false) => {
      if (!changedFileId || changedFileId === song?.driveFileId) {
        const next = apply();
        if ((next.status === 'idle' || (revalidateSaved && next.status === 'saved')) && song?.driveFileId) {
          isOffline(song).then(() => { if (active) apply(); }).catch(() => {});
        }
        if (next.status !== 'saving') refreshSummary();
      } else {
        refreshSummary();
      }
    };
    refresh('', true);
    const unsubscribe = subscribeOffline(changedFileId => refresh(changedFileId, true));
    return () => { active = false; unsubscribe(); };
  }, [song]);
  const offlineUi = offlineStatusDetails(offlineState);
  const toggleOffline = async () => {
    try {
      await toggleOfflineAction(song, offlineState.status);
    } catch (error) {
      if (error?.name === 'AbortError') return;
      const next = offlineStateAfterError(song, error);
      setOfflineState(prev => (sameOfflineState(prev, next) ? prev : next));
    }
  };
  const [form, setForm] = useState(() => ({
      artist: song.artist || '',
      track: song.track || '',
      album: song.album || '',
      genre: song.genre || '',
      releaseDate: song.releaseDate || '',
      description: song.description || '',
      lyrics: song.lyrics || '',
    }));
  const unavailable = !song?.track && !song?.artist;
  const toggleEditing = () => {
    if (!editing) {
      setForm({
        artist: song.artist || '', track: song.track || '', album: song.album || '', genre: song.genre || '',
        releaseDate: song.releaseDate || '', description: song.description || '', lyrics: song.lyrics || '',
      });
    }
    setEditing(value => !value);
  };

  const setField = (field, value) => setForm(previous => ({ ...previous, [field]: value }));
  const save = async () => {
    setSaving(true);
    try {
      await onSave?.(song, form);
      setEditing(false);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="modal-backdrop modal-backdrop--side" role="presentation" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
      <section ref={dialogRef} className="song-info-panel" role="dialog" aria-modal="true" aria-labelledby="song-info-title" tabIndex={-1}>
        <div className="panel-header">
          <span className="panel-header__label">Song info</span>
          <button data-dialog-autofocus className="icon-btn" onClick={onClose} aria-label="Close song info"><X size={20} /></button>
        </div>

        {!unavailable && <AsyncArtworkImage song={song} className="song-info-panel__art" alt={`${displayTrackTitle(song.track)} cover`} size={480} sizes="180px" priority />}
        <div className="song-info-panel__title">
          <h2 id="song-info-title">{unavailable ? 'Song unavailable' : displayTrackTitle(song.track)}</h2>
          {!unavailable && <p>{song.artist ? <a {...songLinkProps('artist', song, onGoToArtist)}>{song.artist}</a> : 'Unknown artist'}{song.album && <> · <a {...songLinkProps('album', song, onGoToAlbum)}>{song.album}</a></>}</p>}
        </div>

        {unavailable ? <p className="song-info-panel__note" role="status">This song is not in your library right now. Close this and try again once the library has loaded.</p> : <>
        <div className="song-info-panel__status">
          <strong>{status.label}</strong>
          {offlineUi.badgeText && (
            <span title={offlineUi.badgeTitle}>
              {offlineState.status === 'saving'
                ? (offlineState.total
                  ? `Saving offline ${offlineState.progress ?? 0}% (${formatOfflineBytes(offlineState.loaded)} of ${formatOfflineBytes(offlineState.total)})`
                  : 'Saving offline…')
                : offlineState.status === 'saved' && offlineState.bytes > 0
                  ? `Available offline, ${formatOfflineBytes(offlineState.bytes)}`
                  : offlineUi.badgeText}
            </span>
          )}
          {resting && <span>{resting}</span>}
        </div>

        <div className="song-info-panel__actions">
          <button type="button" className="panel-action-btn panel-action-btn--primary" onClick={() => onPlay?.(song)}><Play size={16} fill="currentColor" /> Play</button>
          <button type="button" className="panel-action-btn" onClick={() => onPlayNext?.(song)}><SkipForward size={16} /> Play next</button>
          <button type="button" className="panel-action-btn" onClick={() => onAddToQueue?.(song)}><ListMusic size={16} /> Add to queue</button>
          <button type="button" className="panel-action-btn" onClick={() => onAddToPlaylist?.(song)}><Plus size={16} /> Add to playlist</button>
          {onToggleLike && <button type="button" className="panel-action-btn" aria-pressed={isLiked} onClick={() => onToggleLike(song)}><Heart size={16} /> {isLiked ? 'Unlike' : 'Like'}</button>}
          {onMoreLikeThis && <button type="button" className="panel-action-btn" onClick={() => onMoreLikeThis(song)}><Sparkles size={16} /> Similar songs</button>}
          {song.driveFileId && !song.isDeleted && (
            <button type="button" className="panel-action-btn" onClick={toggleOffline} disabled={offlineUi.busy} title={offlineUi.badgeTitle || undefined}>
              <Download size={16} /> {offlineUi.actionLabel}
            </button>
          )}
          {song.driveFileId && !song.isDeleted && offlineState.status === 'saving' && (
            <button type="button" className="panel-action-btn" onClick={() => cancelOffline(song)}>
              <X size={16} /> Cancel offline
            </button>
          )}
          {(!song.driveFileId || song.isDeleted) && <button type="button" className="panel-action-btn" onClick={() => onPrepare?.(song)} disabled={isDownloading}><Download size={16} /> Prepare on Drive</button>}
          <button type="button" className="panel-action-btn" onClick={() => onReview?.(song)}><RefreshCw size={16} /> Change source</button>
          {onSave && <button type="button" className="panel-action-btn" onClick={toggleEditing} aria-expanded={editing}><Pencil size={16} /> {editing ? 'Cancel edit' : 'Edit details'}</button>}
          {onMarkDuplicate && <button type="button" className="panel-action-btn" onClick={() => onMarkDuplicate(song)}><Copy size={16} /> Mark duplicate</button>}
          {onRestoreDuplicate && <button type="button" className="panel-action-btn" onClick={() => onRestoreDuplicate(song)}><FolderOpen size={16} /> Restore to library</button>}
          {onDelete && song.driveFileId && <button type="button" className="panel-action-btn panel-action-btn--danger" onClick={() => onDelete(song)}><Trash2 size={16} /> Delete</button>}
        </div>
        {offlineState.status === 'failed' && offlineState.error && <p role="alert" className="song-info-panel__note song-info-panel__note--error">{offlineState.error}</p>}

        {editing && (
          <div className="song-info-panel__edit-form" ref={showEditForm}>
            <div className="song-info-panel__edit-grid">
              <label>Artist<input value={form.artist} onChange={event => setField('artist', event.target.value)} /></label>
              <label>Title<input value={form.track} onChange={event => setField('track', event.target.value)} /></label>
              <label>Album<input value={form.album} onChange={event => setField('album', event.target.value)} /></label>
              <label>Genre<input value={form.genre} onChange={event => setField('genre', event.target.value)} /></label>
              <label>Release date<input value={form.releaseDate} onChange={event => setField('releaseDate', event.target.value)} placeholder="YYYY-MM-DD" /></label>
            </div>
            <label>Description<textarea rows="3" value={form.description} onChange={event => setField('description', event.target.value)} /></label>
            <label>Lyrics<textarea rows="7" value={form.lyrics} onChange={event => setField('lyrics', event.target.value)} /></label>
            <button className="btn-primary song-info-panel__save" onClick={save} disabled={saving || !form.artist?.trim() || !form.track?.trim()}>
              {saving ? 'Saving…' : 'Save details to Drive'}
            </button>
          </div>
        )}

        <dl className="facts">
          <div><dt>Artist</dt><dd>{song.artist ? <a {...songLinkProps('artist', song, onGoToArtist)}>{song.artist}</a> : 'Unknown artist'}</dd></div>
          {song.album && <div><dt>Album</dt><dd><a {...songLinkProps('album', song, onGoToAlbum)}>{song.album}</a></dd></div>}
          {genres.length > 0 && <div><dt>Genre</dt><dd>{genres.map((genre, index) => <Fragment key={genre}>{index > 0 && ', '}<a {...songLinkProps('genre', { ...song, genre }, () => onGoToGenre?.({ ...song, genre }))}>{genre}</a></Fragment>)}</dd></div>}
          <div><dt>Added</dt><dd>{(() => {
            const value = song.dateCreated || song.dateAdded;
            if (!value) return 'Unknown';
            const date = new Date(value);
            return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleDateString(undefined, { dateStyle: 'medium' });
          })()}</dd></div>
          <div>
            <dt>Last played</dt>
            <dd>
              {(() => {
                const parsed = song.lastPlayedAt ? new Date(song.lastPlayedAt) : null;
                if (parsed && !Number.isNaN(parsed.getTime())) return parsed.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
                return (Number(song.playCount) || 0) > 0 ? 'Date unavailable' : 'Not played yet';
              })()}
            </dd>
          </div>
          <div><dt>Plays</dt><dd>{Number.isFinite(song.playCount) ? song.playCount.toLocaleString() : 'Not counted'}</dd></div>
          {songFileFacts(song).map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
          <div><dt>Drive file</dt><dd>{song.filename || song.driveFileId || 'None yet'}</dd></div>
          {offlineSummary && song.driveFileId && !song.isDeleted && (
            <div>
              <dt>All offline songs</dt>
              <dd>{formatOfflineBytes(offlineSummary.offlineBytes)}{offlineSummary.budget > 0 ? ` of ${formatOfflineBytes(offlineSummary.budget)}` : ''}, {offlineSummary.songCount} {offlineSummary.songCount === 1 ? 'song' : 'songs'}</dd>
            </div>
          )}
        </dl>
        {song.description && <section className="song-info-panel__text"><h3>About</h3><p>{song.description}</p></section>}
        {song.lyrics && <section className="song-info-panel__text"><h3>Lyrics</h3><p>{song.lyrics}</p></section>}
        </>}
      </section>
    </div>
  );
}
