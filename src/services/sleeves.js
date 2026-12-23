// Printed-sleeve stand-ins for songs that have no cover: flat inks and simple shapes, chosen from
// the song's own key so a song always gets the same sleeve and neighbours rarely match.
const INKS = [
  ['#1f4d3a', '#f5b52e', '#efe6cf'],
  ['#ef7a5a', '#33203f', '#f8dfc8'],
  ['#e9dfc3', '#c8402f', '#20463b'],
  ['#23476b', '#e99bbf', '#f2ead3'],
  ['#f5b52e', '#1b3a2c', '#ef7a5a'],
  ['#7c2e3b', '#f0c9a4', '#ef7a5a'],
  ['#cfe0d0', '#2f6f5e', '#e2743f'],
  ['#2d2a4a', '#a99fe6', '#f5b52e'],
  ['#8fb9c9', '#123240', '#f3e7c6'],
  ['#3d2b20', '#e2a15a', '#d9e0c5'],
];

const quarter = (x, y, turn, fill) => `<path d="M0 0H200A200 200 0 0 1 0 200Z" fill="${fill}" transform="translate(${x} ${y}) rotate(${turn * 90} 100 100)"/>`;

const SHAPES = [
  ([, a, b]) => `<circle cx="200" cy="262" r="132" fill="${a}"/><path d="M0 262H400V400H0Z" fill="${b}"/>`,
  ([, a, b], n) => [0, 1, 2, 3].map(i => quarter((i % 2) * 200, i > 1 ? 200 : 0, (n >> (i * 2)) & 3, i % 3 ? a : b)).join(''),
  ([, a, b]) => [0, 1, 2, 3, 4].map(i => `<rect y="${64 + i * 62}" width="400" height="${10 + i * 10}" fill="${i % 2 ? b : a}"/>`).join(''),
  ([bg, a, b]) => [380, 300, 220, 140, 60].map((r, i) => `<circle cy="400" r="${r}" fill="${[a, bg, b, bg, a][i]}"/>`).join(''),
  ([, a, b]) => [0, 1, 2].map(i => `<path d="M60 ${140 + i * 100}a140 140 0 0 1 280 0Z" fill="${i % 2 ? b : a}"/>`).join(''),
  ([, a, b]) => `<circle cx="152" cy="200" r="116" fill="${a}"/><circle cx="248" cy="200" r="116" fill="${b}"/><path d="M200 94a116 116 0 0 1 0 212a116 116 0 0 1 0-212Z" fill="#14211a"/>`,
  ([, a, b]) => `<path d="M0 400L400 0V400Z" fill="${a}"/><circle cx="132" cy="132" r="72" fill="${b}"/>`,
  ([, a, b]) => Array.from({ length: 16 }, (_, i) => `<circle cx="${80 + (i % 4) * 80}" cy="${80 + (i >> 2) * 80}" r="${12 + (i % 4) * 7}" fill="${(i >> 2) % 2 ? b : a}"/>`).join(''),
];

function hash(text) {
  let value = 2166136261;
  for (let i = 0; i < text.length; i += 1) value = Math.imul(value ^ text.charCodeAt(i), 16777619);
  value ^= value >>> 13;
  return Math.imul(value, 1540483477) >>> 0;
}

const cache = new Map();

export function sleeveFor(song) {
  const n = hash(String(song?.songKey || song?.id || song?.track || ''));
  const id = `${n % INKS.length}-${(n >>> 5) % SHAPES.length}-${(n >>> 9) & 255}`;
  if (!cache.has(id)) {
    const inks = INKS[n % INKS.length];
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 400" width="400" height="400"><path fill="${inks[0]}" d="M0 0h400v400H0z"/>${SHAPES[(n >>> 5) % SHAPES.length](inks, (n >>> 9) & 255)}</svg>`;
    cache.set(id, { url: `data:image/svg+xml,${encodeURIComponent(svg)}`, ink: inks[0] });
  }
  return cache.get(id);
}
