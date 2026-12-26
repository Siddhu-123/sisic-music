import { useCallback, useLayoutEffect, useMemo, useRef } from 'react';
import { AsyncArtworkImage } from './AsyncArtworkImage.jsx';
import { useCoverPrint } from '../hooks/useCoverColour.js';
import { useDialogFocus } from '../hooks/useDialogFocus.js';
import { useCatalogue, useStory } from '../hooks/useSongStory.js';
import { barcode } from '../services/barcode.js';
import { printedTracks, setTitle } from '../services/sleevePrint.js';
import { formatLength, mergeKnown, recordingFacts, songStoryFacts, soundFacts } from '../services/songFacts.js';
import { displayTrackTitle } from '../services/titleClean.js';

const TURN_MS = 620;
// In hundredths of the cover's width, as in the stylesheet: the space under the title, a ruled row, and a line of the story.
const UNDER_TITLE = 71, ROW = 5.05, STORY_LINE = 3.44;

/**
 * The back of the sleeve: the cover comes off the wall, turns over and fills the screen, square as it is, printed like the
 * back of a record in the cover's own colours. `sleeveRef` is the cover it turns from and back into, `label` what is stuck on it.
 */
export function SleeveBack({ song: shown, sleeveRef, label, onClose, library = [], songsByKey, onDetails }) {
  const song = useMemo(() => mergeKnown(songsByKey?.get(shown.songKey), shown, library.find(item => item.songKey === shown.songKey)), [library, shown, songsByKey]);
  const cardRef = useRef(null);
  const turnsRef = useRef([]);

  // Each side turns by itself and they change places edge-on. Safari shows the print through the cover when it is left to
  // hide the far side of one card, and a perspective of its own keeps the edge-on moment exactly halfway.
  const turnOver = useCallback((backwards, onDone) => {
    const from = sleeveRef.current?.getBoundingClientRect(), to = cardRef.current?.getBoundingClientRect();
    if (!from?.width || !to?.width || window.matchMedia('(prefers-reduced-motion: reduce)').matches) { onDone?.(); return; }
    const across = from.left + (from.width / 2) - to.left - (to.width / 2), down = from.top + (from.height / 2) - to.top - (to.height / 2);
    const timing = { duration: backwards ? TURN_MS * 0.8 : TURN_MS, easing: backwards ? 'cubic-bezier(.5,0,.3,1)' : 'cubic-bezier(.3,.05,.15,1)', direction: backwards ? 'reverse' : 'normal', fill: 'both' };
    const side = (element, start, first) => element.animate([
      { transform: `translate(${across}px, ${down}px) perspective(1600px) rotateY(${start}deg) scale(${from.width / to.width})`, opacity: first },
      { opacity: first, offset: 0.5 }, { opacity: 1 - first, offset: 0.5 },
      { transform: `translate(0px, 0px) perspective(1600px) rotateY(${start + 180}deg) scale(1)`, opacity: 1 - first },
    ], timing);
    const [front, back] = cardRef.current.children;
    turnsRef.current = [side(front, 0, 1), side(back, -180, 0)];
    turnsRef.current[1].onfinish = () => { if (onDone) onDone(); else turnsRef.current.forEach(turn => turn.cancel()); };
  }, [sleeveRef]);
  useLayoutEffect(() => {
    turnOver(false);
    return () => turnsRef.current.forEach(turn => turn.cancel());
  }, [turnOver]);
  const leavingRef = useRef(false);
  const close = useCallback(() => {
    if (leavingRef.current) return;
    leavingRef.current = true;
    cardRef.current.parentElement.classList.add('is-leaving');
    const [front, back] = turnsRef.current;
    if (back?.playState !== 'running') { turnOver(true, onClose); return; }
    front.reverse(); back.reverse(); // caught while still turning
    back.onfinish = onClose;
  }, [onClose, turnOver]);
  const dialogRef = useDialogFocus(true, close);

  return (
    <div ref={dialogRef} className="turnover" role="dialog" aria-modal="true" aria-labelledby="sleeve-back-title" tabIndex={-1}>
      <button type="button" className="turnover__shade" onClick={close} aria-hidden="true" tabIndex={-1} />
      <div ref={cardRef} className="turnover__card" onClick={close}>
        <div className="turnover__front" aria-hidden="true"><AsyncArtworkImage song={shown} size={500} alt="" priority />{label}</div>
        <BackCover song={song} />
      </div>
      <div className="turnover__keys">
        <button type="button" data-dialog-autofocus onClick={close}>Turn back</button>
        <button type="button" onClick={() => onDetails(song)}>All details</button>
      </div>
    </div>
  );
}

