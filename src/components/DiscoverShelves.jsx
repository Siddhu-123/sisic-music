import { useEffect, useMemo, useState } from 'react';
import { ListPlus, Search } from 'lucide-react';
import { quoted } from '../utils/format.js';
import { CompactShelf } from './PhoneLayout.jsx';
import { CHART_COUNTRIES, fetchDiscover, matchLibrary, readYouTubeLink, youTubeSummary } from '../services/discover.js';

const COUNTRY_KEY = 'sisic-chart-country';
const readCountry = () => {
  const known = code => CHART_COUNTRIES.some(([id]) => id === code);
  try { const saved = localStorage.getItem(COUNTRY_KEY); if (known(saved)) return saved; } catch { /* private mode */ }
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
  return zone.startsWith('Australia/') ? 'au' : zone === 'Europe/London' ? 'gb' : zone.startsWith('America/') ? 'us' : 'in';
};

/** `what` empty means "not now". The last good answer stays on screen while a new one loads. */
function useDiscover(what, params) {
  const key = what ? `${what}?${new URLSearchParams(params)}` : '';
  const [state, setState] = useState({ key: '', data: null, error: false });
  const [tries, setTries] = useState(0);
  useEffect(() => {
    if (!key) return undefined;
    let current = true;
    fetchDiscover(what, params)
      .then(data => current && setState({ key, data, error: false }))
      .catch(() => current && setState({ key, data: null, error: true }));
    return () => { current = false; };
  }, [key, tries]); // eslint-disable-line react-hooks/exhaustive-deps
  return { data: key ? state.data : null, busy: Boolean(key) && state.key !== key, error: state.key === key && state.error, retry: () => { setState({ key: '', data: null, error: false }); setTries(count => count + 1); } };
}

const renderFrom = (songs, renderSong, sourceId) => {
  const ready = songs.filter(song => song.driveFileId);
  const streams = songs.filter(song => song.videoUrl && !song.driveFileId);
  return song => renderSong(song, song.driveFileId ? ready : song.videoUrl ? streams : [song], { sourceType: 'mix', sourceId });
};
const NO_SONGS = [];

export function DiscoverShelves({ topArtists, library, renderSong, isHidden }) {
  const [country, setCountry] = useState(readCountry);
  const artists = useMemo(() => {
    const names = topArtists.length ? topArtists : library.map(song => song.artist);
    const counts = new Map();
    for (const name of names) { const first = String(name || '').split(/\s*(?:,|&|\bfeat\b)\s*/i)[0]; if (first && first !== 'Unknown Artist') counts.set(first, (counts.get(first) || 0) + 1); }
    return (topArtists.length ? [...counts.keys()] : [...counts].sort((a, b) => b[1] - a[1]).map(([name]) => name)).slice(0, 8).join('|');
  }, [topArtists, library]);
  const releases = useDiscover(artists && 'new', { artists });
  const fresh = releases.data?.songs || NO_SONGS;
  // One after the other: both ask Deezer, which limits how many questions come at once.
  const similar = useDiscover(artists && !releases.busy && 'similar', { artists: artists.split('|').slice(0, 6).join('|') }).data?.songs || NO_SONGS;
  const top = useDiscover('chart', { country });
  const [asked, setAsked] = useState(false); // the choice of country stays while another list loads
  const youtube = useDiscover('status', {}).data?.youtube;
  const trending = useDiscover(youtube && 'trending', { country }).data?.songs || NO_SONGS;

  const shown = useMemo(() => {
    const own = songs => matchLibrary(songs, library).filter(song => !isHidden(song));
    return { fresh: own(fresh), similar: own(similar).filter(song => !song.driveFileId), chart: own(top.data?.songs || NO_SONGS), trending: own(trending) };
  }, [fresh, similar, top.data, trending, library, isHidden]);
  const choose = code => { setAsked(true); setCountry(code); try { localStorage.setItem(COUNTRY_KEY, code); } catch { /* private mode */ } };

  return (
    <>
      {shown.fresh.length > 0 && <CompactShelf title="New from artists you play" items={shown.fresh} renderItem={renderFrom(shown.fresh, renderSong, 'new-releases')} />}
      {shown.similar.length > 0 && <CompactShelf title="Not in your library yet" items={shown.similar.slice(0, 40)} renderItem={renderFrom(shown.similar, renderSong, 'similar-artists')} />}
      {(top.data || top.error || asked) && (
        <div className="chart-shelf">
          <CompactShelf title="Top songs" items={shown.chart} renderItem={renderFrom(shown.chart, renderSong, `chart-${country}`)}>
            <div className="chart-shelf__countries" role="group" aria-label="Country">
              {CHART_COUNTRIES.map(([code, name]) => <button key={code} type="button" className={code === country ? 'explore-chip is-active' : 'explore-chip'} aria-pressed={code === country} onClick={() => choose(code)}>{name}</button>)}
            </div>
            {!shown.chart.length && (
              <div className="youtube-note" role="status">
                {top.error ? 'This list could not be loaded.' : top.busy ? 'Loading…' : 'Nothing in this list right now.'}
                {top.error && <button type="button" className="panel-action-btn" onClick={() => { setAsked(true); top.retry(); }}>Try again</button>}
              </div>
            )}
          </CompactShelf>
        </div>
      )}
      {shown.trending.length > 0 && <CompactShelf title="Trending on YouTube" items={shown.trending} renderItem={renderFrom(shown.trending, renderSong, 'youtube-trending')} />}
    </>
  );
}

/** Search results from YouTube: at once for a pasted link, on request for words (only 100 free searches a day). */
export function YouTubeResults({ query, library, renderSong, onSavePlaylist }) {
  const link = useMemo(() => readYouTubeLink(query), [query]);
  const youtube = useDiscover(!link && 'status', {}).data?.youtube;
  const [asked, setAsked] = useState('');
  const [saving, setSaving] = useState(false);
  const searching = !link && asked === query;
  const { data, busy, error, retry } = useDiscover(link?.type || (searching && 'search'), link ? { id: link.id } : { q: query });
  const songs = useMemo(() => matchLibrary(data?.songs || NO_SONGS, library), [data, library]);
  if (!link && !searching) {
    return youtube ? <button type="button" className="panel-action-btn youtube-search" onClick={() => setAsked(query)}><Search size={16} /> Search YouTube for {quoted(query)}</button> : null;
  }
  const say = busy ? 'Looking on YouTube…'
    : error ? 'YouTube did not answer.'
      : data?.needsKey ? 'Playlist links need the YouTube key, which is not set up yet. A link to one song works.'
        : !songs.length ? youTubeSummary(data || {}, songs) : '';
  if (say) return <div className="youtube-note" role="status">{say}{error && <button type="button" className="panel-action-btn" onClick={retry}>Try again</button>}</div>;
  const save = async () => { setSaving(true); try { await onSavePlaylist(data.title, songs); } finally { setSaving(false); } };
  return (
    <CompactShelf
      title={data.title || 'On YouTube'}
      subtitle={youTubeSummary(data, songs, link?.type === 'playlist')}
      action={link?.type === 'playlist' ? <button type="button" className="btn-primary" disabled={saving} onClick={save}><ListPlus size={16} /> {saving ? 'Saving…' : data.partOf ? `Save ${songs.length === 1 ? 'this song' : `these ${songs.length}`}` : 'Save as playlist'}</button> : undefined}
      items={songs}
      phoneLimit={songs.length}
      expandable={false}
      renderItem={renderFrom(songs, renderSong, 'youtube')}
    />
  );
}
