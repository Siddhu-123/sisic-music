/**
 * Names a region of the Galaxy after what its songs measurably share.
 *
 * Every candidate (style, feel, language, artist) is scored with the phi coefficient: how well "has this trait"
 * predicts "is in this region". A trait that is common everywhere scores near zero, and so does one that only a
 * few songs here have. A region where nothing passes gets no name: an empty label, never a guess.
 */
export const FEEL_WORDS = {
  calm: 'Calm', energetic: 'High-energy', upbeat: 'Upbeat', sad: 'Sad', acoustic: 'Acoustic',
  instrumental: 'Instrumental', 'bass-heavy': 'Bass-heavy',
};
const MIN_SHARE = 0.5; // a name must be true for at least half of the region's songs
const MIN_NAME_PHI = 0.25;
const MIN_DETAIL_PHI = 0.15;
const MIN_LIFT = 1.4;
const MIN_LANGUAGE_SHARE = 0.6;
const SECOND_STYLE_SHARE = 0.12;
const SECOND_STYLE_GAIN = 0.03;

const lowerFirst = text => (/^[A-Z][a-z]/.test(text) ? text[0].toLowerCase() + text.slice(1) : text);
const listOf = value => (Array.isArray(value) ? value : []);

/** What is known about one song. Title words are never used: "soundtrack" in an album name is not a sound. */
export function songTraits(song = {}) {
  const styles = listOf(song.styles).length
    ? song.styles
    : String(song.genre || '').split(/[,/|;]+/).map(item => item.trim()).filter(Boolean).slice(0, 3);
  const artist = String(song.artist || '').split(/\s*(?:[,;&]|\b(?:feat(?:uring)?|ft)\b\.?)\s*/i)[0].trim();
  return {
    style: [...new Set(styles)],
    feel: listOf(song.feel).filter(name => FEEL_WORDS[name]),
    language: song.language ? [song.language] : [],
    artist: artist && !/^unknown artist$/i.test(artist) ? [artist] : [],
  };
}

function score(inside, regionSize, everywhere, total) {
  const outside = everywhere - inside;
  const rest = total - regionSize;
  const share = regionSize ? inside / regionSize : 0;
  const elsewhere = rest ? outside / rest : 0;
  const spread = Math.sqrt(regionSize * rest * everywhere * (total - everywhere));
  const phi = spread ? (inside * (rest - outside) - outside * (regionSize - inside)) / spread : (rest ? 0 : share);
  return { share, phi, lift: elsewhere ? share / elsewhere : (inside ? Infinity : 0) };
}

/** songGroups: one array of songs per region. Returns [{ label, facts: [{ label, share }] }] in the same order. */
export function describeRegions(songGroups = []) {
  const groups = songGroups.map(songs => songs.map(songTraits));
  const total = groups.reduce((sum, songs) => sum + songs.length, 0);
  const tally = songs => {
    const counts = { style: new Map(), feel: new Map(), language: new Map(), artist: new Map() };
    for (const traits of songs) for (const kind of Object.keys(counts)) for (const name of traits[kind]) counts[kind].set(name, (counts[kind].get(name) || 0) + 1);
    return counts;
  };
  const all = tally(groups.flat());

  const regions = groups.map(songs => {
    const counts = tally(songs);
    const rank = kind => [...counts[kind]]
      .map(([name, count]) => ({ kind, name, ...score(count, songs.length, all[kind].get(name), total) }))
      .sort((a, b) => b.phi - a.phi || b.share - a.share);
    const has = names => traits => traits.style.some(name => names.includes(name));
    const measure = names => score(songs.filter(has(names)).length, songs.length, groups.reduce((sum, list) => sum + list.filter(has(names)).length, 0), total);

    // The style, plus a second one only when the two together describe the region clearly better than one.
    const styles = rank('style');
    const clear = item => item && item.share >= MIN_SHARE && item.phi >= MIN_NAME_PHI;
    let names = styles.length ? [styles[0].name] : [];
    let style = styles.length ? measure(names) : null;
    for (const extra of styles.slice(1, 5).filter(item => item.share >= SECOND_STYLE_SHARE && item.lift >= MIN_LIFT)) {
      const pair = [styles[0].name, extra.name];
      const both = measure(pair);
      const needed = names.length > 1 ? style.phi : style.phi + SECOND_STYLE_GAIN;
      if (both.phi > needed || (!clear(style) && clear(both))) { names = pair; style = both; }
    }
    const details = [...rank('feel'), ...rank('language')]
      .filter(item => item.share >= (item.kind === 'language' ? MIN_LANGUAGE_SHARE : MIN_SHARE) && item.phi >= MIN_DETAIL_PHI && item.lift >= MIN_LIFT);
    const artist = rank('artist').find(clear);
    return { names: clear(style) ? names : [], style, artist, details, spare: [...rank('feel'), ...rank('language')] };
  });

  const nameOf = ({ names, artist, details }) => {
    const feel = details.find(item => item.kind === 'feel');
    const language = details.find(item => item.kind === 'language');
    const style = names.length > 1 ? `${names[0]} and ${lowerFirst(names[1])}` : names[0];
    let base = '';
    if (style) base = feel ? `${FEEL_WORDS[feel.name]} ${lowerFirst(style)}` : style;
    else if (feel && feel.phi >= MIN_NAME_PHI) base = `${FEEL_WORDS[feel.name]} songs`;
    else if (artist) return artist.name;
    else if (language && language.phi >= MIN_NAME_PHI) return `${language.name} songs`;
    return base && language ? `${base} · ${language.name}` : base;
  };

  const labels = regions.map(nameOf);
  // Two regions with one name: add what most sets each apart from the other, when something does.
  labels.forEach((label, index) => {
    const twins = labels.map((other, at) => (other === label && at !== index ? at : -1)).filter(at => at >= 0);
    if (!label || !twins.length) return;
    const shareIn = (at, item) => regions[at].spare.find(other => other.kind === item.kind && other.name === item.name)?.share || 0;
    const detail = regions[index].spare
      .filter(item => !regions[index].details.includes(item) && item.share >= 0.3)
      .map(item => ({ item, gap: Math.min(...twins.map(at => item.share - shareIn(at, item))) }))
      .filter(({ gap }) => gap >= 0.1)
      .sort((a, b) => b.gap - a.gap)[0]?.item;
    if (detail) regions[index].extra = detail.kind === 'feel' ? lowerFirst(FEEL_WORDS[detail.name]) : detail.name;
  });

  return regions.map((region, index) => ({
    label: region.extra ? `${labels[index]} · ${region.extra}` : labels[index],
    facts: labels[index] ? [
      ...(region.names.length ? [{ label: region.names.map((name, at) => (at ? lowerFirst(name) : name)).join(' or '), share: region.style.share }] : []),
      ...region.details.slice(0, 3).map(item => ({ label: FEEL_WORDS[item.name] || item.name, share: item.share })),
    ] : [],
  }));
}
