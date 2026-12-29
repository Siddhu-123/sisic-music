import { getSongKey, normalizeText } from '../songIdentity.js';
import {
  buildContextualTasteProfile,
  currentSessionEvents,
  rankContextualSongs,
} from './contextualRecommendationService.js';
import {
  buildArtistMix, buildDailyMixes, buildDecadeMix, buildGenreMix, buildMoodMix, buildNicheMix,
  buildTextMix,
} from './mixEngine.js';
import { GEMMA2_MODEL, queryTextVector } from './gemmaVectors.js';
import { quoted } from '../utils/format.js';
import { computeAffinities, createSessionSteer, outcomeWeight } from './behaviourLearning.js';

const withPlainTerms = rules => rules.map(([label, terms]) => [label, terms.map(normalizeText)]);
const GENRE_RULES = withPlainTerms([
  ['Pop', ['pop', 'dance pop', 'synthpop']],
  ['Electronic', ['electronic', 'edm', 'house', 'techno', 'trance', 'synth', 'drum and bass']],
  ['Hip-hop', ['hip hop', 'hip-hop', 'rap', 'trap', 'drill']],
  ['Rock', ['rock', 'metal', 'punk', 'grunge', 'indie rock']],
  ['R&B', ['r&b', 'rnb', 'soul', 'neo soul']],
  ['Jazz', ['jazz', 'blues', 'swing']],
  ['Classical', ['classical', 'orchestral', 'symphony', 'opera']],
  ['Country', ['country', 'folk', 'americana']],
  ['Latin', ['latin', 'reggaeton', 'salsa', 'afrobeats']],
  ['Ambient', ['ambient', 'lofi', 'lo-fi', 'chillhop']],
]);

const MOOD_RULES = withPlainTerms([
  ['Chill', ['chill', 'lofi', 'lo-fi', 'slowed', 'reverb', 'ambient', 'calm', 'soft', 'rain']],
  ['Energy', ['energy', 'energetic', 'club', 'dance', 'workout', 'bass', 'phonk', 'party']],
  ['Focus', ['focus', 'instrumental', 'study', 'piano', 'soundtrack', 'theme']],
  ['Late night', ['night', 'midnight', 'after hours', 'moon', 'dream']],
  ['Romantic', ['love', 'heart', 'romance', 'valentine']],
  ['Melancholic', ['sad', 'melancholy', 'blue', 'rainy', 'lonely']],
  ['Uplifting', ['sun', 'summer', 'happy', 'uplifting', 'morning', 'bright']],
]);

// Fallback labels mean "no match", so they never name a mix or a filter chip.
const GENERIC_FACETS = new Set(['Open format', 'Discovery']);

function songText(song = {}) {
  return normalizeText([
    song.track,
    song.artist,
    song.album,
    song.genre,
    song.description,
    song.lyrics,
  ].filter(Boolean).join(' '));
}

function splitMetadataGenres(value = '') {
  return String(value)
    .split(/[,/|;&]+/)
    .map(item => item.trim())
    .filter(Boolean)
    .slice(0, 3);
}

function matchedLabels(song, rules, fallback) {
  const text = songText(song);
  const labels = [];
  for (const [label, terms] of rules) {
    if (terms.some(term => text.includes(term))) labels.push(label);
  }
  return labels.length ? [...new Set(labels)] : fallback;
}

// Per-song facet labels are pure functions of the (immutable) song record, so memoise on object identity.
const genreCache = new WeakMap();
const moodCache = new WeakMap();

function memoBySong(cache, song, compute) {
  if (!song || typeof song !== 'object') return compute(song);
  let value = cache.get(song);
  if (!value) { value = compute(song); cache.set(song, value); }
  return value;
}

export function getSongGenres(song = {}) {
  return memoBySong(genreCache, song, computeSongGenres);
}

function computeSongGenres(song = {}) {
  // Measured from the audio when we have it; words in a title only fill in for songs not measured yet.
  if (song.styles?.length) return song.styles;
  const metadataGenres = splitMetadataGenres(song.genre);
  const matched = matchedLabels(song, GENRE_RULES, []);
  const labels = [...metadataGenres, ...matched].map(label => String(label).trim()).filter(Boolean);
  return labels.length ? [...new Set(labels)].slice(0, 3) : ['Open format'];
}

