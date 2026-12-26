import { useEffect, useRef } from 'react';
import { AsyncArtworkImage } from './AsyncArtworkImage.jsx';

const RAMP_MS = { up: 700, down: 1200 }; // as the deck itself gathers speed and runs down

/** The corner of the deck that stays in sight while the player is closed. The arm moves in with the song. */
export function BarDeck({ song, player, share, covered }) {
  const labelRef = useRef(null);
  const spinRef = useRef(null);
  const speed = player.isPlaying && !covered ? (player.rpm === 33 ? 33.333 : 45) / 45 * player.pitchModifier : 0;

  useEffect(() => {
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return undefined;
    const spin = labelRef.current.animate([{ rotate: '0deg' }, { rotate: '360deg' }], { duration: 60000 / 45, iterations: Infinity });
    spin.pause();
    spin.playbackRate = 0;
    spinRef.current = spin;
    return () => { spin.cancel(); spinRef.current = null; };
  }, []);

  useEffect(() => {
    const spin = spinRef.current;
    if (!spin) return undefined;
    const from = spin.playbackRate, since = performance.now(), length = speed > from ? RAMP_MS.up : RAMP_MS.down;
    if (speed) spin.play();
    const timer = setInterval(() => {
      const part = Math.min(1, (performance.now() - since) / length);
      spin.playbackRate = from + ((speed - from) * part);
      if (part < 1) return;
      clearInterval(timer);
      if (!speed) spin.pause();
    }, 50);
    return () => clearInterval(timer);
  }, [speed]);

  return (
    <span className="bar-deck">
      <span className="bar-deck__plinth" aria-hidden="true">
        <span className="bar-deck__record"><span ref={labelRef} className="bar-deck__label"><AsyncArtworkImage song={song} size={96} sizes="48px" alt="" /></span></span>
        <span className="bar-deck__arm" style={{ '--share': share }} />
      </span>
      <AsyncArtworkImage song={song} className="player-thumb" size={96} sizes="64px" priority alt="" />
    </span>
  );
}
