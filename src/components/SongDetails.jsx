import { Fragment, useEffect, useMemo, useState } from 'react';
import { ChevronRight, ExternalLink, Play } from 'lucide-react';
import { songLinkProps } from './songActions.js';
import { displayTrackTitle } from '../services/titleClean.js';
import { fetchDiscover, matchLibrary, toSong } from '../services/discover.js';
import { albumFacts, artistFacts, fileFacts, filmFacts, formatLength, listeningFacts, mergeKnown, recordingFacts, songStoryFacts, soundFacts } from '../services/songFacts.js';
import { tellStory } from '../services/songStory.js';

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

const splitNames = artist => (/^unknown artist$/i.test(artist || '') ? [] : String(artist || '').split(/\s*(?:,|&|;|\bfeat\.?\b|\bft\.?\b)\s*/i).filter(Boolean));

/** The real-life story from Wikipedia, asked once the catalogues have given the song's proper names. */
function useStory(song, { state, track, album }) {
  const query = state === 'loading' ? '' : JSON.stringify({
    title: displayTrackTitle(track?.title || song.track || ''), album: song.album || album?.title || '',
    artists: [...new Set([...splitNames(song.artist), ...(track?.artists || [])])].slice(0, 6), year: Number(String(album?.released || track?.released || song.releaseDate || '').slice(0, 4)) || 0,
  });
  const [story, setStory] = useState({});
  useEffect(() => {
    if (!query) return undefined;
    let active = true;
    const show = part => { if (active) setStory({ query, ...part }); };
    tellStory(JSON.parse(query), show).catch(() => { if (active) setStory(previous => ({ ...(previous.query === query ? previous : { query }), failed: true })); });
    return () => { active = false; };
  }, [query]);
  return query && story.query === query ? story : {};
}

function Awards({ title, awards }) {
  const [all, setAll] = useState(false);
  if (!awards?.length) return null;
  return (
    <section className="song-details__group">
      <h3>{title}</h3>
      <ul className="awards">
        {(all ? awards : awards.slice(0, 6)).map(({ award, year, category, who, won }, index) => (
          <li key={index}>
            <span><strong>{category || award}</strong><small>{[category && award, !award.includes(year) && year, who].filter(Boolean).join(' · ')}</small></span>
            {won !== undefined && <span className={won ? 'is-won' : ''}>{won ? 'Won' : 'Nominated'}</span>}
          </li>
        ))}
      </ul>
      {awards.length > 6 && <button type="button" className="song-details__more" onClick={() => setAll(!all)}>{all ? 'Show fewer' : `Show all ${awards.length}`}</button>}
    </section>
  );
}

const Intro = ({ page }) => (page?.intro ? <p className="song-details__intro">{page.intro} <Outside href={page.link}>Wikipedia</Outside></p> : null);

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
  const [catalogue, retry] = useCatalogue(song);
  const { state, album, track, credits = [], works = [], link } = catalogue;
  const story = useStory(song, catalogue);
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
      <Facts title="Song" rows={[...links, ...songStoryFacts(song, story, track, album), ...genreRow]}>
        <Intro page={story.song} />
        {!story.done && !story.failed && <p className="song-details__note" role="status">Looking up the story…</p>}
        {story.done && !story.song && !story.album && !story.film && !story.artist && <p className="song-details__note">Wikipedia has no page about this song or its artist.</p>}
        {story.failed && <p className="song-details__note" role="status">Wikipedia could not be reached.</p>}
      </Facts>
      <Awards key={`song:${song.songKey}`} title="Awards" awards={story.awards} />
      <Facts title={story.artist ? `About ${story.artist.title.replace(/\s*\(.*$/, '')}` : 'About the artist'} rows={artistFacts(story.artist)}><Intro page={story.artist} /></Facts>
      <Awards key={`artist:${song.songKey}`} title={`Awards won by ${(story.artist?.title || '').replace(/\s*\(.*$/, '')}`} awards={story.artistAwards} />
      <Facts title="Also on this song" rows={(story.others || []).map(person => [person.name.replace(/\s*\(.*$/, ''), <Outside key={person.name} href={person.link}>{person.description}</Outside>])} />
      <Facts title="The film" rows={filmFacts(story.film)}><Intro page={story.film} /></Facts>
      <Facts title="Album" rows={albumFacts(album)}>
        <Intro page={story.album} />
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
      <Facts title="Credits" rows={[...credits.map(([role, names]) => [role, names.join(', ')]), ...(works.length ? [['Composition', works.join(', ')]] : [])]} />
      <details className="song-details__technical">
        <summary>Recording, sound and file <ChevronRight size={18} aria-hidden="true" /></summary>
        <Facts title="Recording" rows={recordingFacts(song, track, seconds)} />
        <Facts title="Sound" rows={soundFacts(song, track)} />
        <Facts title="File" rows={[...fileFacts(song), ...(song.sourceUrl && /^https:/.test(song.sourceUrl) ? [['Source', <Outside key="source" href={song.sourceUrl}>Open</Outside>]] : []), ...extraFileRows]} />
        <Facts title="Your listening" rows={listeningFacts(song)} />
      </details>
      {album && <p className="song-details__note song-details__sources">More at {album.link && <Outside href={album.link}>Deezer</Outside>} {album.appleLink && <Outside href={album.appleLink}>Apple Music</Outside>} {link && <Outside href={link}>MusicBrainz</Outside>}</p>}
    </div>
  );
}
