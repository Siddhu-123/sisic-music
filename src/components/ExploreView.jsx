import { useEffect, useMemo, useRef, useState } from 'react';
import { Flame, Infinity as InfinityIcon, Music2, Play, Search, SlidersHorizontal, Waves, X } from 'lucide-react';
import { countOf, quoted, showMore } from '../utils/format.js';
import { AsyncArtworkImage } from './Components.jsx';
import { CompactShelf, PhoneSheet } from './PhoneLayout.jsx';
import { useCompactLayout } from '../hooks/useCompactLayout.js';
import {
  EXPLORE_PAGE_SIZE,
  filterExploreSongs,
  getExploreFacets,
  pageExploreSongs,
  rankedExploreSearch,
} from '../services/exploreService.js';
import { DiscoverShelves, YouTubeResults } from './DiscoverShelves.jsx';
import { readYouTubeLink } from '../services/discover.js';
import { buildLongMix } from '../services/mixEngine.js';
import { startRadio } from '../services/infiniteRadio.js';
import { computeDevilMix } from '../services/devilMixClient.js';
import { buildExploreMixesAsync } from '../services/recsWorkerClient.js';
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

export function ExploreView({
  query = '',
  onQueryChange,
  browseSongs = [],
  librarySongs = [],
  playbackEvents = [],
  gemmaVectors,
  likedSongKeys = [],
  catalogueLoading = false,
  renderSong,
  onRecommendationShown,
  onPlayMix,
  topArtists = EMPTY_LIST,
  isHiddenSong,
  onSavePlaylist,
}) {
  const [genre, setGenre] = useState('');
  const [mood, setMood] = useState('');
  const [availability, setAvailability] = useState('all');
  // How many result rows are shown; tied to the filter key so any new search or filter starts at one page again.
  const [pageState, setPageState] = useState({ key: '', limit: EXPLORE_PAGE_SIZE });
  const [activeMixId, setActiveMixId] = useState('');
  const [devilMixBusy, setDevilMixBusy] = useState(false);
  const isCompact = useCompactLayout();
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [allGenres, setAllGenres] = useState(false);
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
    let active = true;
    const cancel = afterPaint(() => {
      buildExploreMixesAsync({
        songs: librarySongs,
        playbackEvents,
        likedSongKeys,
        ...(gemmaForMixes ? { gemmaVectors: gemmaForMixes } : {}),
      }).then(result => {
        mixCache.set(mixKey, result);
        if (active) setLastTaste(result);
      });
    });
    return () => { active = false; cancel(); };
  }, [songSignature, outcomeSignature, likedSignature, gemmaForMixes]); // eslint-disable-line react-hooks/exhaustive-deps
  const activeMix = (!query && taste?.mixes.find(mix => mix.id === activeMixId)) || null;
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
    if (query) onQueryChange?.('');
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
  const chip = (label, active, onClick, count) => (
    <button key={label} type="button" className={active ? 'explore-chip is-active' : 'explore-chip'} aria-pressed={active} onClick={onClick}>
      {label}{count ? <small>{count.toLocaleString()}<span className="navigation-sr-only"> {count === 1 ? 'song' : 'songs'}</span></small> : null}
    </button>
  );
  const pick = (setter, value) => () => { setter(current => (current === value ? '' : value)); setActiveMixId(''); };
  // The long tail of genres stays behind one button; a chosen genre is always visible.
  const shownGenres = isCompact || allGenres ? genres : genres.filter((facet, index) => index < 9 || facet.label === genre);
  const filterSection = (
    <section className="filters" aria-label="Explore filters">
      <div className="filters__group">
        <h3>Genre</h3>
        <div>
          {shownGenres.map(facet => chip(facet.label, genre === facet.label, pick(setGenre, facet.label), facet.count))}
          {!isCompact && genres.length > 9 && <button type="button" className="text-btn" onClick={() => setAllGenres(value => !value)}>{allGenres ? 'Show fewer' : `Show all ${genres.length.toLocaleString()}`}</button>}
        </div>
      </div>
      <div className="filters__group">
        <h3>Mood</h3>
        <div>
          {moods.map(facet => chip(facet.label, mood === facet.label, pick(setMood, facet.label), facet.count))}
          {chip('Ready to play', availability === 'ready', () => { setAvailability(value => (value === 'ready' ? 'all' : 'ready')); setActiveMixId(''); })}
        </div>
      </div>
    </section>
  );

  return (
    <div className="explore-view">
      <header className="page-head">
        <h1>Explore</h1>
        {isCompact && (
          <button type="button" className="panel-action-btn" aria-haspopup="dialog" onClick={() => setFiltersOpen(true)}>
            <SlidersHorizontal size={16} /> Filters{activeFilterCount ? ` (${activeFilterCount})` : ''}
          </button>
        )}
      </header>
      {isCompact ? (
        <>
          {activeFilterCount > 0 && (
            <div className="filters__active">
              {genre && <button type="button" className="explore-chip is-active" onClick={() => setGenre('')} aria-label={`Remove genre ${genre}`}>{genre} <X size={14} /></button>}
              {mood && <button type="button" className="explore-chip is-active" onClick={() => setMood('')} aria-label={`Remove mood ${mood}`}>{mood} <X size={14} /></button>}
              {availability !== 'all' && <button type="button" className="explore-chip is-active" onClick={() => setAvailability('all')}>Ready to play <X size={14} /></button>}
            </div>
          )}
          <PhoneSheet open={filtersOpen} title="Filters" onClose={() => setFiltersOpen(false)}>
            {filterSection}
            <button type="button" className="btn-primary btn-wide" onClick={() => setFiltersOpen(false)}>{isFiltering ? `Show ${countOf(filteredSongs.length, 'song')}` : 'Done'}</button>
          </PhoneSheet>
        </>
      ) : filterSection}

      {catalogueLoading && !browseSongs.length ? (
        <div className="empty-state" role="status"><Search size={40} /><h3>Loading your music</h3><p>This takes a moment the first time.</p></div>
      ) : !browseSongs.length ? (
        <div className="empty-state"><Music2 size={40} /><h3>Nothing to explore yet</h3><p>Sync or import songs and your mixes appear here.</p></div>
      ) : activeMix ? (
        <section className="shelf">
          <header className="shelf__head">
            <div><h2>{activeMix.title}</h2><p>{countOf(activeMix.songs.length, 'song')}. {activeMix.subtitle}</p></div>
            <div className="button-row">
              <button type="button" className="btn-primary" onClick={() => onPlayMix?.(activeMix.songs, { sourceType: 'mix', sourceId: activeMix.id })}><Play size={16} fill="currentColor" />Play mix</button>
              <button type="button" className="panel-action-btn" onClick={() => setActiveMixId('')}>Close mix</button>
            </div>
          </header>
          <div className="songs-grid">{activeMix.songs.map(song => renderSong(song, activeMix.songs, { sourceType: 'mix', sourceId: activeMix.id }))}</div>
        </section>
      ) : readYouTubeLink(query) ? (
        <YouTubeResults query={query} library={librarySongs} renderSong={renderSong} onSavePlaylist={onSavePlaylist} />
      ) : isFiltering ? (
        resultPage.items.length ? (
          <section className="shelf">
            <header className="shelf__head"><div><h2>{countOf(resultPage.total, 'song')}</h2></div></header>
            <div className="songs-grid">{resultPage.items.map(song => renderSong(song, query.trim() ? null : filteredSongs, { isSearch: Boolean(query.trim()), searchText: query }))}</div>
            {resultPage.hasMore && (
              <button type="button" className="load-more-btn" onClick={() => setPageState({ key: resultFilterKey, limit: resultLimit + EXPLORE_PAGE_SIZE })}>
                {showMore(resultPage.total - resultPage.shown)}
              </button>
            )}
            {query.trim() && <YouTubeResults query={query.trim()} library={librarySongs} renderSong={renderSong} onSavePlaylist={onSavePlaylist} />}
          </section>
        ) : (
          <>
            <div className={query.trim() ? 'empty-state is-short' : 'empty-state'}>
              <Music2 size={40} />
              <h3>{query.trim() ? `No songs for ${quoted(query.trim())}` : 'No songs match'}</h3>
              <p>{activeFilterCount ? 'Take off a genre or mood, or search for something else.' : 'Check the spelling, or look for it on YouTube.'}</p>
            </div>
            {query.trim() && <YouTubeResults query={query.trim()} library={librarySongs} renderSong={renderSong} onSavePlaylist={onSavePlaylist} />}
          </>
        )
      ) : (
        <>
          {gemmaVectors?.size > 0 && (
            <section className="flow-row" aria-label="Long listening">
              <button type="button" onClick={() => playFlowMix('long')}><Waves size={22} /><span><strong>3-hour flow</strong><small>One long, smooth set</small></span></button>
              <button type="button" disabled={devilMixBusy} onClick={() => playFlowMix('devil')}><Flame size={22} /><span><strong>{devilMixBusy ? 'Ordering songs…' : 'Devil mix'}</strong><small>The boldest order it can find</small></span></button>
              <button type="button" onClick={() => playFlowMix('infinite')}><InfinityIcon size={22} /><span><strong>Infinite radio</strong><small>Never runs out</small></span></button>
            </section>
          )}
          {!taste ? (
            <div className="empty-state" role="status"><span className="spinner" /><h3>Building your mixes</h3><p>This takes a moment the first time.</p></div>
          ) : (
            <>
              {taste.mixes.length > 0 && <CompactShelf
                title="Made from your library"
                subtitle={taste.hasTasteSignal ? '' : 'These learn as you play and like music.'}
                minCard={210}
                items={taste.mixes}
                renderItem={mix => {
                  const covers = [...new Map(mix.songs.filter(song => song?.songKey).map(song => [song.songKey, song])).values()].slice(0, 4);
                  return (
                    <button key={mix.id} type="button" className="mix-tile" onClick={() => chooseMix(mix)}>
                      <span className={`mix-tile__art${covers.length >= 4 ? ' is-mosaic' : ''}`}>
                        {(covers.length >= 4 ? covers : covers.slice(0, 1)).map(song => <AsyncArtworkImage key={song.songKey} song={song} size={200} alt="" />)}
                      </span>
                      <strong title={mix.title}>{mix.title}</strong>
                      <small>{countOf(mix.songs.length, 'song')}. {mix.subtitle}</small>
                    </button>
                  );
                }}
              />}
              {taste.suggestions.length > 0 && (() => {
                const suggestions = taste.suggestions.slice(0, 8);
                return <CompactShelf title="Suggested for you" items={suggestions} renderItem={song => renderSong(song, suggestions, { sourceType: 'mix', sourceId: 'suggested-for-you' })} />;
              })()}
              <DiscoverShelves topArtists={topArtists} library={librarySongs} renderSong={renderSong} isHidden={isHiddenSong} />
              {genreShelves.map(shelf => (
                <CompactShelf
                  key={shelf.label}
                  title={shelf.label}
                  action={<button type="button" className="text-btn" onClick={() => setGenre(shelf.label)}>All {shelf.count.toLocaleString()}</button>}
                  items={shelf.songs}
                  renderItem={song => renderSong(song, shelf.songs)}
                />
              ))}
            </>
          )}
        </>
      )}
    </div>
  );
}
