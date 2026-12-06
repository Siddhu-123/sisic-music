import { cleanTrackTitle } from '../services/titleClean.js';
import { songLinkProps } from './songActions.js';
import { useEffect, useState } from 'react';
import { Play, SkipForward, Download, ListMusic, Plus, Trash2, RefreshCw, X, Copy, FolderOpen, Heart, Sparkles } from 'lucide-react';
import { useDialogFocus } from '../hooks/useDialogFocus.js';
import { statusDetails } from './componentUtils.jsx';
import { AsyncArtworkImage } from './AsyncArtworkImage.jsx';
import { clockLabel } from '../services/memoryView.js';
import { isOffline, saveOffline, removeOffline, subscribeOffline } from '../services/offlineService.js';
import '../memory-ui.css';

export function SongInfoPanel({ song, onClose, onPlay, onPlayNext, onAddToQueue, onAddToPlaylist, onReview, onDelete, onMarkDuplicate, onRestoreDuplicate, onSave, onPrepare, onGoToArtist, onGoToAlbum, onGoToGenre, onToggleLike, isLiked = false, onMoreLikeThis, isDownloading = false, listeningMemory = null }) {
  const dialogRef = useDialogFocus(true, onClose);
  const status = statusDetails(song);
  const resting = (() => {
    const entry = listeningMemory?.memory?.get?.(song.songKey);
    if (!entry?.cooldownUntil || entry.cooldownUntil <= listeningMemory.now) return null;
    const skips = entry.reasons?.find(text => /skip/i.test(text));
    return `Resting from autoplay until ${clockLabel(entry.cooldownUntil)}${skips ? ` — ${skips}` : ''}. Tapping it still plays.`;
  })();
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [offline, setOffline] = useState(false);
  const [offlineBusy, setOfflineBusy] = useState(false);
  const [offlineError, setOfflineError] = useState('');
  useEffect(() => {
    let active = true;
    const refresh = () => { isOffline(song).then(value => { if (active) setOffline(value); }).catch(() => {}); };
    refresh();
    const unsubscribe = subscribeOffline(refresh);
    return () => { active = false; unsubscribe(); };
  }, [song]);
  const toggleOffline = async () => {
    setOfflineBusy(true);
    setOfflineError('');
    try {
      await (offline ? removeOffline(song) : saveOffline(song));
    } catch (error) {
      setOfflineError(error?.message || 'Could not update offline storage.');
    } finally {
      setOfflineBusy(false);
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
    <div className="modal-backdrop" role="presentation" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
      <section ref={dialogRef} className="song-info-panel" role="dialog" aria-modal="true" aria-labelledby="song-info-title" tabIndex={-1}>
        <div className="panel-header">
          <div>
            <span className="song-info-panel__eyebrow">Song information</span>
            <h2 id="song-info-title">{unavailable ? 'Song unavailable' : cleanTrackTitle(song.track)}</h2>
            <p>{song.artist ? <a {...songLinkProps('artist', song, onGoToArtist)}>{song.artist}</a> : 'Unknown artist'}{song.album && <> · <a {...songLinkProps('album', song, onGoToAlbum)}>{song.album}</a></>}</p>
          </div>
          <div className="song-info-panel__header-actions">
            {onSave && !unavailable && <button type="button" className="panel-action-btn" onClick={toggleEditing}>{editing ? 'Cancel edit' : 'Edit details'}</button>}
            <button data-dialog-autofocus className="icon-btn" onClick={onClose} aria-label="Close song info"><X size={20} /></button>
          </div>
        </div>

        {unavailable ? <p role="status">This song is not available in the current library. Close this panel and try again after the library loads.</p> : <>
        <div className="song-info-panel__hero">
          <AsyncArtworkImage
            song={song}
            className="song-info-panel__art"
            alt={`${cleanTrackTitle(song.track)} cover`}
            fallbackSize={26}
            size={160}
            priority
          />
          <div>
            <strong>{status.label}</strong>
            {offline && <span className="tile-face__status">Available offline</span>}
            <span>{song.filename || song.driveFileId || 'No Drive file linked yet'}</span>
            <span>{song.album ? <a {...songLinkProps('album', song, onGoToAlbum)}>{song.album}</a> : 'Album not available'}</span>
            {resting && <span className="song-resting-note">{resting}</span>}
          </div>
        </div>

        <div className="song-info-panel__actions">
          <button type="button" className="panel-action-btn panel-action-btn--primary" onClick={() => onPlay?.(song)}><Play size={16} /> Play</button>
          <button type="button" className="panel-action-btn" onClick={() => onPlayNext?.(song)}><SkipForward size={16} /> Play next</button>
          <button type="button" className="panel-action-btn" onClick={() => onAddToQueue?.(song)}><ListMusic size={16} /> Queue</button>
          <button type="button" className="panel-action-btn" onClick={() => onAddToPlaylist?.(song)}><Plus size={16} /> Playlist</button>
          {onToggleLike && <button type="button" className="panel-action-btn" aria-pressed={isLiked} onClick={() => onToggleLike(song)}><Heart size={16} /> {isLiked ? 'Unlike' : 'Like'}</button>}
          {onMoreLikeThis && <button type="button" className="panel-action-btn" onClick={() => onMoreLikeThis(song)}><Sparkles size={16} /> Similar songs</button>}
          {song.driveFileId && !song.isDeleted && <button type="button" className="panel-action-btn" onClick={toggleOffline} disabled={offlineBusy}><Download size={16} /> {offlineBusy ? 'Saving…' : offline ? 'Remove offline' : 'Save offline'}</button>}
          {(!song.driveFileId || song.isDeleted) && <button type="button" className="panel-action-btn" onClick={() => onPrepare?.(song)} disabled={isDownloading}><Download size={16} /> Prepare on Drive</button>}
          <button type="button" className="panel-action-btn" onClick={() => onReview?.(song)}><RefreshCw size={16} /> Suggest source</button>
          {onMarkDuplicate && <button type="button" className="panel-action-btn panel-action-btn--danger" onClick={() => onMarkDuplicate(song)}><Copy size={16} /> Mark duplicate</button>}
          {onRestoreDuplicate && <button type="button" className="panel-action-btn" onClick={() => onRestoreDuplicate(song)}><FolderOpen size={16} /> Restore to Ready</button>}
          {onDelete && song.driveFileId && <button type="button" className="panel-action-btn panel-action-btn--danger" onClick={() => onDelete(song)}><Trash2 size={16} /> Delete</button>}
        </div>
        {offlineError && <p role="alert">{offlineError}</p>}

        {editing ? (
          <div className="song-info-panel__edit-form song-info-panel__field">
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
        ) : (
          <div className="song-info-panel__sections">
            <section><h3>Description</h3><p>{song.description || 'No description is available yet.'}</p></section>
            <section><h3>Lyrics</h3><p>{song.lyrics || 'Lyrics are not available yet. They can be added by the metadata pipeline later.'}</p></section>
          </div>
        )}

        <dl className="song-info-panel__metadata">
          <div><dt>Artist</dt><dd>{song.artist ? <a {...songLinkProps('artist', song, onGoToArtist)}>{song.artist}</a> : 'Unknown artist'}</dd></div>
          {song.album && <div><dt>Album</dt><dd><a {...songLinkProps('album', song, onGoToAlbum)}>{song.album}</a></dd></div>}
          {song.genre && <div><dt>Genre</dt><dd><a {...songLinkProps('genre', song, onGoToGenre)}>{song.genre}</a></dd></div>}
          <div><dt>Created / added</dt><dd>{(() => {
            const value = song.dateCreated || song.dateAdded;
            if (!value) return 'Unknown';
            const date = new Date(value);
            return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString();
          })()}</dd></div>
          <div>
            <dt>Last played</dt>
            <dd>
              {(() => {
                const parsed = song.lastPlayedAt ? new Date(song.lastPlayedAt) : null;
                if (parsed && !Number.isNaN(parsed.getTime())) return parsed.toLocaleString();
                return (Number(song.playCount) || 0) > 0 ? 'Date unavailable' : 'Not played yet';
              })()}
            </dd>
          </div>
          <div><dt>Play count</dt><dd>{Number.isFinite(song.playCount) ? song.playCount : '—'}</dd></div>
        </dl>
        </>}
      </section>
    </div>
  );
}
