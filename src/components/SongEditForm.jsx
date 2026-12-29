import { useState } from 'react';

const FIELDS = ['artist', 'track', 'album', 'genre', 'releaseDate', 'description', 'lyrics'];
// The form opens under the buttons, often below the fold.
const showEditForm = form => form?.scrollIntoView({ block: 'nearest' });

/** The song's own details, saved to Drive. */
export function SongEditForm({ song, onSave, onDone }) {
  const [opened] = useState(() => Object.fromEntries(FIELDS.map(field => [field, song[field] || ''])));
  const [form, setForm] = useState(opened);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState('');
  const bind = field => ({ value: form[field], onChange: event => setForm(previous => ({ ...previous, [field]: event.target.value })) });
  const save = async () => {
    setSaving(true); setFailure('');
    try {
      // Only what was changed here: another device may have changed the rest since.
      const changed = Object.fromEntries(FIELDS.filter(field => form[field].trim() !== opened[field].trim()).map(field => [field, form[field]]));
      if (Object.keys(changed).length) await onSave?.(song, changed);
      onDone();
    } catch (error) {
      setFailure(`Not saved. ${error.message || 'Try again.'}`);
    } finally {
      setSaving(false);
    }
  };
  return (
    <div className="song-info-panel__edit-form" ref={showEditForm}>
      <div className="song-info-panel__edit-grid">
        <label>Artist<input {...bind('artist')} /></label>
        <label>Title<input {...bind('track')} /></label>
        <label>Album<input {...bind('album')} /></label>
        <label>Genre<input {...bind('genre')} /></label>
        <label>Release date<input {...bind('releaseDate')} placeholder="YYYY-MM-DD" /></label>
      </div>
      <label>Description<textarea rows="3" {...bind('description')} /></label>
      <label>Lyrics<textarea rows="7" {...bind('lyrics')} /></label>
      {failure && <p role="alert">{failure}</p>}
      <button type="button" className="btn-primary song-info-panel__save" onClick={save} disabled={saving || !form.artist.trim() || !form.track.trim()}>
        {saving ? 'Saving…' : 'Save details to Drive'}
      </button>
    </div>
  );
}
