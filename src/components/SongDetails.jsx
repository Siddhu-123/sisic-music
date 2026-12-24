import { Fragment, useEffect, useMemo, useState } from 'react';
import { ExternalLink, Play } from 'lucide-react';
import { songLinkProps } from './songActions.js';
import { displayTrackTitle } from '../services/titleClean.js';
import { fetchDiscover, matchLibrary, toSong } from '../services/discover.js';
import { albumFacts, fileFacts, formatLength, listeningFacts, mergeKnown, recordingFacts, soundFacts } from '../services/songFacts.js';

const lookUp = song => fetchDiscover('details', {
  title: displayTrackTitle(song.track || ''), artist: song.artist || '', album: song.album || '',
  about: [song.sourceTitle, song.sourceUploader, song.filename].filter(Boolean).join(' ').slice(0, 300), seconds: Math.round(Number(song.sourceDuration || song.durationSeconds) || 0),
});

/** Catalogue facts for a song. `state`: loading, found, missing or failed. */
function useCatalogue(song) {
  const [answer, setAnswer] = useState({});
  const [attempt, setAttempt] = useState(0);
  const key = song.songKey || song.track;
  useEffect(() => {
    let active = true;
    const save = next => { if (active) setAnswer(previous => ({ ...(previous.key === key ? previous : {}), key, ...next })); };
    save({ state: 'loading' });
    lookUp(song).then(found => {
      save(found.found ? { state: 'found', ...found } : { state: 'missing' });
      // Credits come from a slow, often busy source, so they join when they arrive and are left out when they don't.
      if (found.track?.isrc) return fetchDiscover('credits', { isrc: found.track.isrc }).then(save);
      return undefined;
    }).catch(() => { if (active) setAnswer(previous => (previous.state === 'found' && previous.key === key ? previous : { key, state: 'failed' })); });
    return () => { active = false; };
    // The song object is rebuilt on every library change; its key says when it is another song.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, attempt]);
  return [answer.key === key ? answer : { state: 'loading' }, () => setAttempt(count => count + 1)];
}

function Facts({ title, rows, children }) {
  if (!rows.length && !children) return null;
  return (
    <section className="song-details__group">
      <h3>{title}</h3>
      {rows.length > 0 && <dl className="facts">{rows.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>}
      {children}
    </section>
  );
}

const Outside = ({ href, children }) => <a className="song-details__outside" href={href} target="_blank" rel="noreferrer">{children} <ExternalLink size={14} aria-hidden="true" /></a>;

/** Everything known about a song and its album, shared by Song info and the open player. */
export function SongDetails({ song: shown, seconds = 0, library = [], songsByKey, extraFileRows = [], onPlay, onGoToArtist, onGoToAlbum, onGoToGenre }) {
  // Plays live in this browser's copy; tempo, key and loudness only in Drive's; the queue holds a slim one.
  const song = useMemo(() => mergeKnown(songsByKey?.get(shown.songKey), shown, library.find(item => item.songKey === shown.songKey)), [library, shown, songsByKey]);
  const [{ state, album, track, credits = [], works = [], link }, retry] = useCatalogue(song);
  const genres = song.styles?.length ? song.styles : [song.genre].filter(Boolean);
  const tracks = useMemo(() => {
    if (!album?.tracks?.length) return [];
    const matched = matchLibrary(album.tracks.map(item => toSong({ track: item.title, artist: item.artist, album: album.title, seconds: item.seconds })), library);
    return album.tracks.map((item, index) => ({ ...item, own: item.current ? null : matched[index].driveFileId ? matched[index] : null }));
  }, [album, library]);
  const links = [
    ['Artist', song.artist && <a {...songLinkProps('artist', song, onGoToArtist)}>{song.artist}</a>],
    ['Album', (song.album || album?.title) && (song.album ? <a {...songLinkProps('album', song, onGoToAlbum)}>{song.album}</a> : album.title)],
  ].filter(([, value]) => value);
  const genreRow = genres.length ? [['Genre', genres.map((genre, index) => <Fragment key={genre}>{index > 0 && ', '}<a {...songLinkProps('genre', { ...song, genre }, () => onGoToGenre?.({ ...song, genre }))}>{genre}</a></Fragment>)]] : [];
  return (
    <div className="song-details">
      <Facts title="Album" rows={[...links, ...albumFacts(album)]}>
        {state === 'loading' && <p className="song-details__note" role="status">Looking up the album…</p>}
        {state === 'missing' && <p className="song-details__note">The music catalogues don’t list this song.</p>}
        {state === 'failed' && <p className="song-details__note" role="status">The album could not be looked up. <button type="button" onClick={retry}>Try again</button></p>}
      </Facts>
      {tracks.length > 1 && (
        <section className="song-details__group">
          <h3>Songs on this album</h3>
          <ol className="album-tracks">
            {tracks.map((item, index) => {
              const inside = <><span>{index + 1}</span><span className="album-tracks__name"><strong>{displayTrackTitle(item.title)}</strong><small>{item.artist}{item.explicit ? ' · Explicit' : ''}</small></span>{item.own && <Play size={14} fill="currentColor" aria-hidden="true" />}<span>{formatLength(item.seconds)}</span></>;
              return <li key={`${index}:${item.title}`} className={item.current ? 'is-current' : item.own ? '' : 'is-missing'} aria-current={item.current || undefined}>{item.own && onPlay ? <button type="button" onClick={() => onPlay(item.own)} aria-label={`Play ${displayTrackTitle(item.title)}`}>{inside}</button> : <div>{inside}</div>}</li>;
            })}
          </ol>
          {tracks.some(item => !item.own && !item.current) && <p className="song-details__note">Grey songs are not in your library.</p>}
        </section>
      )}
      <Facts title="Recording" rows={recordingFacts(song, track, seconds)} />
      <Facts title="Credits" rows={[...credits.map(([role, names]) => [role, names.join(', ')]), ...(works.length ? [['Composition', works.join(', ')]] : [])]} />
      <Facts title="Sound" rows={[...genreRow, ...soundFacts(song, track)]} />
      <Facts title="File" rows={[...fileFacts(song), ...(song.sourceUrl && /^https:/.test(song.sourceUrl) ? [['Source', <Outside key="source" href={song.sourceUrl}>Open</Outside>]] : []), ...extraFileRows]} />
      <Facts title="Your listening" rows={listeningFacts(song)} />
      {album && <p className="song-details__note song-details__sources">More at {album.link && <Outside href={album.link}>Deezer</Outside>} {album.appleLink && <Outside href={album.appleLink}>Apple Music</Outside>} {link && <Outside href={link}>MusicBrainz</Outside>}</p>}
    </div>
  );
}
