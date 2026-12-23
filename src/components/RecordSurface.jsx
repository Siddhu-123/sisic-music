import { useEffect, useRef } from 'react';

const SIZE = 1200;

/**
 * The pressed side of a 7-inch single, drawn once to a canvas: rounded lip, lead-in, one band of
 * grooves whose brightness drifts the way real grooves do, then the widely spaced run-out.
 * `labelRatio` is the label's share of the record's width.
 */
export function RecordSurface({ labelRatio }) {
  const ref = useRef(null);
  useEffect(() => {
    const context = ref.current?.getContext('2d');
    if (!context) return;
    const centre = SIZE / 2;
    const ring = (radius, width, colour) => {
      context.beginPath();
      context.arc(centre, centre, radius, 0, Math.PI * 2);
      context.lineWidth = width;
      context.strokeStyle = colour;
      context.stroke();
    };
    context.clearRect(0, 0, SIZE, SIZE);
    context.beginPath();
    context.arc(centre, centre, centre, 0, Math.PI * 2);
    context.fillStyle = '#0d0e0e';
    context.fill();
    ring(centre - 3, 5, '#1f2121');

    // A repeatable pseudo-random walk, so every record is pressed the same way.
    let seed = 7;
    const random = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
    const outer = centre * 0.945;
    const inner = centre * (labelRatio + (1 - labelRatio) * 0.1);
    let loud = 0.5;
    for (let radius = outer; radius > inner; radius -= 2) {
      loud = Math.min(1, Math.max(0, loud + (random() - 0.5) * 0.34));
      const level = Math.round(17 + loud * 13 + random() * 7);
      ring(radius, 1.1, `rgb(${level} ${level + 1} ${level + 1})`);
    }
    for (let radius = inner - 7; radius > centre * labelRatio + 6; radius -= 9) ring(radius, 1, '#212323');
  }, [labelRatio]);
  return <canvas ref={ref} className="turntable__grooves" width={SIZE} height={SIZE} aria-hidden="true" />;
}
