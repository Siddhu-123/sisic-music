import { cleanTrackTitle } from '../services/titleClean.js';
import { songLinkProps } from './songActions.js';
import { useEffect, useState } from 'react';
import { Play, SkipForward, Download, ListMusic, Plus, Trash2, RefreshCw, X, Copy, FolderOpen, Heart, Sparkles } from 'lucide-react';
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
import '../memory-ui.css';
import { songFileFacts } from '../services/songFacts.js';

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
            {offlineUi.badgeText && (
              <span className="tile-face__status" title={offlineUi.badgeTitle}>
                {offlineState.status === 'saving'
                  ? (offlineState.total
                    ? `Saving offline ${offlineState.progress ?? 0}% (${formatOfflineBytes(offlineState.loaded)} / ${formatOfflineBytes(offlineState.total)})`
                    : 'Saving offline…')
                  : offlineState.status === 'saved' && offlineState.bytes > 0
                    ? `Available offline · ${formatOfflineBytes(offlineState.bytes)}`
                    : offlineUi.badgeText}
              </span>
            )}
            <span>{song.filename || song.driveFileId || 'No Drive file linked yet'}</span>
            <span>{song.album ? <a {...songLinkProps('album', song, onGoToAlbum)}>{song.album}</a> : 'Album not available'}</span>
            {offlineSummary && song.driveFileId && !song.isDeleted && (
              <span>
                Offline storage: {formatOfflineBytes(offlineSummary.offlineBytes)}
                {offlineSummary.budget > 0 ? ` / ${formatOfflineBytes(offlineSummary.budget)}` : ''}
                {` (${offlineSummary.songCount} ${offlineSummary.songCount === 1 ? 'track' : 'tracks'})`}
              </span>
            )}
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
          <button type="button" className="panel-action-btn" onClick={() => onReview?.(song)}><RefreshCw size={16} /> Suggest source</button>
          {onMarkDuplicate && <button type="button" className="panel-action-btn panel-action-btn--danger" onClick={() => onMarkDuplicate(song)}><Copy size={16} /> Mark duplicate</button>}
          {onRestoreDuplicate && <button type="button" className="panel-action-btn" onClick={() => onRestoreDuplicate(song)}><FolderOpen size={16} /> Restore to Ready</button>}
          {onDelete && song.driveFileId && <button type="button" className="panel-action-btn panel-action-btn--danger" onClick={() => onDelete(song)}><Trash2 size={16} /> Delete</button>}
        </div>
        {offlineState.status === 'failed' && offlineState.error && <p role="alert">{offlineState.error}</p>}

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
          {songFileFacts(song).map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
        </dl>
        </>}
      </section>
    </div>
  );
}
