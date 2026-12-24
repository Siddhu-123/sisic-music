// The real-life side of a song from Wikipedia and Wikidata: who made it, for which film, when it came out and what it won.
// The browser asks them directly (both are free, need no key and let it keep each answer for a day).
const DAY = 24 * 60 * 60;
const plain = text => String(text || '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const base = title => plain(String(title || '').replace(/\s*[([].*$/, ''));
const nameOf = title => String(title || '').replace(/\s*[([].*$/, '').replace(/\s+[-–—]\s+.*$/, '').trim();
const filmOf = (title, album) => (`${title} ${album}`.match(/\bfrom\s+["“]?([^"”)\]]+)/i)?.[1] || nameOf(album)).trim();
const has = (text, words) => Boolean(words) && ` ${plain(text)} `.includes(` ${words} `);

// One question at a time: Wikipedia turns away bursts, and says how long to wait when it does.
let line = Promise.resolve();
const pause = ms => new Promise(resolve => { setTimeout(resolve, ms); });
function ask(host, params) {
  const url = `https://${host}/w/api.php?${new URLSearchParams({ format: 'json', formatversion: '2', origin: '*', maxage: DAY, smaxage: DAY, ...params })}`;
  const turn = line.then(async () => {
    let response = await fetch(url);
    const seconds = Number(response.headers.get('Retry-After')) || 5;
    if (response.status === 429 && seconds <= 20) { await pause(seconds * 1000 + 500); response = await fetch(url); }
    if (!response.ok) throw new Error(`${host} answered ${response.status}`);
    return response.json();
  });
  line = turn.catch(() => {});
  return turn;
}
const wikipedia = params => ask('en.wikipedia.org', params);
const wikidata = params => ask('www.wikidata.org', params);

const ARTIST = /\b(?:singer|songwriter|composer|musicians?|rapper|band|duo|trio|group|producer|dj|lyricist|vocalist|music director|girl group|boy band|guitarist|pianist)\b/i;
const KINDS = {
  song: /\b(?:song|single)\b/i,
  album: /\b(?:soundtrack|album|ep|extended play|mixtape|score)\b/i,
  film: /\b(?:film|movie|television series|tv series|web series)\b/i,
};

