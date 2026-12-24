// Plain-language facts for the details view: [label, value] rows, with unknown ones left out.
const FORMATS = { 'audio/mpeg': 'MP3', 'audio/mp3': 'MP3', 'audio/mp4': 'AAC (M4A)', 'audio/x-m4a': 'AAC (M4A)', 'audio/aac': 'AAC', 'audio/flac': 'FLAC', 'audio/ogg': 'Ogg', 'audio/opus': 'Opus', 'audio/webm': 'WebM' };

export function formatBytes(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value <= 0) return '';
  if (value < 1024 * 1024) return `${Math.max(1, Math.round(value / 1024))} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

const number = value => Number(value).toLocaleString();
const positive = value => Number.isFinite(Number(value)) && Number(value) > 0;
const known = rows => rows.filter(([, value]) => (Array.isArray(value) ? value.length : value !== '' && value !== null && value !== undefined && value !== false));

export function formatLength(seconds) {
  if (!positive(seconds)) return '';
  const whole = Math.round(Number(seconds));
  const [hours, minutes, rest] = [Math.floor(whole / 3600), Math.floor((whole % 3600) / 60), String(whole % 60).padStart(2, '0')];
  return hours ? `${hours}:${String(minutes).padStart(2, '0')}:${rest}` : `${minutes}:${rest}`;
}

/** "2021-12-06" and timestamps as "6 Dec 2021"; a bare year or odd text stays as it is. */
export function formatDate(value) {
  if (!value) return '';
  if (/^\d{4}$/.test(String(value))) return String(value);
  const day = /^\d{4}-\d{2}-\d{2}$/.test(String(value));
  const date = new Date(day ? `${value}T00:00:00Z` : value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleDateString(undefined, { dateStyle: 'medium', ...(day ? { timeZone: 'UTC' } : {}) });
}

const isKnown = value => (Array.isArray(value) ? value.length > 0 : value !== null && value !== undefined && value !== '');

/** One song from several copies of it: for every field the first copy that knows it wins, so an empty value never hides a real one. */
export function mergeKnown(...copies) {
  const merged = {};
  for (const copy of copies) for (const [key, value] of Object.entries(copy || {})) if (!isKnown(merged[key])) merged[key] = value;
  return merged;
}

const from = (article, label) => Object.entries(article?.facts || {}).find(([name]) => label.test(name))?.[1] || '';

/** Who made the song and when: Wikipedia first, then the music catalogues. */
export function songStoryFacts(song = {}, story = {}, track = null, album = null) {
  const page = story.song;
  const credit = label => from(page, label) || from(story.album, label);
  return known([
    ['Performed by', track?.artists?.length > 1 && track.artists.join(', ')],
    ['Released', from(page, /^released/) || formatDate(track?.released || album?.released || song.releaseDate || song.year)],
    ['Film', story.film?.title.replace(/\s*\(.*$/, '')],
    ['Composer', from(page, /^composer/) || from(story.film, /^music by/)],
    ['Lyrics', from(page, /^lyricist/)],
    ['Songwriters', from(page, /^songwriter/)],
    ['Producer', credit(/^producer/)],
    ['Label', credit(/^label/) || album?.label],
    ['Recorded', credit(/^recorded/)],
    ['Studio', credit(/^studio/)],
    ['Language', from(page, /^language/) || song.language],
  ]);
}

export function artistFacts(artist) {
  return known([
    ['Known as', artist?.description],
    ['Birth name', from(artist, /^birth name/)],
    ['Also called', from(artist, /^(?:also known as|other names)/)],
    ['Born', from(artist, /^born/)],
    ['Died', from(artist, /^died/)],
    ['From', from(artist, /^origin/)],
    ['Members', from(artist, /^members/)],
    ['Past members', from(artist, /^past members/)],
    ['Work', from(artist, /^occupation/)],
    ['Years active', from(artist, /^years active/)],
    ['Genres', from(artist, /^genre/)],
    ['Instruments', from(artist, /^instrument/)],
    ['Labels', from(artist, /^label/)],
  ]);
}

export function filmFacts(film) {
  return known([
    ['Director', from(film, /^directed by/)],
    ['Starring', from(film, /^starring/)],
    ['Written by', from(film, /^(?:written by|screenplay by|story by)/)],
    ['Producer', from(film, /^produced by/)],
    ['Music', from(film, /^music by/)],
    ['In cinemas', from(film, /^release date/)],
    ['Country', from(film, /^countr/)],
    ['Language', from(film, /^language/)],
    ['Budget', from(film, /^budget/)],
    ['Box office', from(film, /^box office/)],
  ]);
}

/** What the public catalogues say about the album: [label, value] rows, unknown ones left out. */
export function albumFacts(album) {
  if (!album) return [];
  return known([
    ['Album artist', album.artist],
    ['Credited artists', album.artists?.filter(name => name !== album.artist).join(', ')],
    ['Type', { album: 'Album', single: 'Single', ep: 'EP', compile: 'Compilation' }[album.type] || album.type],
    ['Released', formatDate(album.released)],
    ['Label', album.label],
    ['Copyright', album.copyright],
    ['Catalogue genre', album.genres?.join(', ')],
    ['Tracks', album.count && `${album.count}${positive(album.seconds) ? `, ${formatLength(album.seconds)} in all` : ''}`],
    ['Barcode (UPC)', album.upc],
    ['Explicit', album.explicit && 'Yes'],
    ['Fans on Deezer', positive(album.fans) && number(album.fans)],
  ]);
}

export function recordingFacts(song = {}, track = null, seconds = 0) {
  return known([
    ['Length', formatLength(seconds || song.sourceDuration || song.durationSeconds || track?.seconds)],
    ['Track number', track?.number && `${track.number}${track.disc > 1 ? `, disc ${track.disc}` : ''}`],
    ['Released', formatDate(track?.released || song.releaseDate || song.year)],
    ['ISRC', track?.isrc],
    ['Explicit', track && (track.explicit ? 'Yes' : 'No')],
    ['Popularity on Deezer', positive(track?.rank) && `${number(track.rank)} of 1,000,000`],
    ['Available in', positive(track?.countries) && `${track.countries} countries`],
  ]);
}

export function soundFacts(song = {}, track = null) {
  const list = value => (Array.isArray(value) ? value.join(', ') : value);
  return known([
    ['Feel', list(song.feel)],
    ['Language', song.language],
    ['Tempo', positive(song.bpm) && `${Math.round(song.bpm)} BPM`],
    ['Tempo in the catalogue', positive(track?.bpm) && Math.round(track.bpm) !== Math.round(song.bpm) && `${Math.round(track.bpm)} BPM`],
    ['Key', song.musicalKey],
    ['Key certainty', song.musicalKey && positive(song.keyConfidence) && `${Math.round(song.keyConfidence * 100)}%`],
    ['Energy', Number.isFinite(song.energy) && `${Math.round(song.energy * 100)} of 100`],
    ['Loudness', Number.isFinite(song.loudnessLufs) && `${song.loudnessLufs.toFixed(1)} LUFS`],
    ['Beats per bar', positive(song.djRhythm?.barBeats) && song.djRhythm.barBeats],
    ['Beats counted', positive(song.djRhythm?.beatCount) && number(song.djRhythm.beatCount)],
  ]);
}

export function fileFacts(song = {}) {
  const seconds = Number(song.sourceDuration);
  const bytes = Number(song.size);
  return known([
    ['File', [FORMATS[String(song.mimeType || '').toLowerCase()] || '', formatBytes(song.size)].filter(Boolean).join(' · ')],
    ['Bitrate', positive(seconds) && positive(bytes) && `about ${Math.round((bytes * 8) / seconds / 1000)} kbps`],
    ['Name in Drive', song.filename || song.driveFileId || 'Not in Drive yet'],
    ['Changed in Drive', formatDate(song.modifiedTime)],
    ['Added', formatDate(song.dateCreated || song.dateAdded)],
    ['Taken from', song.sourceTitle],
    ['Uploaded by', song.sourceUploader],
    ['Chosen by', song.sourceSelectionMode && (/manual|user/i.test(song.sourceSelectionMode) ? 'You' : 'Automatic match')],
  ]);
}

export function listeningFacts(song = {}) {
  const last = song.lastPlayedAt ? new Date(song.lastPlayedAt) : null;
  return known([
    ['Plays', Number.isFinite(song.playCount) ? number(song.playCount) : 'Not counted'],
    ['Last played', last && !Number.isNaN(last.getTime())
      ? last.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
      : (Number(song.playCount) || 0) > 0 ? 'Date unavailable' : 'Not played yet'],
  ]);
}