export function getSongMoods(song = {}) {
  return memoBySong(moodCache, song, computeSongMoods);
}

const FEEL_MOODS = { calm: 'Chill', energetic: 'Energy', upbeat: 'Uplifting', sad: 'Melancholic', instrumental: 'Focus' };
const MEASURED_MOODS = new Set(Object.values(FEEL_MOODS));

function computeSongMoods(song = {}) {
  const worded = matchedLabels(song, MOOD_RULES, []);
  const labels = song.styles?.length
    ? [...song.feel.map(name => FEEL_MOODS[name]).filter(Boolean), ...worded.filter(label => !MEASURED_MOODS.has(label))]
    : worded;
  return labels.length ? labels : ['Discovery'];
}

export function isStreamableSong(song = {}) {
  return Boolean(song.driveFileId);
}

const emptyQueryRankCache = new WeakMap();
const facetCache = new WeakMap();
const searchTextCache = new WeakMap();

function searchText(song) {
  return memoBySong(searchTextCache, song, item => {
    const track = normalizeText(item.track || '');
    const artist = normalizeText(item.artist || '');
    const album = normalizeText(item.album || '');
    const facets = normalizeText([...getSongGenres(item), ...getSongMoods(item), item.language].filter(Boolean).join(' '));
    return { track, artist, album, facets, fields: `${track} ${artist} ${album} ${facets}`.trim() };
  });
}

/** How many of these (already normalised) words the song's title, artist, album or tags contain. */
export function countMatchingWords(song, words) {
  const { fields } = searchText(song);
  return words.filter(word => fields.includes(word)).length;
}

export function rankedExploreSearch(query = '', songs = []) {
  const normalizedQuery = normalizeText(query);
  const queryTokens = normalizedQuery.split(' ').filter(token => token.length >= 2);
  if (!queryTokens.length) {
    // Same input array => same ranking; callers treat the result as read-only.
    const cached = emptyQueryRankCache.get(songs);
    if (cached) return cached;
    const ranked = [...songs].sort((a, b) => (
      (Number(b.playCount) || 0) - (Number(a.playCount) || 0)
      || Number(b.lastPlayedAt || b.updatedAt || 0) - Number(a.lastPlayedAt || a.updatedAt || 0)
      || String(a.track || '').localeCompare(String(b.track || ''))
    ));
    emptyQueryRankCache.set(songs, ranked);
    return ranked;
  }
  const source = [...songs];

  return source
    .map(song => {
      const { track, artist, album, facets, fields } = searchText(song);
      let score = 0;
      if (track === normalizedQuery) score += 150;
      if (artist === normalizedQuery) score += 130;
      if (track.startsWith(normalizedQuery)) score += 90;
      if (artist.startsWith(normalizedQuery)) score += 75;
      if (fields.includes(normalizedQuery)) score += 36;
      for (const token of queryTokens) {
        if (track.includes(token)) score += 28;
        else if (artist.includes(token)) score += 23;
        else if (album.includes(token)) score += 14;
        else if (facets.includes(token)) score += 12;
      }
      return { song, score };
    })
    .filter(item => item.score > 0)
    .sort((a, b) => b.score - a.score || (Number(b.song.playCount) || 0) - (Number(a.song.playCount) || 0))
    .map(item => item.song);
}

export function filterExploreSongs(songs = [], { genre = '', mood = '', availability = 'all' } = {}) {
  const plain = new Map(); // a handful of labels, thousands of songs
  const isLabel = wanted => {
    const target = normalizeText(wanted);
    return value => {
      if (!plain.has(value)) plain.set(value, normalizeText(value));
      return plain.get(value) === target;
    };
  };
  const isGenre = isLabel(genre), isMood = isLabel(mood);
  return songs.filter(song => {
    if (genre && !getSongGenres(song).some(isGenre)) return false;
    if (mood && !getSongMoods(song).some(isMood)) return false;
    if (availability === 'ready' && !isStreamableSong(song)) return false;
    return true;
  });
}

export const EXPLORE_PAGE_SIZE = 48;

