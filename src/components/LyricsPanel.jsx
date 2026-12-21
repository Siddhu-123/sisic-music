import { useEffect, useRef } from 'react';
import { usePlaybackProgress } from '../hooks/usePlaybackProgress.js';
import { activeLineIndex, useSongLyrics } from '../services/syncedLyrics.js';

// Timed lyrics follow the song: the sung line is highlighted and kept in view, and a tap on a line seeks to it.
export function LyricsPanel({ player, song }) {
  const lyrics = useSongLyrics(song);
  const { progress, duration } = usePlaybackProgress(player);
  const boxRef = useRef(null);
  const lines = lyrics?.synced;
  const seconds = duration ? (progress / 100) * duration : 0;
  const active = lines ? activeLineIndex(lines, seconds) : -1;

  useEffect(() => {
    const box = boxRef.current;
    const line = active >= 0 ? box?.querySelector(`[data-line="${active}"]`) : null;
    if (!box || !line) return;
    // Scroll only the lyrics box, never the page.
    box.scrollTo({ top: line.offsetTop - box.offsetTop - box.clientHeight / 2 + line.clientHeight / 2, behavior: 'smooth' });
  }, [active]);

  if (lines) {
    return <div ref={boxRef} className="expanded-lyrics-box expanded-lyrics-box--synced" tabIndex={0} aria-label="Lyrics">
      {lines.map((line, index) => <button
        key={`${line.ms}-${index}`}
        type="button"
        data-line={index}
        className={`synced-lyric-line${index === active ? ' synced-lyric-line--active' : ''}${index < active ? ' synced-lyric-line--past' : ''}`}
        aria-current={index === active ? 'true' : undefined}
        onClick={() => duration && player.seek((line.ms / 1000 / duration) * 100)}
      >{line.text || '♪'}</button>)}
    </div>;
  }

  const plain = lyrics?.plain || song?.lyrics || '';
  return <div className="expanded-lyrics-box" tabIndex={plain ? 0 : undefined} aria-label="Lyrics">
    <p>{plain || 'No lyrics available for this track.'}</p>
  </div>;
}
