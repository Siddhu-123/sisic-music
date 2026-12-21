import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Compass, Music2, Search, Sparkles } from 'lucide-react';
import { AsyncArtworkImage } from './Components.jsx';
import { CompactShelf, PhoneSheet } from './PhoneLayout.jsx';
import { useCompactLayout } from '../hooks/useCompactLayout.js';
import {
  EXPLORE_PAGE_SIZE,
  buildExploreMixes,
  filterExploreSongs,
  getExploreFacets,
  pageExploreSongs,
  rankedExploreSearch,
} from '../services/exploreService.js';
import { buildLongMix } from '../services/mixEngine.js';
import { startRadio } from '../services/infiniteRadio.js';
import { computeDevilMix } from '../services/devilMixClient.js';
import { afterPaint, createResultCache, songRankingSignature } from '../services/exploreCache.js';

const EMPTY_LIST = [];
const shellCache = new WeakMap();
const mixCache = createResultCache(4);

function computeShell(browseSongs) {
  const genres = getExploreFacets(browseSongs, 'genre');
  const moods = getExploreFacets(browseSongs, 'mood');
  const shelves = genres.slice(0, 4).map(facet => ({
    ...facet,
    songs: filterExploreSongs(browseSongs, { genre: facet.label }).slice(0, 10),
  })).filter(shelf => shelf.songs.length);
  const shell = { genres, moods, shelves };
  shellCache.set(browseSongs, shell);
  return shell;
}

function hueFromLabel(label = '') {
  return [...label].reduce((total, character) => total + character.charCodeAt(0), 0) % 360;
}

function SongRail({ title, subtitle, songs, renderSong }) {
  if (!songs.length) return null;
  return (
    <section className="explore-section">
      <div className="explore-section__heading">
        <div>
          <h2>{title}</h2>
          {subtitle && <p>{subtitle}</p>}
        </div>
      </div>
      <CompactShelf items={songs} renderItem={song => renderSong(song, songs)} />
    </section>
  );
}