// Returns the first `limit` songs plus the numbers a label needs, so "Showing X of Y" always matches the list.
export function pageExploreSongs(songs = [], limit = EXPLORE_PAGE_SIZE) {
  const list = Array.isArray(songs) ? songs : [];
  const size = Math.max(0, Math.floor(Number(limit)) || 0);
  const items = list.slice(0, size);
  return { items, total: list.length, shown: items.length, hasMore: items.length < list.length };
}

export function getExploreFacets(songs = [], type = 'genre', limit = 8) {
  let perSongs = facetCache.get(songs);
  if (!perSongs) { perSongs = new Map(); facetCache.set(songs, perSongs); }
  const cacheKey = `${type}:${limit}`;
  if (!perSongs.has(cacheKey)) perSongs.set(cacheKey, computeExploreFacets(songs, type, limit));
  return perSongs.get(cacheKey);
}

function computeExploreFacets(songs, type, limit) {
  const labelsForSong = type === 'mood' ? getSongMoods : getSongGenres;
  const counts = new Map();
  for (const song of songs) {
    for (const label of labelsForSong(song)) if (!GENERIC_FACETS.has(label)) counts.set(label, (counts.get(label) || 0) + 1);
  }
  return [...counts.entries()]
    .sort(([, a], [, b]) => b - a)
    .slice(0, limit)
    .map(([label, count]) => ({ label, count }));
}

export async function buildExploreTextMix(text, ctx = {}, serviceOptions = {}) {
  const query = String(text || '').trim();
  if (!query) return { id: 'text-mix', title: 'Inspired by your search', songs: [] };
  const result = await queryTextVector({ ...serviceOptions, text: query });
  const textVector = result?.vector || result?.textVector;
  const source = ctx.gemmaVectors || ctx.vectors;
  const model = result?.model || GEMMA2_MODEL;
  const gemmaVectors = new Map([...(source || [])].filter(([, row]) => (row.embeddingModel || GEMMA2_MODEL) === model));
  const songs = textVector ? buildTextMix(textVector, { ...ctx, gemmaVectors, vectors: null }, { size: serviceOptions.size || 40 }) : [];
  return { id: `text-${normalizeText(query)}`, title: `Inspired by ${quoted(query)}`, subtitle: 'Expanded from your search with EmbeddingGemma', songs };
}

function songKey(song) {
  return song.songKey || getSongKey(song);
}

function dominantFacet(songs, getLabels) {
  const counts = new Map();
  for (const song of songs) {
    for (const label of getLabels(song)) if (!GENERIC_FACETS.has(label)) counts.set(label, (counts.get(label) || 0) + Math.max(1, Number(song.playCount) || 0));
  }
  return [...counts.entries()].sort(([, a], [, b]) => b - a)[0]?.[0] || '';
}

