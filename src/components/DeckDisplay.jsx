import { Maximize2, Minimize2 } from 'lucide-react';
import { usePlaybackProgress } from '../hooks/usePlaybackProgress.js';
import { activeLineIndex } from '../services/syncedLyrics.js';

/** The deck's lit panel: what the deck is doing, the time, and the line being sung. Pressing it opens the whole text. */
export function DeckDisplay({ player, status, busy, lyrics, open, onToggle }) {
  const { progress, duration } = usePlaybackProgress(player);
  const seconds = duration ? (progress / 100) * duration : 0;
  const lines = lyrics?.synced;
  const active = lines ? activeLineIndex(lines, seconds) : -1;
  const plain = lyrics?.plain || player.currentSong?.lyrics;
  const now = lines ? lines[active]?.text || '♪' : plain ? 'Lyrics' : 'No lyrics for this song';
  const next = lines ? lines[active + 1]?.text || '' : '';
  return (
    <button type="button" className={`deck-display${lines ? ' deck-display--sung' : ''}${busy ? ' is-busy' : ''}`} onClick={onToggle} aria-pressed={open} aria-label={open ? 'Close the lyrics' : 'Open the lyrics'} title={open ? 'Close the lyrics' : 'Open the lyrics'}>
      <span className="deck-display__status"><span aria-live="polite">{status}</span>{(lines || plain) && <span className="deck-display__open">Lyrics{open ? <Minimize2 /> : <Maximize2 />}</span>}</span>
      <strong key={active} className="deck-display__line">{now}</strong>
      <span className="deck-display__next">{next}</span>
    </button>
  );
}
