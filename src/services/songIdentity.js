import { cleanArtist, cleanTrackTitle } from './titleClean.js';

// Selection-only identity. Storage and playback continue to use songKey.
const TAG = /\b(?:hindi|tamil|telugu|malayalam|kannada|bengali|punjabi|marathi|gujarati|urdu|english|original|version|remix|lo[ -]?fi|slowed|reverb|acoustic|unplugged|remaster(?:ed)?|lyrics?|lyrical|audio|video|visualizer|visualiser|from\s+|feat(?:uring)?\.?|ft\.?|mix\b)\b/i;
const normalize = value => String(value || '').normalize('NFKC').toLowerCase().replace(/[’‘]/g, "'").replace(/\s+/g, ' ').trim();

const cache = new WeakMap();

export function workKey(song = {}) {
  if (song && typeof song === 'object') {
    const hit = cache.get(song);
    if (hit !== undefined) return hit;
    const key = computeWorkKey(song);
    cache.set(song, key);
    return key;
  }
  return computeWorkKey({});
}

function computeWorkKey(song) {
  let title = normalize(cleanTrackTitle(song.track || song.title || song.name));
  title = title.replace(/\s*[([{]([^\])}]+)[\])}]/g, (whole, tag) => TAG.test(tag) ? ' ' : whole);
  title = title.replace(/\s+[-–—]\s+(.+)$/g, (whole, tag) => TAG.test(tag) ? '' : whole);
  title = title.replace(/\s+(?:feat(?:uring)?\.?|ft\.?)\s+.+$/i, '');
  title = title.replace(/\s+/g, ' ').trim();
  const artist = normalize(cleanArtist(song.artist || song.artists?.[0]?.name || song.artists?.[0] || ''))
    .split(/\s*(?:,|;|&|\b(?:feat(?:uring)?\.?|ft\.?|with|and)\b)\s*/i)[0].trim();
  // Missing metadata must not cause unrelated anonymous songs to collapse.
  if (!title || !artist) return `id:${song.songKey || song.id || ''}`;
  return `${title}\u0000${artist}`;
}