export function buildExploreMixes(songs = [], {
  playbackEvents = [],
  likedSongKeys = [],
  now = Date.now(),
  currentContext,
  gemmaVectors,
  affinities,
  textVector,
  textVectorModel = GEMMA2_MODEL,
} = {}) {
  const pool = songs.filter(song => songKey(song));
  const liked = new Set(likedSongKeys);
  const starts = playbackEvents.filter(event => ['playback-start', 'playback-resume'].includes(event.eventType));
  const playCountByKey = new Map();
  for (const event of starts) {
    if (event.songKey) playCountByKey.set(event.songKey, (playCountByKey.get(event.songKey) || 0) + 1);
  }
  const hasGemma = gemmaVectors instanceof Map && gemmaVectors.size > 0;
  const firstGemmaRow = hasGemma ? gemmaVectors.values().next().value : null;
  const dimensions = firstGemmaRow?.vector?.length || null;
  const targetModel = firstGemmaRow?.embeddingModel || GEMMA2_MODEL;
  const sessionSteer = hasGemma ? createSessionSteer() : null;
  if (sessionSteer) currentSessionEvents(playbackEvents).forEach(event => {
    const vector = gemmaVectors.get(event.songKey)?.vector;
    const weight = outcomeWeight(event);
    if (vector && weight) sessionSteer.observe(vector, weight);
  });
  const profile = buildContextualTasteProfile(pool, playbackEvents, {
    now, currentContext, likedSongKeys: liked, gemmaVectors,
    ...(hasGemma ? { targetSpace: 'gemma', targetModel, targetDimensions: dimensions } : {}),
  });
  const ranked = rankContextualSongs(pool, {
    profile,
    likedSongKeys: liked,
    playCountByKey,
    now,
    limit: pool.length,
    ...(hasGemma ? { gemmaVectors, sessionSteer } : {}),
  });
  const topMood = dominantFacet(ranked.slice(0, 30), getSongMoods);
  const topGenre = dominantFacet(ranked.slice(0, 30), getSongGenres);
  const moodSongs = topMood ? ranked.filter(song => getSongMoods(song).includes(topMood)) : [];
  const genreSongs = topGenre ? ranked.filter(song => getSongGenres(song).includes(topGenre)) : [];
  const notReady = ranked.filter(song => !isStreamableSong(song));
  const suggestions = ranked.filter(song => (Number(song.playCount) || 0) === 0 || !isStreamableSong(song));

  const mixes = [
    { id: 'your-taste', title: 'Your taste', subtitle: 'Closest to what you play', songs: ranked.slice(0, 12) },
    topMood ? { id: `mood-${normalizeText(topMood)}`, title: `${topMood} mode`, subtitle: 'Built from the way you listen', songs: moodSongs.slice(0, 12) } : null,
    topGenre ? { id: `genre-${normalizeText(topGenre)}`, title: `${topGenre} shelf`, subtitle: 'A focused library mix', songs: genreSongs.slice(0, 12) } : null,
    notReady.length ? { id: 'not-ready', title: 'Not ready yet', subtitle: 'Request these and your Mac will fetch them', songs: notReady.slice(0, 12) } : null,
  ].filter(mix => mix?.songs?.length);

  if (gemmaVectors instanceof Map && gemmaVectors.size) {
    // Affinities once for all mixes; size 12 keeps each flow ordering small.
    const context = { songs: pool, gemmaVectors, affinities: affinities || computeAffinities(playbackEvents, { now: new Date(now) }), events: playbackEvents, now, textVector: textVectorModel === targetModel ? textVector : null, size: 12, timeBudgetMs: 150 };
    const artists = [...new Set(ranked.map(song => song.artist).filter(Boolean))].slice(0, 2);
    const decades = [...new Set(pool.map(song => Math.floor(Number(song.year || String(song.releaseDate || '').slice(0, 4)) / 10) * 10).filter(Number.isFinite))].sort((a, b) => b - a).slice(0, 2);
    for (const artist of artists) mixes.push({ id: `artist-${normalizeText(artist)}`, title: `${artist} mix`, subtitle: 'Artist essentials and close matches', songs: buildArtistMix(artist, context, { size: 12 }).slice(0, 12) });
    for (const decade of decades) mixes.push({ id: `decade-${decade}`, title: `${decade}s mix`, subtitle: 'A decade, expanded by sound', songs: buildDecadeMix(decade, context).slice(0, 12) });
    for (const genre of [topGenre].filter(Boolean)) mixes.push({ id: `gemma-genre-${normalizeText(genre)}`, title: `${genre} mix`, subtitle: 'Expanded by sound', songs: buildGenreMix(genre, context).slice(0, 12) });
    for (const mood of [topMood].filter(Boolean)) mixes.push({ id: `gemma-mood-${normalizeText(mood)}`, title: `${mood} mix`, subtitle: 'Expanded by sound', songs: buildMoodMix(mood, context).slice(0, 12) });
    mixes.push(...buildDailyMixes(context, { count: 3, size: 12 }));
    mixes.push({ id: 'niche', title: 'Deep cuts', subtitle: 'Less familiar corners of your library', songs: buildNicheMix(context).slice(0, 12) });
  }

  return {
    mixes: mixes.filter(mix => mix.songs.length),
    suggestions: (suggestions.length ? suggestions : ranked).slice(0, 12),
    topMood,
    topGenre,
    hasTasteSignal: Boolean(profile.hasSignal || liked.size || pool.some(song => Number(song.playCount) > 0)),
  };
}
