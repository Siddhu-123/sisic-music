import { Maximize2, Minimize2 } from 'lucide-react';
import { LyricsPanel } from './LyricsPanel.jsx';
import { usePlaybackProgress } from '../hooks/usePlaybackProgress.js';
import { activeLineIndex } from '../services/syncedLyrics.js';

function useSungLine(player, lyrics) {
  const { progress, duration } = usePlaybackProgress(player);
  const seconds = duration ? (progress / 100) * duration : 0;
  const lines = lyrics?.synced;
  const active = lines ? activeLineIndex(lines, seconds) : -1;
  const plain = lyrics?.plain || player.currentSong?.lyrics;
  return { active, sung: Boolean(lines), words: Boolean(lines || plain), now: lines ? lines[active]?.text || '♪' : '', next: lines ? lines[active + 1]?.text || '' : '' };
}

/** The deck's lit panel: what the deck is doing, the time, and the line being sung. Pressing it opens the whole text. */
export function DeckDisplay({ player, status, busy, lyrics, open, onToggle }) {
  const { active, sung, words, now, next } = useSungLine(player, lyrics);
  return (
    <button type="button" className={`deck-display${sung ? ' deck-display--sung' : ''}${busy ? ' is-busy' : ''}`} onClick={onToggle} aria-pressed={open} aria-label={open ? 'Close the lyrics' : 'Open the lyrics'} title={open ? 'Close the lyrics' : 'Open the lyrics'}>
      <span className="deck-display__status"><span aria-live="polite">{status}</span>{words && <span className="deck-display__open">Lyrics{open ? <Minimize2 /> : <Maximize2 />}</span>}</span>
      <strong key={active} className="deck-display__line">{now || (words ? 'Lyrics' : 'No lyrics for this song')}</strong>
      <span className="deck-display__next">{next}</span>
    </button>
  );
}

/**
 * The same panel on a phone, where it is the only place for the song's name, its time and its words: it stands on the
 * deck between the record and the keys, and grows over the record while the lyrics are being read.
 */
export function DeckPanel({ player, song, status, busy, lyrics, open, onToggle, title, time }) {
  const { active, words, now } = useSungLine(player, lyrics);
  const line = !busy && now ? <span key={active} className="deck-panel__sung">{now}</span> : <span aria-live="polite">{status}</span>;
  const reading = open && words;
  return (
    <section className={`deck-panel${reading ? ' is-reading' : ''}`} aria-label="Display">
      {title}
      {reading && <div className="deck-panel__words"><LyricsPanel player={player} song={song} /></div>}
      {words
        ? <button type="button" className="deck-panel__line" onClick={onToggle} aria-expanded={reading} aria-label={reading ? 'Close the lyrics' : 'Open the lyrics'}>{reading && !busy ? <span>Lyrics</span> : line}{reading ? <Minimize2 /> : <Maximize2 />}</button>
        : <p className="deck-panel__line">{line}</p>}
      {time}
    </section>
  );
}
