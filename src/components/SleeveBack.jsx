import { Fragment, useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ExternalLink, Plus, X } from 'lucide-react';
import { AsyncArtworkImage } from './AsyncArtworkImage.jsx';
import { SongEditForm } from './SongEditForm.jsx';
import { songLinkProps } from './songActions.js';
import { useDialogFocus } from '../hooks/useDialogFocus.js';
import { useOfflineSong } from '../hooks/useOfflineSong.js';
import { useCatalogue, useStory } from '../hooks/useSongStory.js';
import { barcode } from '../services/barcode.js';
import { matchLibrary, toSong } from '../services/discover.js';
import { artistFacts, fileFacts, filmFacts, formatLength, listeningFacts, mergeKnown, recordingFacts, songStoryFacts, soundFacts } from '../services/songFacts.js';
import { displayTrackTitle } from '../services/titleClean.js';

const TURN_MS = 620;
const plainName = title => String(title || '').replace(/\s*\(.*$/, '');
const PRESSABLE = 'a, button, input, textarea, label, summary';

/**
 * The back of the sleeve: the cover comes off the wall, turns over and fills the screen, printed like the back of an
 * old record. Everything on it is about the song; what the open player already does has no button here.
 * `sleeveRef` is the cover it turns from and back into.
 */
export function SleeveBack({ song: shown, sleeveRef, onClose, library = [], songsByKey, onPlay, onSave, onMarkDuplicate, onGoToArtist, onGoToAlbum, onGoToGenre }) {
  const song = useMemo(() => mergeKnown(songsByKey?.get(shown.songKey), shown, library.find(item => item.songKey === shown.songKey)), [library, shown, songsByKey]);
  const cardRef = useRef(null);
  const [turned, setTurned] = useState(false); // the front is taken away once it faces the wall
  const leavingRef = useRef(false);

  // From the cover's own place and size, over its right edge, to the middle of the screen.
  const path = useCallback(() => {
    const from = sleeveRef.current?.getBoundingClientRect(), card = cardRef.current, to = card?.getBoundingClientRect();
    if (!from?.width || !to?.width || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return null;
    const across = from.left + (from.width / 2) - to.left - (to.width / 2), down = from.top + (from.height / 2) - to.top - (to.height / 2);
    return [
      { transform: `translate(${across}px, ${down}px) rotateY(-180deg) scale(${from.width / to.width}, ${from.height / to.height})` },
      { transform: 'translate(0, 0) rotateY(0deg) scale(1, 1)' },
    ];
  }, [sleeveRef]);
  useLayoutEffect(() => {
    const frames = path();
    const turn = cardRef.current.animate(frames || [], { duration: frames ? TURN_MS : 1, easing: 'cubic-bezier(.3,.05,.15,1)' });
    turn.onfinish = () => setTurned(true);
    return () => turn.cancel();
  }, [path]);
  const close = useCallback(() => {
    if (leavingRef.current) return;
    leavingRef.current = true;
    const card = cardRef.current;
    setTurned(false);
    card.parentElement.classList.add('is-leaving');
    requestAnimationFrame(() => {
      const frames = path();
      if (!frames) { onClose(); return; }
      card.animate(frames.reverse(), { duration: TURN_MS * 0.8, easing: 'cubic-bezier(.5,0,.3,1)', fill: 'forwards' }).onfinish = onClose;
    });
  }, [onClose, path]);
  const dialogRef = useDialogFocus(true, close);

  const turnBack = event => { if (!event.target.closest(PRESSABLE) && !event.currentTarget.querySelector('.song-info-panel__edit-form') && !String(window.getSelection())) close(); };

  return (
    <div ref={dialogRef} className={`turnover${turned ? ' is-turned' : ''}`} role="dialog" aria-modal="true" aria-labelledby="sleeve-back-title" tabIndex={-1}>
      <button type="button" className="turnover__shade" onClick={close} aria-label="Turn the cover back" tabIndex={-1} />
      <div ref={cardRef} className="turnover__card">
        {!turned && <div className="turnover__front" aria-hidden="true"><AsyncArtworkImage song={shown} size={500} alt="" priority /></div>}
        <div className="turnover__back" onClick={turnBack}>
          <div className="spine">
            <button type="button" data-dialog-autofocus className="spine__close" onClick={close} aria-label="Turn the cover back" title="Turn the cover back"><X size={20} /></button>
            <span className="spine__name" aria-hidden="true"><strong>{displayTrackTitle(song.track)}</strong> {song.artist}</span>
          </div>
          <SleeveNotes song={song} library={library} onPlay={onPlay} onSave={onSave} onMarkDuplicate={onMarkDuplicate} onGoToArtist={onGoToArtist} onGoToAlbum={onGoToAlbum} onGoToGenre={onGoToGenre} />
        </div>
      </div>
    </div>
  );
}

const Outside = ({ href, children }) => <a className="notes__outside" href={href} target="_blank" rel="noreferrer">{children}<ExternalLink size={12} aria-hidden="true" /></a>;

function Table({ rows }) {
  return rows.length > 0 && <dl className="notes__table">{rows.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>;
}

function Section({ title, rows = [], page, children }) {
  if (!rows.length && !page?.intro && !children) return null;
  return (
    <section className="notes__section">
      <h3>{title}</h3>
      {page?.intro && <p className="notes__text">{page.intro} <Outside href={page.link}>Wikipedia</Outside></p>}
      <Table rows={rows} />
      {children}
    </section>
  );
}

function SleeveNotes({ song, library, onPlay, onSave, onMarkDuplicate, onGoToArtist, onGoToAlbum, onGoToGenre }) {
  const [catalogue, retry] = useCatalogue(song);
  const { state, album, track, credits = [], works = [], link } = catalogue;
  const story = useStory(song, catalogue);
  const [editing, setEditing] = useState(false);
  const offline = useOfflineSong(song);
  const genres = song.styles?.length ? song.styles : [song.genre].filter(Boolean);
  const year = String(track?.released || album?.released || song.releaseDate || song.year || '').slice(0, 4);
  const title = displayTrackTitle(song.track);

  const sound = soundFacts(song, track), recording = recordingFacts(song, track);
  const pick = (rows, ...labels) => rows.filter(([label]) => labels.includes(label));
  // The song's own table. A name given twice, by Wikipedia and by the credits, is printed once.
  const facts = [
    ...songStoryFacts(song, story, track, album),
    ...credits.map(([role, names]) => [role, names.join(', ')]),
    ...(works.length ? [['Composition', works.join(', ')]] : []),
    ...(genres.length ? [['Genre', genres.map((genre, index) => <Fragment key={genre}>{index > 0 && ', '}<a {...songLinkProps('genre', { ...song, genre }, () => onGoToGenre?.({ ...song, genre }))}>{genre}</a></Fragment>)]] : []),
    ...pick(recording, 'Length'), ...pick(sound, 'Tempo', 'Key'),
  ].filter(([label], index, all) => all.findIndex(([other]) => other === label) === index);
  const awards = [...(story.awards || []), ...(story.artistAwards || []).map(award => ({ ...award, won: true }))];
  const others = (story.others || []).map(person => [plainName(person.name), <Outside key={person.name} href={person.link}>{person.description}</Outside>]);
  const tracks = useMemo(() => {
    if (!(album?.tracks?.length > 1)) return [];
    const matched = matchLibrary(album.tracks.map(item => toSong({ track: item.title, artist: item.artist, album: album.title, seconds: item.seconds })), library);
    return album.tracks.map((item, index) => ({ ...item, own: item.current || !matched[index].driveFileId ? null : matched[index] }));
  }, [album, library]);
  const code = barcode(album?.upc);
  const print = [album?.copyright, [album?.label, year].filter(Boolean).join(' '), track?.isrc && `ISRC ${track.isrc}`].filter(Boolean);

  return (
    <article className="notes">
      <header className="notes__masthead">
        <a {...songLinkProps('artist', song, onGoToArtist)}>{song.artist}</a>
        {song.album ? <a {...songLinkProps('album', song, onGoToAlbum)}>{song.album}</a> : <span>{album?.title}</span>}
      </header>
      <h2 id="sleeve-back-title" className="notes__title" style={{ '--letters': Math.max(9, ...title.split(/\s+/).map(word => word.length)), '--size': title.length > 34 ? 0.72 : title.length > 18 ? 0.86 : 1 }}>{title}</h2>

      <div className="notes__flow">
        <section className="notes__section notes__section--facts">
          <Table rows={facts} />
          {!story.done && !story.failed && <p className="notes__small" role="status">Looking up the story…</p>}
          {story.failed && <p className="notes__small" role="status">Wikipedia could not be reached.</p>}
          {state === 'failed' && <p className="notes__small" role="status">The music catalogues could not be reached. <button type="button" onClick={retry}>Try again</button></p>}
        </section>
        <Section title="About the song" page={story.song} />
        {song.description && <Section title="Notes"><p className="notes__text">{song.description}</p></Section>}
        {awards.length > 0 && <Awards awards={awards} />}
        {story.artist && <Section title={plainName(story.artist.title)} page={story.artist} rows={artistFacts(story.artist).filter(([label]) => label !== 'Known as')} />}
        <Section title="Also on this song" rows={others} />
        {story.film && <Section title={`From the film ${plainName(story.film.title)}`} page={story.film} rows={filmFacts(story.film)} />}
        <Section title={album ? `From ${album.title}` : 'Album'} page={story.album} />
        {tracks.length > 0 && <Tracks tracks={tracks} onPlay={onPlay} />}
        <details className="notes__fold">
          <summary>Recording, sound and file<Plus size={16} aria-hidden="true" /></summary>
          <Table rows={[...recording.filter(([label]) => label !== 'Length'), ...sound.filter(([label]) => !['Tempo', 'Key', 'Language'].includes(label)), ...fileFacts(song), ...(/^https:/.test(song.sourceUrl || '') ? [['Source', <Outside key="source" href={song.sourceUrl}>Open</Outside>]] : []), ...listeningFacts(song)]} />
        </details>
      </div>

      {editing && <SongEditForm song={song} onSave={onSave} onDone={() => setEditing(false)} />}
      <div className="notes__tools">
        {song.driveFileId && !song.isDeleted && <button type="button" onClick={offline.toggle} disabled={offline.ui.busy} title={offline.ui.badgeTitle || undefined}>{offline.state.status === 'saving' ? `Saving ${offline.state.progress ?? 0}%` : offline.ui.actionLabel}</button>}
        {onSave && <button type="button" aria-expanded={editing} onClick={() => setEditing(open => !open)}>{editing ? 'Cancel edit' : 'Edit details'}</button>}
        {onMarkDuplicate && <button type="button" onClick={() => onMarkDuplicate(song)}>Mark duplicate</button>}
      </div>
      {offline.state.status === 'failed' && offline.state.error && <p role="alert" className="notes__small">{offline.state.error}</p>}
      <footer className="notes__foot">
        <div className="notes__print">
          {print.map(line => <p key={line}>{line}</p>)}
          {album && <p>{album.link && <Outside href={album.link}>Deezer</Outside>} {album.appleLink && <Outside href={album.appleLink}>Apple Music</Outside>} {link && <Outside href={link}>MusicBrainz</Outside>}</p>}
        </div>
        {code && <Barcode {...code} />}
      </footer>
    </article>
  );
}

function Awards({ awards }) {
  const [all, setAll] = useState(false);
  return (
    <section className="notes__section">
      <h3>Awards</h3>
      <ul className="notes__list">
        {(all ? awards : awards.slice(0, 5)).map(({ award, year, category, who, won }, index) => <li key={index}><div className="notes__row"><span>{category || award}<small>{[category && award, year && !award.includes(year) && year, who].filter(Boolean).join(', ')}</small></span><span>{won === undefined ? '' : won ? 'Won' : 'Nominated'}</span></div></li>)}
      </ul>
      {awards.length > 5 && <button type="button" className="notes__more" onClick={() => setAll(!all)}>{all ? 'Fewer' : `All ${awards.length}`}</button>}
    </section>
  );
}

function Tracks({ tracks, onPlay }) {
  const [all, setAll] = useState(false);
  return (
    <section className="notes__section">
      <h3>On the same record</h3>
      <ol className="notes__list">
        {(all ? tracks : tracks.slice(0, 10)).map((item, index) => {
          const name = displayTrackTitle(item.title), row = <><span>{name}</span><small>{formatLength(item.seconds)}</small><span>{String(index + 1).padStart(2, '0')}</span></>;
          return <li key={`${index}:${item.title}`} className={item.current ? 'is-current' : item.own ? '' : 'is-missing'} aria-current={item.current || undefined}>{item.own && onPlay ? <button type="button" className="notes__row notes__row--track" onClick={() => onPlay(item.own)} aria-label={`Play ${name}`}>{row}</button> : <div className="notes__row notes__row--track">{row}</div>}</li>;
        })}
      </ol>
      {tracks.length > 10 && <button type="button" className="notes__more" onClick={() => setAll(!all)}>{all ? 'Fewer' : `All ${tracks.length}`}</button>}
    </section>
  );
}

/** The record's real barcode. The guard bars run down between the digits, as they are printed. */
function Barcode({ digits, bars }) {
  const long = index => index < 3 || index > 91 || (index > 44 && index < 50);
  return (
    <svg className="notes__barcode" viewBox="0 0 107 62" role="img" aria-label={`Barcode ${digits}`}>
      {[...bars].map((bar, index) => bar === '1' && <rect key={index} x={9 + index} y="0" width="1.03" height={long(index) ? 58 : 52} />)}
      <text x="0" y="61">{digits[0]}</text>
      <text x="13" y="61" textLength="40">{digits.slice(1, 7)}</text>
      <text x="60" y="61" textLength="40">{digits.slice(7)}</text>
    </svg>
  );
}
