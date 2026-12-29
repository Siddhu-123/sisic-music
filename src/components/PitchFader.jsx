import { useEffect, useRef, useState } from 'react';
import { fine, isStop, nextStop, stopStep, withStops } from '../vinyl/detents.js';

const clamp = value => Math.max(0, Math.min(1, value));
const HOLD_MS = 450; // held this long without moving, the lever turns fine

/** The pitch lever: it settles on whole steps, and moves in tenths of a percent once it has been held still. */
export function PitchFader({ value, range, onChange, onRangeChange, onNote }) {
  const trackRef = useRef(null);
  const dragRef = useRef(null);
  const [fineMode, setFineMode] = useState(false);
  const offset = value - 1;
  const offsetRef = useRef(offset);
  useEffect(() => { offsetRef.current = offset; }, [offset]);
  useEffect(() => () => clearTimeout(dragRef.current?.timer), []);
  const label = `${offset > 0.0004 ? '+' : offset < -0.0004 ? '−' : ''}${Math.abs(offset * 100).toFixed(1)}%`;

  const move = next => {
    if (Math.abs(next - offsetRef.current) < 0.0004) return;
    if (isStop(next, range) && !dragRef.current?.fine) navigator.vibrate?.(6);
    offsetRef.current = next;
    onChange(1 + next);
  };
  // Where a pointer is on the lever's way, 0 to 1. The first and last mark are drawn at its two ends (player.css).
  const along = event => {
    const marks = trackRef.current.querySelectorAll('i'), middle = mark => { const box = mark.getBoundingClientRect(); return box.top + (box.height / 2); };
    const top = middle(marks[0]);
    return clamp((event.clientY - top) / (middle(marks[marks.length - 1]) - top));
  };
  const waitForFine = () => {
    const drag = dragRef.current;
    clearTimeout(drag.timer);
    drag.timer = setTimeout(() => {
      drag.fine = true; drag.at = drag.last; drag.from = offsetRef.current;
      navigator.vibrate?.(18);
      setFineMode(true);
      onNote(`Fine pitch ${(offsetRef.current * 100).toFixed(1)}%`);
    }, HOLD_MS);
  };
  const press = event => {
    if (event.button) return;
    event.preventDefault();
    event.currentTarget.focus();
    event.currentTarget.setPointerCapture(event.pointerId);
    // Pressing away from the lever brings it there; on the lever itself nothing jumps.
    const spot = along(event), lever = event.currentTarget.querySelector('.pitch__lever').getBoundingClientRect();
    const onLever = event.clientY >= lever.top && event.clientY <= lever.bottom;
    dragRef.current = { id: event.pointerId, at: spot, last: spot, from: onLever ? offsetRef.current : (spot - 0.5) * 2 * range, fine: false };
    if (!onLever) move(withStops(dragRef.current.from, range));
    waitForFine();
  };
  const drag = event => {
    const held = dragRef.current;
    if (held?.id !== event.pointerId) return;
    const spot = along(event);
    if (Math.abs(spot - held.last) > 0.012 && !held.fine) { held.last = spot; waitForFine(); }
    const travel = (spot - held.at) * 2 * range;
    if (!held.fine) { move(withStops(held.from + travel, range)); return; }
    move(fine(held.from, travel, range));
    onNote(`Fine pitch ${(offsetRef.current * 100).toFixed(1)}%`);
  };
  const release = event => {
    if (dragRef.current?.id !== event.pointerId) return;
    clearTimeout(dragRef.current.timer);
    dragRef.current = null;
    setFineMode(false);
    onNote('');
  };
  const keys = event => {
    // Down raises the pitch, as the lever itself moves; right is up on the flat one.
    const direction = { ArrowUp: 1, ArrowRight: 1, ArrowDown: -1, ArrowLeft: -1 }[event.key];
    if (!direction && event.key !== 'Home') return;
    event.preventDefault();
    event.stopPropagation();
    move(!direction ? 0 : event.shiftKey ? fine(offsetRef.current, direction * 0.001 / 0.12, range) : nextStop(offsetRef.current, direction, range));
  };

  const stops = Math.round(range / stopStep(range));
  return (
    <div className={`pitch${fineMode ? ' pitch--fine' : ''}`}>
      <span className="pitch__value">{label}</span>
      <div
        ref={trackRef}
        className="pitch__track"
        role="slider"
        tabIndex={0}
        aria-label="Pitch"
        aria-orientation="vertical"
        aria-valuemin={-range * 100}
        aria-valuemax={range * 100}
        aria-valuenow={Math.round(offset * 1000) / 10}
        aria-valuetext={label}
        title="Pitch. Hold still for finer steps, double-click for 0"
        style={{ '--at': 0.5 + (offset / range / 2) }}
        onPointerDown={press}
        onPointerMove={drag}
        onPointerUp={release}
        onPointerCancel={release}
        onDoubleClick={() => move(0)}
        onKeyDown={keys}
      >
        {Array.from({ length: (stops * 2) + 1 }, (_, index) => <i key={index} className={index === stops ? 'is-zero' : ''} style={{ '--stop': index / (stops * 2) }} />)}
        <span className="pitch__lever" />
      </div>
      <button type="button" className="pitch__range" onClick={() => onRangeChange(range >= 0.16 ? 0.08 : 0.16)} aria-label={`Pitch range ±${Math.round(range * 100)}%`} title="Change the pitch range">±{Math.round(range * 100)}</button>
    </div>
  );
}
