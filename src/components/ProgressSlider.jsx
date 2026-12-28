import { usePlaybackProgress } from '../hooks/usePlaybackProgress.js';
import { useEffect, useRef, useState } from 'react';

const PROGRESS_UPDATE_MS = 250;

/**
 * `held`: `progress` is a place being chosen elsewhere, so the sound's own place must not be drawn over it.
 * `mark` ({ from, to } in percent): a tap inside it goes to its start.
 */
export function ProgressSlider({ player, progress: previewProgress, held = false, mark = null }) {
  const { progress: liveProgress, duration, buffered } = usePlaybackProgress(player);
  const progress = previewProgress ?? liveProgress;
  const [preview, setPreview] = useState(null);
  const inputRef = useRef(null);
  const dragRef = useRef(null);
  const committedRef = useRef(null);
  const pressXRef = useRef(0);
  const { isPlaying, seek, audioRef, currentSongKey } = player;
  const displayed = preview ?? progress;

  useEffect(() => {
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
    let timer;
    const draw = () => {
      const input = inputRef.current;
      const audio = audioRef.current;
      if (input && dragRef.current == null && audio?.duration && !audio.paused) {
        const value = Math.min(100, audio.currentTime / audio.duration * 100);
        input.value = value;
        input.style.setProperty('--progress', `${value}%`);
      }
    };
    const stop = () => { window.clearInterval(timer); timer = undefined; };
    const restart = () => {
      stop();
      if (isPlaying && !held && !document.hidden && !reduced.matches) {
        draw();
        timer = window.setInterval(draw, PROGRESS_UPDATE_MS);
      }
    };

    restart();
    document.addEventListener('visibilitychange', restart);
    reduced.addEventListener('change', restart);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', restart);
      reduced.removeEventListener('change', restart);
    };
  }, [audioRef, currentSongKey, held, isPlaying, duration]);

  const cancel = () => { dragRef.current = null; setPreview(null); };
  const safeDuration = Number.isFinite(Number(duration)) && Number(duration) > 0 ? Number(duration) : 0;
  const safeDisplayed = Number.isFinite(Number(displayed)) ? Math.max(0, Math.min(100, Number(displayed))) : 0;
  const safeBuffered = Number.isFinite(Number(buffered)) ? Number(buffered) : 0;
  return <input ref={inputRef} type="range" className="progress-bar playback-progress" min={0} max={100} step={0.1}
    value={safeDisplayed} disabled={!safeDuration} aria-label="Playback position"
    aria-valuetext={safeDuration ? `${Math.floor(safeDisplayed / 100 * safeDuration)} of ${Math.floor(safeDuration)} seconds` : undefined}
    style={{ '--progress': `${safeDisplayed}%`, '--buffered': `${Math.max(safeBuffered, safeDisplayed)}%` }}
    onPointerDown={event => { pressXRef.current = event.clientX; committedRef.current = null; dragRef.current = Number(event.currentTarget.value); event.currentTarget.setPointerCapture?.(event.pointerId); }}
    onChange={event => {
      const value = Number(event.currentTarget.value);
      if (committedRef.current === value) return;
      if (dragRef.current != null) { dragRef.current = value; setPreview(value); }
      else seek(value);
    }}
    onKeyDown={() => { committedRef.current = null; }}
    onPointerUp={event => {
      const value = dragRef.current, box = event.currentTarget.getBoundingClientRect(), at = (event.clientX - box.left) / box.width * 100;
      const onMark = mark && Math.abs(event.clientX - pressXRef.current) < 6 && at >= mark.from && at <= mark.to;
      committedRef.current = value;
      cancel();
      if (value != null) seek(onMark ? mark.from : value);
    }}
    onPointerCancel={cancel} onLostPointerCapture={cancel} onBlur={cancel}
  />;
}
