import { Fragment, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { AsyncArtworkImage } from './AsyncArtworkImage.jsx';
import { useCoverPrint } from '../hooks/useCoverColour.js';
import { useCatalogue, useStory } from '../hooks/useSongStory.js';
import { barcode } from '../services/barcode.js';
import { useBestPartStart } from '../services/bestPart.js';
import { readGroovePicture } from '../services/groovePictures.js';
import { linerNotes } from '../services/linerNotes.js';
import { discSpot, grooveRing, PAGE, spineType, wrapAround } from '../services/sleevePrint.js';
import { formatDate, formatLength } from '../services/songFacts.js';
import { displayTrackTitle } from '../services/titleClean.js';

const LARGE = { disc: 62, type: 3.5 }, SMALL = { disc: 35, type: 1.7 }; // hundredths of the cover's width
const STEPS = 24, ROOMY = 19; // from large to small; down to ROOMY a fact gets a line of its own
const SPARE = 24; // notes tried in the space that is left
const LEAST_TYPE = 8.6; // px: smaller print than this cannot be read on a phone
const RIGHT = PAGE.column + PAGE.gap;

const hide = (note, hidden) => { if (note.hidden !== hidden) note.hidden = hidden; };
/**
 * Sets the small print: with much to say the record on the page gets smaller, then the type; what still does not fit is left
 * out from the least needed up. The text runs down the left column and on into the right one, around the record.
 */
function typeset(page, key) {
  const [disc, ...columns] = page.children, unit = page.clientWidth / PAGE.wide;
  if (!unit) return;
  const smallest = Math.max(SMALL.type, LEAST_TYPE / unit), room = PAGE.tall * unit;
  const [left, right] = columns.map(column => [...column.children].slice(1)); // after the outline it runs around
  const heads = left.map(note => 'head' in note.dataset);
  const needed = left.map((note, index) => index).filter(index => !heads[index]).sort((a, b) => left[a].dataset.rank - left[b].dataset.rank || a - b);
  let printed = [];
  const keep = kept => {
    printed = left.map((note, index) => kept.includes(index));
    // A heading stands while anything under it does.
    for (let index = left.length - 1, under = false; index >= 0; index -= 1) { if (heads[index]) { printed[index] = under; under = false; } else under ||= printed[index]; }
  };
  let shown = 0; // where the text last went over to the right column: the next setting is near it
  const show = split => {
    shown = split;
    let from = split;
    while (from > 0 && from < left.length && (heads[from - 1] || !printed[from - 1])) from -= 1; // nor does it end a column
    left.forEach((note, index) => { hide(note, index >= from || !printed[index]); });
    right.forEach((note, index) => { hide(note, index < from || !printed[index]); });
  };
  const fits = (notes, limit) => { const last = notes.findLast(note => !note.hidden); return !last || last.offsetTop + last.offsetHeight <= limit + 1; };
  /** The most, from `low` to `high`, for which `test` holds; `low` when none does. */
  const most = (low, high, test) => {
    while (low < high) { const middle = Math.ceil((low + high) / 2); if (test(middle)) low = middle; else high = middle - 1; }
    return low;
  };
  /** Fills the left column down to `limit`; true when the right one can take the rest. */
  const fill = limit => {
    const holds = split => { show(split); return fits(left, limit); };
    let [low, high, reach] = [0, left.length, 2];
    if (holds(shown)) { for (low = shown; low + reach < high; low += reach, reach *= 2) if (!holds(low + reach)) { high = low + reach - 1; break; } }
    else { for (high = shown - 1; high - reach > 0; high -= reach, reach *= 2) if (holds(high - reach)) { low = high - reach; break; } }
    show(most(low, Math.max(low, high), holds));
    return fits(right, limit);
  };
  /** `step` 0 is the largest record and type, STEPS the smallest. */
  const set = step => {
    const much = step / STEPS, { x, y, d } = discSpot(key, LARGE.disc + ((SMALL.disc - LARGE.disc) * Math.min(1, much * 1.35)));
    page.style.setProperty('--type', (LARGE.type + ((smallest - LARGE.type) * much)).toFixed(3));
    disc.style.cssText = `--tilt: ${x < d * 0.4 ? 42 : x > PAGE.wide - (d * 0.4) ? -42 : 0}deg; width: ${d}cqw; left: ${x - (d / 2)}cqw; top: ${y - (d / 2)}cqw`;
    columns.forEach((column, index) => {
      const wrap = wrapAround({ x, y, d }, index ? RIGHT : 0);
      column.firstChild.style.cssText = wrap ? `float: ${wrap.side}; shape-outside: polygon(${wrap.points.map(([across, down]) => `${across.toFixed(2)}cqw ${down.toFixed(2)}cqw`).join(', ')})` : 'display: none';
    });
    return fill(room);
  };
  /** The largest setting down to `to` that holds everything; false when none does. */
  const largest = to => {
    if (!set(to)) return false;
    const step = to - most(0, to, larger => set(to - larger));
    set(step);
    return true;
  };
  keep(needed);
  // One fact to a line while there is room for that, all of it run together when there is not.
  page.classList.add('is-roomy');
  if (!largest(ROOMY)) {
    page.classList.remove('is-roomy');
    if (!largest(STEPS)) {
      const holds = notes => { keep(notes); return fill(room); };
      const count = most(1, needed.length, tried => holds(needed.slice(0, tried)));
      let kept = needed.slice(0, count);
      // Where the next one is too long, a shorter one after it may still find room.
      for (const note of needed.slice(count + 1, count + 1 + SPARE)) if (holds([...kept, note])) kept = [...kept, note];
      holds(kept);
    }
  }
  // Both columns end at about the same height.
  fill(room - most(0, Math.floor(room), less => fill(room - less)));
}

const Notes = ({ groups }) => groups.map(({ title, notes }, at) => (
  <Fragment key={at}>
    {(title || at > 0) && <b className="print__head" data-head="" data-rank={Math.min(...notes.map(note => note.rank))}>{title}</b>}
    {notes.map((note, index) => (
      <span key={index} data-rank={note.rank}>
        {note.number ? <span className={note.current ? 'is-current' : undefined}><i>{note.number}</i>{'\u00a0'}{note.text} <small>{note.time}</small></span> : <>{note.label && <b>{note.label}</b>} {note.text}</>}{' '}
      </span>
    ))}
  </Fragment>
));

/** The back of a record's cover, printed in the colours of the front: the song's name on the spine, the record itself, and everything known about the song in small print around it. */
export function BackCover({ song }) {
  const pageRef = useRef(null);
  const [catalogue] = useCatalogue(song);
  const { album, track, credits, works, state } = catalogue;
  const story = useStory(song, catalogue);
  const print = useCoverPrint(song);
  const seconds = song.sourceDuration || song.durationSeconds || track?.seconds;
  const bestPart = useBestPartStart(song, seconds);
  // The library's own facts stand there at once; the rest is printed in one go when all of it has been found.
  const told = state === 'failed' || story.done || story.failed;
  // Compared by what it says: the song is a new object every time the library changes, and setting the print takes a moment.
  const said = JSON.stringify(linerNotes(told ? { song, track, album, credits, works, story, bestPart } : { song, bestPart }));
  const groups = useMemo(() => JSON.parse(said), [said]);
  const title = displayTrackTitle(song.track), from = [song.artist, song.album || album?.title].filter(text => text && text !== title);
  const year = String(track?.released || album?.released || song.releaseDate || song.year || '').slice(0, 4);
  const code = barcode(album?.upc);
  const key = song.songKey || title;

  useLayoutEffect(() => {
    const page = pageRef.current;
    typeset(page, key);
    const settled = requestAnimationFrame(() => page.classList.add('is-set'));
    let wide = page.clientWidth;
    const watch = new ResizeObserver(() => { if (page.clientWidth !== wide) { wide = page.clientWidth; typeset(page, key); } });
    watch.observe(page);
    return () => { cancelAnimationFrame(settled); watch.disconnect(); };
  }, [groups, key]);

  return (
    <div className={`turnover__back${print.dark ? ' is-dark' : ''}`} style={{ '--paper': print.paper, '--ink': print.ink, '--mark': print.mark }}>
      <h2 id="sleeve-back-title" className="print__spine" style={{ '--size': spineType(title, from.join('   ')) }}>
        <span>{title}</span>{from.map(text => <small key={text}>{text}</small>)}
      </h2>
      <div ref={pageRef} className="print__page">
        <Disc key={song.driveFileId} song={song} seconds={seconds} />
        {[0, 1].map(column => <div key={`${column}:${said.length}`} className="print__column"><div className="print__outline" /><Notes groups={groups} /></div>)}
      </div>
      <footer className="print__foot">
        <div>{[album?.copyright || [album?.label, year].filter(Boolean).join(' '), track?.isrc && `ISRC ${track.isrc}`].filter(Boolean).map(line => <p key={line}>{line}</p>)}</div>
        <Stamp song={song} />
        {code && <Barcode {...code} />}
      </footer>
    </div>
  );
}

/** The record as it was cut: the song's loudness once around, from twelve o'clock, with the front of the cover as its label. */
function Disc({ song, seconds }) {
  const id = useId();
  const [ring, setRing] = useState('');
  useEffect(() => {
    let active = true;
    readGroovePicture(song.driveFileId).then(picture => { if (active) setRing(grooveRing(picture)); }).catch(() => {});
    return () => { active = false; };
  }, [song.driveFileId]);
  const words = [formatLength(seconds), song.bpm > 0 && `${Math.round(song.bpm)} BPM`, song.musicalKey, ...[song.feel].flat()].filter(Boolean);
  return (
    <div className="print__disc" aria-hidden="true">
      <div className="print__picture"><AsyncArtworkImage song={song} size={500} alt="" priority /></div>
      <svg viewBox="0 0 200 200">
        <path className="print__disc-body" fillRule="evenodd" d="M100 0a100 100 0 1 0 .01 0ZM100 58a42 42 0 1 1-.01 0Z" />
        {ring ? <path className="print__disc-groove" d={ring} /> : [66, 73, 80, 87, 94].map(r => <circle key={r} className="print__disc-groove" cx="100" cy="100" r={r} />)}
        <path id={id} d="M100 151a51 51 0 1 1 .01 0" fill="none" />
        <text className="print__disc-words"><textPath href={`#${id}`} startOffset="50%" textAnchor="middle">{words.join('  ·  ')}</textPath></text>
        <circle className="print__disc-hole" cx="100" cy="100" r="3" />
      </svg>
    </div>
  );
}

/** The library's own stamp: how often it was played here, and when last. */
function Stamp({ song }) {
  const last = formatDate(song.lastPlayedAt), added = formatDate(song.dateCreated || song.dateAdded), plays = Number(song.playCount) || 0;
  if (!plays && !added) return null;
  return (
    <p className="print__stamp">
      <strong>{plays ? `Played ${plays === 1 ? 'once' : `${plays} times`}` : 'My library'}</strong>
      {plays > 0 && last && <span>Last {last}</span>}{added && <span>Added {added}</span>}
    </p>
  );
}

/** The record's real barcode. The guard bars run down between the digits, as they are printed. */
function Barcode({ digits, bars }) {
  const long = index => index < 3 || index > 91 || (index > 44 && index < 50);
  return (
    <svg className="print__barcode" viewBox="0 0 107 62" role="img" aria-label={`Barcode ${digits}`}>
      {[...bars].map((bar, index) => bar === '1' && <rect key={index} x={9 + index} y="0" width="1.03" height={long(index) ? 58 : 52} />)}
      <text x="0" y="61">{digits[0]}</text>
      <text x="13" y="61" textLength="40">{digits.slice(1, 7)}</text>
      <text x="60" y="61" textLength="40">{digits.slice(7)}</text>
    </svg>
  );
}
