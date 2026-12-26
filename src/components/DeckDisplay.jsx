import { Maximize2, Minimize2 } from 'lucide-react';
import { LyricsPanel } from './LyricsPanel.jsx';
import { usePlaybackProgress } from '../hooks/usePlaybackProgress.js';
import { activeLineIndex } from '../services/syncedLyrics.js';

/** What can be read of the song: `words` when it has any, and the lines being sung when they are timed. */
function useWords(player, lyrics) {
  const { progress, duration } = usePlaybackProgress(player);
  const lines = lyrics?.synced;
  const active = lines ? activeLineIndex(lines, duration ? (progress / 100) * duration : 0) : -1;
  return { lines, active, words: Boolean(lines || lyrics?.plain || player.currentSong?.lyrics) };
}

/** The line being sung over the ones that follow it. They step up together. */
function SungLines({ lines, active, words }) {
  if (!lines) return <span className="sung-lines"><strong>{words ? 'Read the lyrics' : 'No lyrics for this song'}</strong></span>;
  return (
    <span key={active} className="sung-lines">
      <strong>{lines[active]?.text || '♪'}</strong>
      {lines.slice(active + 1, active + 3).map((line, index) => <span key={index}>{line.text || '♪'}</span>)}
    </span>
  );
}

/** The deck's lit panel: what the deck is doing and the lines being sung. Pressing it opens the whole text. */
export function DeckDisplay({ player, status, lyrics, open, onToggle }) {
  const { words, ...sung } = useWords(player, lyrics);
  return (
    <button type="button" className="deck-display" onClick={onToggle} aria-pressed={open} aria-label={open ? 'Close the lyrics' : 'Open the lyrics'} title={open ? 'Close the lyrics' : 'Open the lyrics'}>
      <span className="deck-display__status"><span aria-live="polite">{status}</span>{words && <span className="deck-display__open">Lyrics{open ? <Minimize2 /> : <Maximize2 />}</span>}</span>
      <SungLines {...sung} words={words} />
    </button>
  );
}

/**
 * The same panel on a phone, where it also has the song's time and tools: it stands on the deck between the record and
 * the keys, and grows over the record while the lyrics are being read.
 */
export function DeckPanel({ player, song, status, lyrics, open, onToggle, tools, time }) {
  const { words, ...sung } = useWords(player, lyrics);
  const reading = open && words;
  return (
    <section className={`deck-panel${reading ? ' is-reading' : ''}`} aria-label="Display">
      <div className="deck-panel__top">
        <span className="deck-panel__status" aria-live="polite">{status}</span>
        {tools}
        {words && <button type="button" className="sleeve__tool" onClick={onToggle} aria-expanded={reading} aria-label={reading ? 'Close the lyrics' : 'Open the lyrics'}>{reading ? <Minimize2 /> : <Maximize2 />}</button>}
      </div>
      {reading
        ? <div className="deck-panel__words"><LyricsPanel player={player} song={song} /></div>
        : <div className="deck-panel__lines" onClick={words ? onToggle : undefined}><SungLines {...sung} words={words} /></div>}
      {time}
    </section>
  );
}