function BackCover({ song }) {
  const [catalogue] = useCatalogue(song);
  const { album, track, credits = [] } = catalogue;
  const story = useStory(song, catalogue);
  const print = useCoverPrint(song);
  const title = displayTrackTitle(song.track), set = setTitle(title);
  const room = Math.floor((UNDER_TITLE - set.tall) / ROW) - 1; // the names take the first row
  const tracks = album?.tracks?.length > 1 ? album.tracks.map((item, index) => ({ ...item, number: index + 1 })) : [];
  const year = String(track?.released || album?.released || song.releaseDate || song.year || '').slice(0, 4);

  const sound = soundFacts(song, track);
  // A name given twice, by Wikipedia and by the credits, is printed once.
  const facts = [
    ...songStoryFacts(song, story, track, album),
    ...credits.map(([role, names]) => [role, names.join(', ')]),
    ['Genre', (song.styles?.length ? song.styles : [song.genre].filter(Boolean)).join(', ')],
    ...recordingFacts(song, track).filter(([label]) => label === 'Length'),
    ...sound.filter(([label]) => ['Tempo', 'Key'].includes(label)),
  ].filter(([label, value], index, all) => value && all.findIndex(([other]) => other === label) === index);
  const award = [...(story.awards || []).filter(item => item.won), ...(story.artistAwards || [])][0];
  const about = (story.song || story.film || story.album || story.artist)?.intro;
  const rows = tracks.length ? printedTracks(tracks, room) : facts.slice(0, room);
  const aside = tracks.length ? facts : facts.slice(room);
  const storyLines = Math.floor((UNDER_TITLE - set.tall - ((rows.length + 1) * ROW) - 2.4) / STORY_LINE);
  const code = barcode(album?.upc);
  const small = [album?.copyright || [album?.label, year].filter(Boolean).join(' '), track?.isrc && `ISRC ${track.isrc}`, award && [award.category || award.award, award.category && award.award, award.year].filter(Boolean).join(', ')].filter(Boolean);

  return (
    <div className={`turnover__back${print.dark ? ' is-dark' : ''}`} style={{ '--paper': print.paper, '--ink': print.ink, '--mark': print.mark }}>
      <h2 id="sleeve-back-title" className="print__title" style={{ '--size': set.size }}>{title}</h2>
      <div className={`print__middle${rows.length < 5 && !about ? ' is-short' : ''}`}>
        <div className="print__list">
          <p className="print__names"><span>{song.artist}</span><span>{song.album || album?.title}</span></p>
          {tracks.length
            ? <ol>{rows.map(item => <li key={item.number} className={item.current ? 'is-current' : undefined} aria-current={item.current || undefined}><span>{displayTrackTitle(item.title)}</span><small>{formatLength(item.seconds)}</small><b>{String(item.number).padStart(2, '0')}</b></li>)}</ol>
            : <dl>{rows.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>}
          {about && storyLines > 2 && <p className="print__about" style={{ '--lines': storyLines }}>{about}</p>}
        </div>
        <div className="print__side">
          <div className="print__picture"><AsyncArtworkImage song={song} size={500} alt="" priority /></div>
          {aside.length > 0 && <dl>{aside.slice(0, set.tall > 20 ? 4 : 6).map(([label, value]) => <div key={label}><dt>{label}</dt> <dd>{value}</dd></div>)}</dl>}
        </div>
      </div>
      <footer className="print__foot">
        <div>{small.map(line => <p key={line}>{line}</p>)}</div>
        {code && <Barcode {...code} />}
      </footer>
    </div>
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