export function ExploreView({
  browseSongs = [],
  librarySongs = [],
  playbackEvents = [],
  gemmaVectors,
  likedSongKeys = [],
  catalogueLoading = false,
  renderSong,
  onRecommendationShown,
  onPlayMix,
}) {
  const [query, setQuery] = useState('');
  const [genre, setGenre] = useState('');
  const [mood, setMood] = useState('');
  const [availability, setAvailability] = useState('all');
  // How many result rows are shown; tied to the filter key so any new search or filter starts at one page again.
  const [pageState, setPageState] = useState({ key: '', limit: EXPLORE_PAGE_SIZE });
  const [activeMixId, setActiveMixId] = useState('');
  const [devilMixBusy, setDevilMixBusy] = useState(false);
  const isCompact = useCompactLayout();
  const [filtersOpen, setFiltersOpen] = useState(false);
  const devilMixBusyRef = useRef(false);

  // Heavy derived data is computed after first paint and cached across mounts (module-level), so a
  // revisit with unchanged inputs shows everything on the first render.
  // While a fresh result is pending, the previous one stays on screen.
  const [lastShell, setLastShell] = useState(null);
  const cachedShell = shellCache.get(browseSongs);
  const shell = cachedShell || lastShell;
  useEffect(() => {
    if (shellCache.has(browseSongs)) return undefined;
    return afterPaint(() => setLastShell(computeShell(browseSongs)));
  }, [browseSongs]);
  const genres = shell?.genres || EMPTY_LIST;
  const moods = shell?.moods || EMPTY_LIST;
  const genreShelves = shell?.shelves || EMPTY_LIST;

  // playbackEvents is a new array on every Dexie change (outbox, impressions); rebuild mixes
  // (~0.75 s at 5,000 songs) only when the listening outcomes they learn from change.
  const outcomeSignature = useMemo(() => {
    const outcomes = (playbackEvents || []).filter(event => event?.eventType !== 'recommendation-shown');
    const last = outcomes.reduce((latest, event) => (String(event.createdAt || '') > latest ? String(event.createdAt) : latest), '');
    return `${outcomes.length}:${last}`;
  }, [playbackEvents]);
  // A new immutable library snapshot invalidates mixes.
  const songSignature = songRankingSignature(librarySongs);
  const likedSignature = useMemo(() => (likedSongKeys || []).join('\u0002'), [likedSongKeys]);
  const gemmaForMixes = gemmaVectors?.size ? gemmaVectors : undefined;
  const mixKey = [songSignature, outcomeSignature, likedSignature, gemmaForMixes];
  const [lastTaste, setLastTaste] = useState(null);
  const cachedTaste = mixCache.get(mixKey);
  const taste = cachedTaste || lastTaste;
  useEffect(() => {
    if (mixCache.get(mixKey)) return undefined;
    return afterPaint(() => {
      setLastTaste(mixCache.set(mixKey, buildExploreMixes(librarySongs, {
        playbackEvents,
        likedSongKeys,
        ...(gemmaForMixes ? { gemmaVectors: gemmaForMixes } : {}),
      })));
    });
  }, [songSignature, outcomeSignature, likedSignature, gemmaForMixes]); // eslint-disable-line react-hooks/exhaustive-deps
  const activeMix = taste?.mixes.find(mix => mix.id === activeMixId) || null;
  const isFiltering = Boolean(query || genre || mood || availability !== 'all' || activeMix);
  // Ranking and filtering only matter while a result list is on screen.
  const rankedSongs = useMemo(() => (isFiltering ? rankedExploreSearch(query, browseSongs) : EMPTY_LIST), [browseSongs, query, isFiltering]);
  const filteredSongs = useMemo(
    () => (isFiltering ? filterExploreSongs(rankedSongs, { genre, mood, availability }) : EMPTY_LIST),
    [availability, genre, mood, rankedSongs, isFiltering],
  );
  const resultFilterKey = [query, genre, mood, availability].join('\u0001');
  const resultLimit = pageState.key === resultFilterKey ? pageState.limit : EXPLORE_PAGE_SIZE;
  const resultPage = pageExploreSongs(filteredSongs, resultLimit);
  const impression = activeMix
    ? { surface: 'explore-mix', keys: activeMix.songs.slice(0, 50).map(song => song.songKey), sourceId: activeMix.id }
    : (!isFiltering && taste) ? { surface: 'explore-mixes', keys: taste.mixes.flatMap(mix => mix.songs).slice(0, 50).map(song => song.songKey), sourceId: '' } : null;
  const impressionSignature = impression ? `${impression.surface}|${impression.sourceId}|${impression.keys.join(',')}` : '';
  const lastImpressionRef = useRef('');
  useEffect(() => {
    // Log a list once when it is first shown or changes, not on every re-render.
    if (!impression || impressionSignature === lastImpressionRef.current) return;
    lastImpressionRef.current = impressionSignature;
    onRecommendationShown?.(impression.surface, impression.keys, impression.sourceId);
  }, [impressionSignature]); // eslint-disable-line react-hooks/exhaustive-deps


  const chooseMix = mix => {
    setActiveMixId(current => current === mix.id ? '' : mix.id);
    setQuery('');
    setGenre('');
    setMood('');
    setAvailability('all');
  };

  const playFlowMix = async kind => {
    const context = { songs: librarySongs, gemmaVectors, events: playbackEvents };
    let songs;
    let sourceId;
    if (kind === 'long') {
      songs = buildLongMix(context, { minutes: 180 });
      sourceId = '3-hour-flow';
    } else if (kind === 'devil') {
      if (devilMixBusyRef.current) return;
      devilMixBusyRef.current = true;
      setDevilMixBusy(true);
      try {
        songs = await computeDevilMix(context);
        if (songs.length) onPlayMix?.(songs, { sourceType: 'mix', sourceId: 'devil-mix' });
      } finally {
        devilMixBusyRef.current = false;
        setDevilMixBusy(false);
      }
      return;
    } else {
      const ranked = taste?.mixes.find(mix => mix.id === 'your-taste')?.songs || [];
      const seed = ranked.find(song => gemmaVectors?.has(song.songKey) && gemmaVectors.get(song.songKey)?.vector)
        || librarySongs.find(song => gemmaVectors?.has(song.songKey) && gemmaVectors.get(song.songKey)?.vector);
      if (!seed) return;
      songs = startRadio(context, seed.songKey).songs;
      sourceId = 'infinite-radio';
    }
    if (songs.length) onPlayMix?.(songs, { sourceType: 'mix', sourceId });
  };

  const activeFilterCount = [genre, mood, availability !== 'all'].filter(Boolean).length;
  const filterSection = (
      <section className="explore-filters" aria-label="Explore filters">
        <div className="explore-filter-row">
          <span>Genres</span>
          <button type="button" className={!genre ? 'explore-chip is-active' : 'explore-chip'} aria-pressed={!genre} onClick={() => setGenre('')}>All</button>
          {genres.map(facet => (
            <button
              key={facet.label}
              type="button"
              className={genre === facet.label ? 'explore-chip is-active' : 'explore-chip'}
              aria-pressed={genre === facet.label}
              title={`${facet.count.toLocaleString()} ${facet.count === 1 ? 'song' : 'songs'} in ${facet.label}`}
              onClick={() => { setGenre(current => current === facet.label ? '' : facet.label); setActiveMixId(''); }}
            >
              {facet.label}<small>{facet.count.toLocaleString()}<span className="navigation-sr-only"> {facet.count === 1 ? 'song' : 'songs'} in this genre</span></small>
            </button>
          ))}
        </div>
        <div className="explore-filter-row">
          <span>Moods</span>
          <button type="button" className={!mood ? 'explore-chip is-active' : 'explore-chip'} aria-pressed={!mood} onClick={() => setMood('')}>All</button>
          {moods.map(facet => (
            <button
              key={facet.label}
              type="button"
              className={mood === facet.label ? 'explore-chip is-active' : 'explore-chip'}
              aria-pressed={mood === facet.label}
              title={`${facet.count.toLocaleString()} ${facet.count === 1 ? 'song' : 'songs'} with ${facet.label} mood`}
              onClick={() => { setMood(current => current === facet.label ? '' : facet.label); setActiveMixId(''); }}
            >
              {facet.label}<small>{facet.count.toLocaleString()}<span className="navigation-sr-only"> {facet.count === 1 ? 'song' : 'songs'} with this mood</span></small>
            </button>
          ))}
        </div>
        <div className="explore-filter-row">
          <span>Library</span>
          {[
            ['all', 'All saved'],
            ['ready', 'Ready to play'],
          ].map(([value, label]) => (
            <button key={value} type="button" className={availability === value ? 'explore-chip is-active' : 'explore-chip'} aria-pressed={availability === value} onClick={() => { setAvailability(value); setActiveMixId(''); }}>{label}</button>
          ))}
        </div>
      </section>
  );

  return (
    <div className="explore-view">
      <header className="explore-hero">
        <div>
          <span className="explore-hero__eyebrow"><Compass size={15} /> DISCOVER YOUR LIBRARY</span>
          <h1 className="main-view__title">Explore</h1>
          <p>Search, filter, and listen through collections built from your own music.</p>
        </div>
        <div className="search-box explore-search-box">
          <Search size={18} className="search-box__icon" />
          <input
            type="search"
            placeholder="Search Explore…"
            aria-label="Search Explore by song, artist, album, or mood"
            value={query}
            onChange={event => { setQuery(event.target.value); setActiveMixId(''); }}
            autoComplete="off"
          />
        </div>
        {isCompact && (
          <div className="explore-phone-filters">
            <button type="button" className="explore-chip explore-filters-trigger" aria-haspopup="dialog" onClick={() => setFiltersOpen(true)}>
              Filters{activeFilterCount ? ` (${activeFilterCount})` : ''}
            </button>
            {genre && <button type="button" className="explore-chip is-active" onClick={() => setGenre('')} aria-label={`Remove genre ${genre}`}>{genre} ×</button>}
            {mood && <button type="button" className="explore-chip is-active" onClick={() => setMood('')} aria-label={`Remove mood ${mood}`}>{mood} ×</button>}
            {availability !== 'all' && <button type="button" className="explore-chip is-active" onClick={() => setAvailability('all')}>Ready to play ×</button>}
            <PhoneSheet open={filtersOpen} title="Filters" onClose={() => setFiltersOpen(false)}>
              {filterSection}
              <button type="button" className="shelf-more" onClick={() => setFiltersOpen(false)}>Show results</button>
            </PhoneSheet>
          </div>
        )}
      </header>

      {!isCompact && filterSection}

      {gemmaVectors?.size > 0 && (
        <section className="explore-section" aria-label="Flow mixes">
          <div className="explore-section__heading"><div><h2>Flow mixes</h2></div></div>
          <div className="explore-filter-row explore-flow-grid">
            <button type="button" className="explore-chip" onClick={() => playFlowMix('long')}>3-hour flow</button>
            <button type="button" className="explore-chip" disabled={devilMixBusy} onClick={() => playFlowMix('devil')}>{devilMixBusy ? 'Ordering…' : 'Devil mix'}</button>
            <button type="button" className="explore-chip" onClick={() => playFlowMix('infinite')}>Infinite radio</button>
          </div>
        </section>
      )}

      {catalogueLoading && !browseSongs.length ? (
        <div className="empty-state" role="status"><Search size={48} color="var(--text-muted)" /><h3>Preparing Explore</h3><p>Loading your searchable music catalogue…</p></div>
      ) : !browseSongs.length ? (
        <div className="empty-state"><Music2 size={48} color="var(--text-muted)" /><h3>No music to explore yet</h3><p>Sync or import songs to start building personal mixes.</p></div>
      ) : isFiltering ? (
        <section className="explore-section">
          <div className="explore-section__heading">
            <div>
              <h2>{activeMix?.title || 'Explore results'}</h2>
              <p>{activeMix?.subtitle || (resultPage.hasMore
                ? `Showing ${resultPage.shown} of ${resultPage.total} matching songs in your library`
                : `${resultPage.total} matching ${resultPage.total === 1 ? 'song' : 'songs'} in your library`)}</p>
            </div>
            {activeMix && <button className="explore-clear" type="button" onClick={() => setActiveMixId('')}>Clear mix</button>}
          </div>
          {activeMix ? (
            <CompactShelf items={activeMix.songs} renderItem={song => renderSong(song, activeMix.songs, { sourceType: 'mix', sourceId: activeMix.id })} />
          ) : resultPage.items.length ? (
            <>
              <div className="songs-grid explore-results-grid">{resultPage.items.map(song => renderSong(song, query.trim() ? null : filteredSongs, { isSearch: Boolean(query.trim()), searchText: query }))}</div>
              {resultPage.hasMore && (
                <div className="explore-filter-row">
                  <button type="button" className="explore-chip" onClick={() => setPageState({ key: resultFilterKey, limit: resultLimit + EXPLORE_PAGE_SIZE })}>
                    Show more ({resultPage.total - resultPage.shown} left)
                  </button>
                </div>
              )}
            </>
          ) : (
            <div className="empty-state explore-empty"><Music2 size={40} color="var(--text-muted)" /><h3>No matches</h3><p>Try clearing a mood, genre, or library filter.</p></div>
          )}
        </section>
      ) : !taste ? (
        <div className="empty-state" role="status"><Sparkles size={40} color="var(--text-muted)" /><h3>Building your mixes</h3><p>Reading your library…</p></div>
      ) : (
        <>
          <section className="explore-section">
            <div className="explore-section__heading">
              <div>
                <h2>Made from your library</h2>
                <p>{taste.hasTasteSignal ? 'Your private listening pattern powers these mixes.' : 'These mixes will learn as you play and like music.'}</p>
              </div>
              <Sparkles size={20} aria-hidden="true" />
            </div>
            <CompactShelf className="explore-mix-grid" items={taste.mixes} renderItem={mix => {
                const seenArt = new Set();
                const mosaicSongs = [];
                for (const candidate of mix.songs) {
                  if (!candidate?.songKey || seenArt.has(candidate.songKey)) continue;
                  seenArt.add(candidate.songKey);
                  mosaicSongs.push(candidate);
                  if (mosaicSongs.length === 4) break;
                }
                const hero = mosaicSongs[0] || mix.songs[0];
                const hue = hueFromLabel(mix.title);
                return (
                  <button key={mix.id} type="button" className="explore-mix-card" onClick={() => chooseMix(mix)}>
                    <div className="explore-mix-card__art" style={{ '--mix-hue': hue }}>
                      {mosaicSongs.length >= 4 ? (
                        <div className="explore-mix-card__mosaic">
                          {mosaicSongs.map(song => (
                            <AsyncArtworkImage key={song.songKey} defaultCover song={song} className="explore-mix-card__mosaic-img" fallbackSize={16} size={140} />
                          ))}
                        </div>
                      ) : (
                        hero && <AsyncArtworkImage defaultCover song={hero} className="explore-mix-card__image" fallbackSize={22} size={180} />
                      )}
                    </div>
                    <span>Smart mix · Explore only</span>
                    <strong title={mix.title}>{mix.title}</strong>
                    <small>{mix.songs.length} songs · {mix.subtitle}</small>
                  </button>
                );
              }} />
          </section>

          <SongRail title="Suggested for you" subtitle="A gentle next set from your own library" songs={taste.suggestions.slice(0, 8)} renderSong={(song, list) => renderSong(song, list, { sourceType: 'mix', sourceId: 'suggested-for-you' })} />
          {genreShelves.map(shelf => <SongRail key={shelf.label} title={shelf.label} subtitle={`${shelf.count} songs in your catalogue`} songs={shelf.songs} renderSong={renderSong} />)}
        </>
      )}
    </div>
  );
}
