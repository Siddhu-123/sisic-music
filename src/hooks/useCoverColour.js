import { useEffect, useState } from 'react';
import { printInks } from '../services/sleevePrint.js';
import { sleeveFor } from '../services/sleeves.js';
import { useSongArtworkUrl } from './useSongArtworkUrl.js';

const SAMPLE = 24;
const cache = new Map();

function toHsl(r, g, b) {
  const max = Math.max(r, g, b) / 255;
  const min = Math.min(r, g, b) / 255;
  const l = (max + min) / 2;
  const d = max - min;
  if (!d) return [0, 0, l];
  const s = d / (1 - Math.abs(2 * l - 1));
  const [R, G, B] = [r / 255, g / 255, b / 255];
  const h = max === R ? ((G - B) / d) % 6 : max === G ? (B - R) / d + 2 : (R - G) / d + 4;
  return [(h * 60 + 360) % 360, s, l];
}

/** The cover's strongest hue, as one flat dark colour that white text stays readable on. */
function roomColour(pixels) {
  const bins = Array.from({ length: 18 }, () => ({ weight: 0, x: 0, y: 0, s: 0 }));
  let total = 0;
  for (let i = 0; i < pixels.length; i += 4) {
    const [h, s, l] = toHsl(pixels[i], pixels[i + 1], pixels[i + 2]);
    const weight = s * (1 - Math.abs(2 * l - 1));
    const bin = bins[Math.floor(h / 20) % 18];
    bin.weight += weight; bin.s += s * weight; total += weight;
    bin.x += Math.cos(h * Math.PI / 180) * weight;
    bin.y += Math.sin(h * Math.PI / 180) * weight;
  }
  const top = bins.reduce((best, bin) => (bin.weight > best.weight ? bin : best));
  if (total < pixels.length / 4 * 0.03) return 'hsl(150 8% 19%)';
  const hue = Math.round((Math.atan2(top.y, top.x) * 180 / Math.PI + 360) % 360);
  // Yellows and greens look far brighter than blues at the same lightness.
  const light = hue > 40 && hue < 190 ? 19 : 24;
  return `hsl(${hue} ${Math.round(Math.min(0.52, Math.max(0.2, top.s / top.weight * 0.8)) * 100)}% ${light}%)`;
}

function sample(url) {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.crossOrigin = 'anonymous';
    image.onload = () => {
      try {
        const canvas = document.createElement('canvas');
        canvas.width = SAMPLE; canvas.height = SAMPLE;
        const context = canvas.getContext('2d', { willReadFrequently: true });
        context.drawImage(image, 0, 0, SAMPLE, SAMPLE);
        const pixels = context.getImageData(0, 0, SAMPLE, SAMPLE).data;
        resolve({ room: roomColour(pixels), print: printInks(pixels) });
      } catch (error) { reject(error); }
    };
    image.onerror = reject;
    image.src = url;
  });
}

function useCoverColours(song) {
  // An odd size, so the browser never answers from a copy it cached without CORS headers.
  const { src } = useSongArtworkUrl(song, { size: 110 });
  const [found, setFound] = useState({ src: '', colours: null });
  useEffect(() => {
    if (!src || cache.has(src)) return undefined;
    let active = true;
    sample(src).then(colours => {
      cache.set(src, colours);
      if (cache.size > 300) cache.delete(cache.keys().next().value);
      if (active) setFound({ src, colours });
    }).catch(() => {});
    return () => { active = false; };
  }, [src]);
  return cache.get(src) || (found.src === src ? found.colours : null);
}

/** A flat room colour taken from the song's cover (its sleeve colour until the cover is read). */
export const useCoverColour = song => useCoverColours(song)?.room || `color-mix(in srgb, ${sleeveFor(song).ink} 45%, #101b16)`;

const PLAIN = { paper: '#efece4', ink: '#17180f', mark: '#17180f', dark: false };
/** What the back of the song's cover is printed with: paper, ink and mark. */
export const useCoverPrint = song => useCoverColours(song)?.print || PLAIN;