/** Page names worth asking for, most of which won't exist. */
export function pageNames({ title, album, artists, year }) {
  const [song, film, lead] = [nameOf(title), filmOf(title, album), artists[0]];
  return [...new Set([
    ...(song ? [song, `${song} (song)`, lead && `${song} (${lead} song)`] : []),
    ...(film ? [film, `${film} (soundtrack)`, `${film} (Original Motion Picture Soundtrack)`, `${film} (film)`, year && `${film} (${year} film)`, year && `${film} (${year} soundtrack)`, `${film} (album)`, lead && `${film} (${lead} album)`] : []),
    ...artists.slice(0, 5).flatMap((name, index) => [name, `${name} (singer)`, `${name} (musician)`, ...(index ? [] : [`${name} (composer)`, `${name} (rapper)`, `${name} (band)`])]),
  ].filter(Boolean).map(name => name.replace(/[|#<>[\]{}]/g, ' ').replace(/\b(\p{Lu})\.(?=\p{Lu})/gu, '$1. ').trim()))].slice(0, 50);
}

/** Which of the pages are this song, its album, its film and its artists. A shared name is not enough: the page must also name an artist or the right year. */
export function choosePages(pages, { title, album, artists, year }) {
  const [song, film] = [plain(nameOf(title)), plain(filmOf(title, album))];
  const names = artists.map(plain).filter(Boolean);
  const found = { artists: [] };
  const about = page => `${page.description || ''} ${page.extract || ''}`;
  const known = page => names.some(name => has(about(page), name));
  // A film's songs come out in its year or the one before; the exact year wins between two films of one name.
  const sameYear = page => { const said = Number(page.description?.match(/\b(?:19|20)\d\d\b/)?.[0]); return said && year ? Math.max(0, 1 - Math.abs(said - year) / 2) : 0; };
  const isKind = (kind, page) => KINDS[kind].test(page.description || '') || (kind === 'song' && /\bis an? [^.]{0,160}\b(?:song|single)\b/i.test((page.extract || '').slice(0, 400)));
  const called = (page, name) => Boolean(name) && [page.title, ...(page.aliases || [])].some(alias => base(alias) === name);
  const pick = (kind, name, fits) => pages.filter(page => isKind(kind, page) && called(page, name) && fits(page))
    .sort((a, b) => (known(b) * 2 + sameYear(b)) - (known(a) * 2 + sameYear(a)))[0];
  found.song = pick('song', song, page => known(page) || (film !== song && has(about(page), film)));
  found.album = pick('album', film, page => !KINDS.song.test(page.description) && (known(page) || sameYear(page)));
  found.film = pick('film', film, page => !KINDS.album.test(page.description) && (known(page) || sameYear(page)));
  // Two films of one name: the soundtrack has to say it belongs to the chosen one.
  const filmYear = found.film?.description?.match(/\b(?:19|20)\d\d\b/)?.[0];
  if (found.album && filmYear && pages.filter(page => isKind('film', page) && called(page, film)).length > 1 && !about(found.album).includes(filmYear)) found.album = undefined;
  for (const name of artists) {
    const page = pages.find(item => called(item, plain(name)) && ARTIST.test(item.description || '') && !KINDS.song.test(item.description) && !KINDS.album.test(item.description) && !/\bfilm\b(?! (?:score|composer|music|actor|producer))/i.test(item.description));
    if (page && !found.artists.includes(page)) found.artists.push(page);
  }
  return found;
}

async function readPages(params) {
  const { query = {} } = await wikipedia({ action: 'query', prop: 'description|extracts|pageprops', ppprop: 'wikibase_item|disambiguation', exintro: 1, explaintext: 1, exlimit: 20, ...params });
  const moved = [...(query.normalized || []), ...(query.redirects || [])];
  return (query.pages || []).filter(page => !page.missing && !page.invalid && !('disambiguation' in (page.pageprops || {})))
    .map(page => ({ ...page, aliases: moved.filter(step => step.to === page.title).map(step => step.from) }));
}

const NOISE = 'sup.reference, style, script, .mw-editsection, .noprint, .mw-ref, [style*="display:none"], [style*="display: none"]';
function textOf(element) {
  const copy = element.cloneNode(true);
  copy.querySelectorAll(NOISE).forEach(node => node.remove());
  copy.querySelectorAll('br, li').forEach(node => node.before('\n'));
  return copy.textContent.replace(/\[[a-z\d]+\]/gi, '').split('\n').map(part => part.replace(/\s+/g, ' ').trim().replace(/^[•·,]\s*|,$/g, '')).filter(Boolean).join(', ').replace(/,\s*(?=[(&])| (?=,)/g, match => (match === ' ' ? '' : ' ')).replace(/\( /g, '(').replace(/ \)/g, ')').replace(/:,/g, ':');
}

/** Cells laid out as the reader sees them: a cell that spans rows or columns is repeated in each. */
export function layOut(rows) {
  const grid = [];
  rows.forEach((cells, y) => {
    grid[y] ||= [];
    let x = 0;
    for (const { text, rows: down = 1, columns = 1 } of cells) {
      while (grid[y][x] !== undefined) x += 1;
      for (let dy = 0; dy < Math.min(down, rows.length - y); dy += 1) for (let dx = 0; dx < columns; dx += 1) (grid[y + dy] ||= [])[x + dx] = text;
      x += columns;
    }
  });
  return grid;
}

const COLUMNS = { result: /^(?:result|outcome|status)/i, category: /categor|^award$/i, who: /nominee|recipient|nominated|winner|work/i, date: /year|date/i, award: /award|ceremony|organi[sz]ation|association|event/i };
/** Rows of an awards table as { award, year, category, who, won }; other tables give nothing. */
export function readAwards(grid) {
  const [head = [], ...rows] = grid;
  const at = {};
  const taken = new Set();
  const place = (key, test) => { const index = head.findIndex((text, column) => !taken.has(column) && test.test(text || '')); if (index >= 0) { at[key] = index; taken.add(index); } };
  place('result', COLUMNS.result);
  place('category', /categor/i);
  place('who', COLUMNS.who);
  place('award', COLUMNS.award);
  place('date', COLUMNS.date);
  if (at.result === undefined || at.award === undefined) return [];
  return rows.map(row => {
    const [award, category, who, result, date] = ['award', 'category', 'who', 'result', 'date'].map(key => (at[key] === undefined ? '' : row[at[key]] || ''));
    return { award, category, who, won: /^(?:won|winner)/i.test(result), placed: /^(?:won|winner|nominat)/i.test(result), year: `${date} ${award}`.match(/\b(?:19|20)\d\d\b/)?.[0] || '' };
  }).filter(row => row.placed && row.award);
}

/** The first few sentences, whole ones only. */
export function opening(text, most = 420) {
  let short = '';
  for (const sentence of text.split(/(?<=[a-z\d)”"][.!?])\s+(?=[\p{Lu}"“])/u)) { if (short && short.length + sentence.length > most) break; short += `${short && ' '}${sentence}`; }
  return short;
}

function readArticle(html) {
  const page = new DOMParser().parseFromString(html, 'text/html');
  const box = page.querySelector('table.infobox');
  const facts = {};
  box?.querySelectorAll('tr').forEach(row => {
    const [label, value] = [row.querySelector('th'), row.querySelector('td')];
    if (label && value && !value.querySelector('table')) facts[plain(label.textContent)] ||= textOf(value).slice(0, 400);
  });
  const intro = [...page.querySelectorAll('.mw-parser-output > p')].map(textOf).find(text => text.length > 40) || '';
  const awards = [];
  let level = 0;
  page.querySelectorAll('h2, h3, h4, table.wikitable').forEach(node => {
    if (node.tagName !== 'TABLE') {
      const depth = Number(node.tagName[1]);
      if (/accolade|award|honou?r|recognition/i.test(node.textContent)) { if (!level || depth <= level) level = depth; } else if (level && depth <= level) level = 0;
    } else if (level) {
      awards.push(...readAwards(layOut([...node.rows].map(row => [...row.cells].map(cell => ({ text: textOf(cell), rows: cell.rowSpan || 1, columns: cell.colSpan || 1 }))))));
    }
  });
  return { facts, intro: opening(intro), awards };
}

const linkTo = title => `https://en.wikipedia.org/wiki/${encodeURIComponent(title.replace(/ /g, '_'))}`;
async function article(page, whole) {
  if (!page) return null;
  const { parse } = await wikipedia({ action: 'parse', page: page.title, prop: 'text', disableeditsection: 1, disablelimitreport: 1, ...(whole ? {} : { section: 0 }) });
  return { title: page.title, description: page.description || '', link: linkTo(page.title), ...readArticle(parse?.text || '') };
}

/** Awards Wikidata lists for a person or band, newest first. */
async function awardsOf(item) {
  if (!item) return [];
  const { claims = {} } = await wikidata({ action: 'wbgetclaims', entity: item, property: 'P166' });
  const won = (claims.P166 || []).map(claim => ({ id: claim.mainsnak?.datavalue?.value?.id, year: claim.qualifiers?.P585?.[0]?.datavalue?.value?.time?.slice(1, 5) || '' })).filter(award => award.id);
  if (!won.length) return [];
  const { entities = {} } = await wikidata({ action: 'wbgetentities', ids: [...new Set(won.map(award => award.id))].slice(0, 50).join('|'), props: 'labels', languages: 'en' });
  return won.map(award => ({ award: entities[award.id]?.labels?.en?.value || '', year: award.year })).filter(award => /^[^a-z]/.test(award.award)).sort((a, b) => b.year.localeCompare(a.year));
}

const MUSIC = /music|song|lyric|singer|playback|score|album|track|vocal|sound/i;
/** The awards worth showing for this song, its own first, then wins before nominations. */
export function sortAwards(awards, title) {
  const song = plain(nameOf(title));
  const seen = new Set();
  return awards.filter(row => MUSIC.test(`${row.category} ${row.award}`) || has(row.who, song))
    .filter(row => { const key = [row.award, row.year, row.category, row.who].map(plain).join('|'); return !seen.has(key) && seen.add(key); })
    .map(row => ({ ...row, who: row.who.replace(/\s*[–—-]\s*\(/g, ' ('), own: has(`${row.who} ${row.category}`, song) }))
    .sort((a, b) => (b.own - a.own) || (b.won - a.won));
}

const told = new Map();
/** Calls `tell` with more of the story as each part arrives. Failed lookups are asked again next time. */
export async function tellStory(query, tell) {
  const key = JSON.stringify(query);
  const story = told.get(key) || {};
  if (story.done) { tell({ ...story }); return; }
  const add = part => { Object.assign(story, part); tell({ ...story }); };
  let pages = await readPages({ titles: pageNames(query).join('|'), redirects: 1 });
  let chosen = choosePages(pages, query);
  if (!chosen.song && !chosen.album && !chosen.film) {
    pages = [...pages, ...await readPages({ generator: 'search', gsrsearch: `${nameOf(query.title)} ${filmOf(query.title, query.album)} ${query.artists[0] || ''}`.trim(), gsrlimit: 8 })];
    chosen = choosePages(pages, query);
  }
  add({ others: chosen.artists.slice(1).map(page => ({ name: page.title, description: page.description, link: linkTo(page.title) })) });
  const own = !chosen.song ? null : await article(chosen.song, true);
  // A song's own page often leaves out who the award went to: it is the song.
  const won = (own?.awards || []).map(row => ({ ...row, who: row.who || nameOf(query.title) }));
  if (own) add({ song: own, awards: sortAwards(won, query.title) });
  const album = await article(chosen.album, true);
  if (album) add({ album, awards: sortAwards([...won, ...album.awards], query.title) });
  const film = await article(chosen.film, !album);
  if (film) add({ film, awards: sortAwards([...won, ...(album?.awards || []), ...film.awards], query.title) });
  const [lead] = chosen.artists;
  if (lead) {
    add({ artist: await article(lead, false) });
    add({ artistAwards: await awardsOf(lead.pageprops?.wikibase_item) });
  }
  add({ done: true });
  told.set(key, story);
}
