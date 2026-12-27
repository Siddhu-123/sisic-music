import { getSongKey } from '../songIdentity.js';
import { FEEL_WORDS, songTraits } from './regionLabels.js';

/**
 * Puts songs on the Galaxy. The places are worked out once on the Mac (`mac-app/song_map.py`) and arrive with the
 * styles pack, so nothing is calculated here: songs that sound alike already sit side by side.
 */
const CATEGORY_COLOURS = {
  Electronic: '#6d9bf5', House: '#4fc3dc', 'Dance pop': '#c78bf0', Pop: '#f27fb2', 'R&B': '#a87be0',
  'Hip-hop': '#f5b52e', Rock: '#ee5f4d', Blues: '#5b7fc9', Jazz: '#d99a4e', Folk: '#8fc65a',
  Ballads: '#f2a48c', 'Film songs': '#f0d878', 'Film score': '#57b98d', Ambient: '#9fd8c6', Classical: '#d8cfc0',
};
const SPARE_COLOURS = Object.values(CATEGORY_COLOURS);
const CELL = 0.2;
const MIN_TAG_SONGS = 2;

const sourceSongByPoint = new WeakMap();
const mapBySongs = new WeakMap();

/** The song a point was made from: work kept per song is found by that object. */
export function getSourceSong(point) {
  return (point && sourceSongByPoint.get(point)) || point;
}

function hash(text) {
  let value = 2166136261;
  for (let i = 0; i < text.length; i++) value = Math.imul(value ^ text.charCodeAt(i), 16777619);
  return value >>> 0;
}

/** Always the same direction for the same text. */
function direction(text) {
  const seed = hash(text);
  const y = ((seed & 0xffff) / 0xffff) * 2 - 1;
  const turn = ((seed >>> 16) / 0xffff) * Math.PI * 2;
  const across = Math.sqrt(1 - y * y);
  return { x: across * Math.cos(turn), y, z: across * Math.sin(turn) };
}

function beside(spot, text, distance) {
  const way = direction(text);
  return { x: spot.x + way.x * distance, y: spot.y + way.y * distance, z: spot.z + way.z * distance };
}

/** Where most of these songs are close together. Their average can be an empty place between two groups. */
function busiestSpot(points) {
  const cells = new Map();
  let best = [];
  for (const point of points) {
    const key = `${Math.floor(point.x / CELL)},${Math.floor(point.y / CELL)},${Math.floor(point.z / CELL)}`;
    let cell = cells.get(key);
    if (!cell) cells.set(key, cell = []);
    cell.push(point);
    if (cell.length > best.length) best = cell;
  }
  const mean = axis => best.reduce((sum, point) => sum + point[axis], 0) / best.length;
  return { x: mean('x'), y: mean('y'), z: mean('z') };
}

function group(label, points) {
  return { label, points, keys: new Set(points.map(point => point.songKey)), spot: busiestSpot(points) };
}

/**
 * { points, categories, tags, placed }. A point is the song with x, y, z, its category and that category's colour.
 * A song the Mac has not placed yet sits beside another by its artist, else among its category; `placed` counts the rest.
 */
export function buildGalaxyMap(songs = []) {
  const known = mapBySongs.get(songs);
  if (known) return known;

  const traits = songs.map(songTraits);
  const spots = new Array(songs.length);
  const byArtist = new Map();
  const byCategory = new Map();
  const keep = (index, spot) => {
    spots[index] = spot;
    const { artist: [artist], style: [category = ''] } = traits[index];
    if (artist && !byArtist.has(artist)) byArtist.set(artist, spot);
    if (!byCategory.has(category)) byCategory.set(category, []);
    byCategory.get(category).push(spot);
  };
  let placed = 0;
  songs.forEach((song, index) => {
    if (song.place?.length !== 3) return;
    placed += 1;
    keep(index, { x: song.place[0] / 1000, y: song.place[1] / 1000, z: song.place[2] / 1000 });
  });
  const middles = new Map([...byCategory].map(([category, list]) => [category, busiestSpot(list)]));
  songs.forEach((song, index) => {
    if (spots[index]) return;
    const { artist: [artist], style: [category = ''] } = traits[index];
    const key = song.songKey || getSongKey(song);
    const near = artist && byArtist.get(artist);
    if (!near && !middles.has(category)) middles.set(category, beside({ x: 0, y: 0, z: 0 }, category, 0.6));
    keep(index, near ? beside(near, key, 0.05) : beside(middles.get(category), key, 0.25));
  });

  const styles = new Map();
  const tags = new Map();
  const add = (map, label, point) => { if (!map.has(label)) map.set(label, []); map.get(label).push(point); };
  const points = songs.map((song, index) => {
    const { style: [category = ''], feel, language } = traits[index];
    const point = {
      ...song, ...spots[index], songKey: song.songKey || getSongKey(song), category, colour: categoryColour(category),
    };
    sourceSongByPoint.set(point, song);
    if (category) add(styles, category, point);
    for (const label of [...feel.map(name => FEEL_WORDS[name]), ...language]) add(tags, label, point);
    return point;
  });
  const largestFirst = (map, least) => [...map]
    .filter(([, list]) => list.length >= least)
    .sort((a, b) => b[1].length - a[1].length)
    .map(([label, list]) => group(label, list));
  const result = { points, categories: largestFirst(styles, 1), tags: largestFirst(tags, MIN_TAG_SONGS), placed };
  mapBySongs.set(songs, result);
  return result;
}

export function categoryColour(category) {
  return CATEGORY_COLOURS[category] || (category ? SPARE_COLOURS[hash(category) % SPARE_COLOURS.length] : '#aab5ac');
}
