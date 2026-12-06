import { cleanTrackTitle } from '../services/titleClean.js';
import { useMemo, useRef, useState } from 'react';
import { Download, X, Music, Clock, Users, Shield, Lock, Activity, Info, Sparkles, Layers, Upload, Play, Merge } from 'lucide-react';
import {
  blendTastePassports,
  binTasteVector,
  buildTastePassport,
  parseTastePassport,
  scoreLibraryWithPassport,
  resolveListeningTime,
  rankCoreArtists,
  signedTasteBarHeight,
  TASTE_PASSPORT_MAX_BYTES,
} from '../services/tastePassportService.js';
import { getPlaybackContext } from '../services/contextualRecommendationService.js';
import { chooseGalaxySpace } from '../services/galaxyService.js';
import { useDialogFocus } from '../hooks/useDialogFocus.js';
import { describeMemory, recommenderNumbers } from '../services/memoryView.js';
import '../memory-ui.css';
import { AsyncArtworkImage } from './AsyncArtworkImage.jsx';

const MAX_BARS = 64;
const MIX_SIZE = 30;

function downloadJson(data, filename) {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

const spaceLabel = space => (space.vectorType === 'learned-audio' ? `Sound · ${space.model}` : 'Title, artist & mood tags');

export function TasteProfileModal({
  isOpen,
  onClose,
  librarySummary,
  songs = [],
  likedSongKeys = [],
  gemmaVectors = null,
  externalHistoryPack = null,
  personalRankerState = null,
  onImportListeningHistory = null,
  onPlayMix,
  listeningMemory = null,
  libraryStats = null,
}) {
  const dialogRef = useDialogFocus(isOpen, onClose);
  const fileInputRef = useRef(null);
  const historyInputRef = useRef(null);
  const [imported, setImported] = useState(null);
  const [importingHistory, setImportingHistory] = useState(false);
  // Captured once when the modal mounts; the time-of-day label should not flicker while it is open.
  const [currentBucket] = useState(() => getPlaybackContext(Date.now()).timeBucket);
  const [notice, setNotice] = useState({ tone: 'info', text: '' });

  const metrics = librarySummary?.metrics || {};
  const playbackEvents = librarySummary?.playbackEvents;
  const activeAudioSpace = useMemo(() => chooseGalaxySpace(songs, { gemmaVectors }).audio, [songs, gemmaVectors]);

  // The same signals Explore ranks with: recency-weighted plays, skips and likes.
  const passport = useMemo(
    () => (isOpen ? buildTastePassport({ songs, playbackEvents: playbackEvents || [], likedSongKeys, gemmaVectors }) : null),
    [isOpen, songs, playbackEvents, likedSongKeys, gemmaVectors],
  );
  const primary = passport?.spaces[0] || null;
  const tasteVector = primary?.longTerm || null;
  const tasteSignalCount = passport
    ? passport.stats.positiveSignals + passport.stats.negativeSignals + passport.stats.explicitSignals
    : 0;
  const bars = useMemo(() => binTasteVector(tasteVector || [], MAX_BARS), [tasteVector]);
  const barScale = Math.max(0, ...bars.map(Math.abs)) || 1;
  const vectorGroup = tasteVector ? Math.ceil(tasteVector.length / MAX_BARS) : 1;
  const currentBucketEntry = primary?.contexts[currentBucket] || null;

  // Mixes are drawn from playable songs when the library has any.
  const pool = useMemo(() => {
    const playable = songs.filter(song => song.driveFileId);
    return playable.length ? playable : songs;
  }, [songs]);
  const theirMix = useMemo(
    () => (imported ? scoreLibraryWithPassport(imported.passport, pool, { limit: MIX_SIZE, gemmaVectors }) : null),
    [imported, pool, gemmaVectors],
  );

  // Real listens only (30 s or half the song): song.playCount, not raw starts, so skipped songs do not inflate an artist.
  const rankedArtists = rankCoreArtists(songs, [...(playbackEvents || []), ...(externalHistoryPack?.events || [])]);
  const coreArtistCount = rankedArtists.length;
  const topArtists = rankedArtists.slice(0, 8);

  const memorySections = useMemo(
    () => (isOpen && listeningMemory ? describeMemory(listeningMemory.memory, songs, { now: listeningMemory.now }) : null),
    [isOpen, listeningMemory, songs],
  );
  const numbers = useMemo(() => recommenderNumbers(), []);

  const artistSongMap = (() => {
    const map = new Map();
    for (const song of songs) {
      const artist = String(song.artist || '').split(/\s*(?:,|&|\bfeat\.?|\bft\.?)\s*/i)[0].trim();
      if (artist && !map.has(artist.toLocaleLowerCase())) {
        map.set(artist.toLocaleLowerCase(), song);
      }
    }
    return map;
  })();

  const listeningTime = resolveListeningTime({
    events: playbackEvents,
    externalEvents: externalHistoryPack?.events,
    songs,
    fallbackMinutes: metrics.estimatedListeningMinutes,
  });

  if (!isOpen) return null;

  const today = new Date().toISOString().slice(0, 10);
  const canExport = Boolean(passport && (passport.spaces.length || passport.anchors.liked.length));

  const handleImportFile = async event => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    if (file.size > TASTE_PASSPORT_MAX_BYTES) {
      setNotice({ tone: 'error', text: 'That file is too large to be a taste passport.' });
      return;
    }
    const result = parseTastePassport(await file.text());
    if (!result.ok) {
      setImported(null);
      setNotice({ tone: 'error', text: result.errors[0] || 'Could not read that passport.' });
      return;
    }
    setImported({ passport: result.passport, fileName: file.name });
    setNotice({ tone: result.errors.length ? 'warn' : 'info', text: result.errors.length ? `Imported with ${result.errors.length} part(s) skipped: ${result.errors[0]}` : `Imported ${file.name}. Nothing leaves your device.` });
  };

  const handleImportHistoryFile = async event => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file || typeof onImportListeningHistory !== 'function') return;
    setImportingHistory(true);
    setNotice({ tone: 'info', text: `Importing ${file.name}...` });
    try {
      const result = await onImportListeningHistory(file);
      const eventsCount = result?.merged?.events?.length || 0;
      const likesCount = result?.merged?.likedSongKeys?.length || 0;
      setNotice({
        tone: 'info',
        text: `Imported ${file.name} · ${eventsCount.toLocaleString()} merged history events & ${likesCount} likes active.`,
      });
    } catch (error) {
      setNotice({ tone: 'error', text: error?.message || 'Could not import that listening history archive.' });
    } finally {
      setImportingHistory(false);
    }
  };

  const playMix = (mix, label) => {
    if (!mix?.songs?.length) {
      setNotice({ tone: 'error', text: mix?.explanation || 'No songs to play from that passport.' });
      return;
    }
    onPlayMix?.(mix.songs);
    setNotice({ tone: 'info', text: `Playing ${label}: ${mix.songs.length} songs. ${mix.explanation}` });
  };

  const blendedPassport = () => (passport && imported ? blendTastePassports(passport, imported.passport) : null);

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div
        ref={dialogRef}
        className="modal-content taste-profile-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="taste-profile-title"
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="taste-modal-header">
          <div className="taste-modal-header-left">
            <div className="taste-target-icon" aria-hidden="true">
              <span className="target-ring target-ring--outer" />
              <span className="target-ring target-ring--mid" />
              <span className="target-ring target-ring--inner" />
            </div>
            <div className="taste-modal-titles">
              <h2 id="taste-profile-title" className="taste-modal-title">Personal Taste Profile</h2>
              <p className="taste-modal-subtitle">Client-side derived music taste vector & listening insights</p>
            </div>
          </div>

          <div className="taste-modal-header-right">
            <div className="taste-header-decor" aria-hidden="true">
              <svg className="taste-wave-graphic" viewBox="0 0 160 36" fill="none">
                <path
                  d="M0 18C20 8 35 28 55 18C75 8 90 28 110 18C130 8 145 28 160 18"
                  stroke="url(#tasteWaveGrad)"
                  strokeWidth="2"
                  strokeLinecap="round"
                  opacity="0.8"
                />
                <circle cx="28" cy="13" r="2" fill="#38bdf8" />
                <circle cx="55" cy="18" r="2.5" fill="#6366f1" />
                <circle cx="82" cy="23" r="2" fill="#a855f7" />
                <circle cx="110" cy="18" r="2.5" fill="#f59e0b" />
                <circle cx="138" cy="13" r="2" fill="#38bdf8" />
                <defs>
                  <linearGradient id="tasteWaveGrad" x1="0%" y1="0%" x2="100%" y2="0%">
                    <stop offset="0%" stopColor="#38bdf8" />
                    <stop offset="35%" stopColor="#6366f1" />
                    <stop offset="70%" stopColor="#a855f7" />
                    <stop offset="100%" stopColor="#f59e0b" />
                  </linearGradient>
                </defs>
              </svg>
            </div>
            <span className="taste-header-quote">"Music tells a story about who you are."</span>
            <button
              type="button"
              className="taste-close-btn"
              onClick={onClose}
              aria-label="Close taste profile"
            >
              <X size={18} />
            </button>
          </div>
        </div>

        <div className="taste-metrics-grid">
          <div className="taste-metric-card">
            <div className="metric-card-left">
              <div className="metric-icon-bubble">
                <Music size={18} />
              </div>
              <div className="metric-text-group">
                <span className="metric-card-label">Library Songs</span>
                <div className="metric-card-val">{(Number.isFinite(libraryStats?.library) ? libraryStats.library : (Number.isFinite(metrics.totalSongs) ? metrics.totalSongs : songs.length)).toLocaleString()}</div>
                <span className="metric-card-sub">In your library</span>
              </div>
            </div>
            <div className="metric-mini-equalizer" aria-hidden="true">
              <span style={{ height: '55%' }} />
              <span style={{ height: '85%' }} />
              <span style={{ height: '40%' }} />
              <span style={{ height: '95%' }} />
              <span style={{ height: '70%' }} />
              <span style={{ height: '50%' }} />
            </div>
          </div>

          <div className="taste-metric-card">
            <div className="metric-card-left">
              <div className="metric-icon-bubble">
                <Clock size={18} />
              </div>
              <div className="metric-text-group">
                <span className="metric-card-label">Listening Time</span>
                <div className="metric-card-val">{Number.isFinite(listeningTime.minutes) ? `${listeningTime.minutes.toLocaleString()}m` : '—'}</div>
                <span
                  className="metric-card-sub"
                  title={listeningTime.estimated ? 'Estimated from completed play counts and track durations (position logs unavailable)' : undefined}
                >
                  {listeningTime.minutes === null
                    ? 'No listening time recorded'
                    : listeningTime.estimated
                      ? 'Estimated from completed plays'
                      : 'Total listening time'}
                </span>
              </div>
            </div>
            <div className="metric-mini-wave" aria-hidden="true">
              <span style={{ height: '30%' }} />
              <span style={{ height: '60%' }} />
              <span style={{ height: '90%' }} />
              <span style={{ height: '75%' }} />
              <span style={{ height: '100%' }} />
              <span style={{ height: '80%' }} />
              <span style={{ height: '50%' }} />
              <span style={{ height: '35%' }} />
            </div>
          </div>

          <div className="taste-metric-card">
            <div className="metric-card-left">
              <div className="metric-icon-bubble">
                <Users size={18} />
              </div>
              <div className="metric-text-group">
                <span className="metric-card-label">Core Artists</span>
                <div className="metric-card-val">{coreArtistCount}</div>
                <span className="metric-card-sub">Artists you connect with most</span>
              </div>
            </div>
            <div className="metric-avatar-stack" aria-hidden="true">
              {topArtists.slice(0, 4).map((item, idx) => {
                const song = artistSongMap.get(item.artist.toLowerCase());
                return (
                  <div key={item.artist} className="stacked-avatar" style={{ zIndex: 5 - idx }}>
                    {song ? (
                      <AsyncArtworkImage song={song} alt={item.artist} className="stacked-avatar-img" fallbackSize={12} size={36} />
                    ) : (
                      <span className="stacked-avatar-letter">{item.artist.charAt(0)}</span>
                    )}
                  </div>
                );
              })}
              {coreArtistCount > 4 && (
                <div className="stacked-avatar stacked-avatar--more" style={{ zIndex: 1 }}>
                  +{coreArtistCount - 4}
                </div>
              )}
            </div>
          </div>
        </div>

        <section className="top-artists-section" aria-label="Top artist affinities">
          <div className="affinities-header">
            <div className="affinities-title-row">
              <Activity size={18} className="affinities-icon" />
              <div>
                <h3 className="section-heading">Top Artist Affinities</h3>
                <span className="section-subtitle">Artists you really listen to most (30 s or half a song counts; skips do not)</span>
              </div>
            </div>
          </div>

          <div className="artist-cards-grid">
            {topArtists.length === 0 ? (
                    <span className="empty-subtext" style={{ color: 'var(--text-muted)' }}>Listen to songs for 30 seconds or half their length to build your affinity graph.</span>
            ) : (
              topArtists.map((item, idx) => {
                const song = artistSongMap.get(item.artist.toLowerCase());
                return (
                  <a key={item.artist} className="artist-rank-card" href={`#/artist/${encodeURIComponent(item.artist)}`}>
                    <span className="artist-rank-badge">#{idx + 1}</span>
                    <div className="artist-card-art-wrap">
                      {song ? (
                        <AsyncArtworkImage song={song} alt={item.artist} className="artist-card-art" fallbackSize={18} size={64} />
                      ) : (
                        <div className="artist-card-art-fallback">{item.artist.charAt(0)}</div>
                      )}
                    </div>
                    <strong className="artist-card-name" title={item.artist}>{item.artist}</strong>
                    <span className="artist-card-plays">{item.plays} listen{item.plays === 1 ? '' : 's'}</span>
                  </a>
                );
              })
            )}
          </div>
        </section>

        {primary?.interests.length > 0 && (
          <section className="top-artists-section" aria-label="Your sounds">
            <div className="affinities-header">
              <div className="affinities-title-row">
                <Layers size={18} className="affinities-icon" />
                <div>
                  <h3 className="section-heading">Your Sounds</h3>
                  <span className="section-subtitle">
                    {primary.interests.length > 1 ? `Distinct tastes in ${spaceLabel(primary)}, ranked separately` : `One consistent taste so far in ${spaceLabel(primary)}`}
                  </span>
                </div>
              </div>
            </div>
            <ul className="interest-list">
              {primary.interests.map(interest => {
                const pct = interest?.weight != null && Number.isFinite(Number(interest.weight))
                  ? Math.round(Number(interest.weight) * 100)
                  : null;
                return (
                  <li key={interest.label} className="interest-row">
                    <span className="interest-label" title={interest.label}>{interest.label}</span>
                    <span className="interest-track" aria-hidden="true">
                      {pct !== null && <span style={{ width: `${Math.max(4, pct)}%` }} />}
                    </span>
                    <span
                      className="interest-pct"
                      title={pct !== null ? `${pct}% of your listening taste` : 'Share of listening unavailable'}
                    >
                      {pct !== null ? `${pct}%` : '—'}
                    </span>
                  </li>
                );
              })}
            </ul>
            {currentBucketEntry && (
              <p className="interest-context">Right now ({currentBucket}) your taste is tuned from {currentBucketEntry.sessions} past {currentBucket} session{currentBucketEntry.sessions === 1 ? '' : 's'}.</p>
            )}
          </section>
        )}

        <section className="taste-vector-section" aria-label="Taste vector profile">
          <div className="taste-vector-header">
            <div className="taste-vector-title-row">
              <Sparkles size={18} className="taste-vector-icon" />
              <div>
                <h3 className="taste-vector-title">Your Taste Vector</h3>
                <p className="taste-vector-subtitle">
                  {primary
                    ? `Your long-term taste as a ${primary.dimensions}-dimensional vector in the "${spaceLabel(primary)}" space. Distinct tastes are kept apart below.`
                    : 'Your long-term taste as a vector. Play or like a few songs to build it.'}
                </p>
              </div>
            </div>

            <div className="taste-vector-status-badge">
              <span className="taste-status-pill">
                <span className="taste-profile-status__dot" />
                <span>{tasteVector?.length ? 'Profile ready' : 'Waiting for data'}</span>
              </span>
              <span className="taste-status-divider">|</span>
              <span className="taste-status-info">
                {tasteVector?.length ? `${tasteVector.length}-dimensional vector · ` : ''}{tasteSignalCount.toLocaleString()} listening signal{tasteSignalCount === 1 ? '' : 's'}
              </span>
            </div>
          </div>

          <div className="taste-vector-content-grid">
            <div className="taste-vector-chart-card taste-vector-card">
              <div className="vector-y-axis" aria-hidden="true">
                <span>+max</span>
                <span>0</span>
                <span>−max</span>
              </div>

              <div className="vector-bars-container">
                {bars.length > 0 ? (
                  <div className="vector-bars-flex" role="img" aria-label={`${tasteVector.length}-dimensional musical taste vector graph`}>
                    {bars.map((val, i) => {
                      const pct = signedTasteBarHeight(val, barScale);
                      const positive = val >= 0;
                      const quarter = i / bars.length;
                      let barColor = '#38bdf8';
                      if (quarter >= 0.75) barColor = '#f59e0b';
                      else if (quarter >= 0.5) barColor = '#c084fc';
                      else if (quarter >= 0.25) barColor = '#6366f1';

                      return (
                        <div key={i} className="vector-bar-column" title={`Dimension${vectorGroup > 1 ? 's' : ''} ${(i * vectorGroup) + 1}${vectorGroup > 1 ? `–${Math.min(tasteVector.length, (i + 1) * vectorGroup)}` : ''}: ${val.toFixed(3)}`}>
                          <span
                            className={`vector-bar vector-bar--pos ${positive ? 'vector-bar--positive' : 'vector-bar--negative'}`}
                            style={{
                              height: `${pct}%`,
                              bottom: positive ? '50%' : 'auto',
                              top: positive ? 'auto' : '50%',
                              backgroundColor: barColor,
                              boxShadow: pct > 0 ? `0 0 5px ${barColor}55` : 'none',
                            }}
                          />
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <div className="vector-empty-state">
                    Play or like a few songs and your taste vector will appear here.
                  </div>
                )}
              </div>
            </div>

            <div className="taste-vector-insights-card taste-insights-card">
              <h4 className="insights-title">Taste Vector Insights</h4>
              <ul className="insights-list">
                <li>
                  <div className="insights-icon-wrap">
                    <Music size={15} />
                  </div>
                  <div>
                    <strong>{primary?.interests.length > 1 ? `${primary.interests.length} separate tastes` : 'One taste so far'}</strong>
                    <p>{primary?.interests.length > 1 ? 'Songs are matched to the taste they fit best, not an average of all of them' : 'A second taste appears once your listening splits into distinct groups'}</p>
                  </div>
                </li>
                <li>
                  <div className="insights-icon-wrap">
                    <Lock size={15} />
                  </div>
                  <div>
                    <strong>Local computation</strong>
                    <p>Calculated in-browser from your playback history</p>
                  </div>
                </li>
                <li>
                  <div className="insights-icon-wrap">
                    <Shield size={15} />
                  </div>
                  <div>
                    <strong>Portable passport</strong>
                    <p>Export it below to use your taste in other apps. No play history is included</p>
                  </div>
                </li>
              </ul>
            </div>
          </div>
        </section>

        <section className="memory-section" aria-label="Listening memory">
          <div className="affinities-header">
            <div className="affinities-title-row">
              <Clock size={18} className="affinities-icon" />
              <div>
                <h3 className="section-heading">Listening memory</h3>
                <span className="section-subtitle">What autoplay is resting and why. Songs you tap always play.</span>
              </div>
            </div>
          </div>
          {memorySections && (
            <div className="memory-groups">
              <div className="memory-group">
                <h4>Cooling down</h4>
                {memorySections.cooling.length === 0 && <span className="empty-subtext" style={{ color: 'var(--text-muted)' }}>Nothing is resting.</span>}
                {memorySections.cooling.slice(0, 8).map(item => (
                  <div key={item.song.songKey} className="memory-row">
                    <a className="memory-row__title" href={`#/?panel=info&info-songKey=${encodeURIComponent(item.song.songKey)}`} title={cleanTrackTitle(item.song.track)}>{cleanTrackTitle(item.song.track)}<small>{item.song.artist}</small></a>
                    <span className="memory-row__meta">until {item.untilLabel}{item.reason ? ` · ${item.reason}` : ''}</span>
                  </div>
                ))}
              </div>
              <div className="memory-group">
                <h4>Fading skip penalty</h4>
                {memorySections.fading.length === 0 && <span className="empty-subtext" style={{ color: 'var(--text-muted)' }}>No recent skips are counting against songs.</span>}
                {memorySections.fading.slice(0, 8).map(item => (
                  <div key={item.song.songKey} className="memory-row">
                    <a className="memory-row__title" href={`#/?panel=info&info-songKey=${encodeURIComponent(item.song.songKey)}`} title={cleanTrackTitle(item.song.track)}>{cleanTrackTitle(item.song.track)}<small>{item.song.artist}</small></a>
                    <span className="memory-bar" role="img" aria-label={`Penalty ${Math.round(item.penalty * 100)} percent`}>
                      <span className="memory-bar__fill" style={{ width: `${Math.min(100, Math.round(item.share * 100))}%` }} />
                    </span>
                    <span className="memory-row__meta">-{Math.round(item.penalty * 100)}%</span>
                  </div>
                ))}
              </div>
              <div className="memory-group">
                <h4>Recently forgiven</h4>
                {memorySections.forgiven.length === 0 && <span className="empty-subtext" style={{ color: 'var(--text-muted)' }}>No completions or picks of yours in the last day.</span>}
                {memorySections.forgiven.slice(0, 8).map(item => (
                  <div key={item.song.songKey} className="memory-row">
                    <a className="memory-row__title" href={`#/?panel=info&info-songKey=${encodeURIComponent(item.song.songKey)}`} title={cleanTrackTitle(item.song.track)}>{cleanTrackTitle(item.song.track)}<small>{item.song.artist}</small></a>
                    <span className="memory-row__meta">{item.kind}</span>
                  </div>
                ))}
              </div>
            </div>
          )}
          <details className="how-picks">
            <summary>How picks are made</summary>
            <dl>
              {numbers.map(row => (
                <div key={row.label} className="how-picks__row">
                  <dt>{row.label}</dt>
                  <dd><strong>{row.value}</strong><small>{row.note}</small></dd>
                </div>
              ))}
            </dl>
          </details>
        </section>

        <section className="passport-panel" aria-label="Taste passport">
          <div className="passport-header">
            <Layers size={18} className="taste-vector-icon" />
            <div>
              <h3 className="taste-vector-title">Taste Passport</h3>
              <p className="taste-vector-subtitle">
                A portable file that describes your taste to any app or person. It holds no play history: only the shape of your taste.
              </p>
            </div>
          </div>

          <ul className="passport-layers">
            <li>
              <strong>Sound space</strong>
              <span>
                {passport?.spaces.find(space => space.interoperable)
                  ? `${passport.spaces.find(space => space.interoperable).model} · works in any app using the same open model`
                  : passport?.spaces.find(space => space.vectorType === 'learned-audio')
                    ? `${passport.spaces.find(space => space.vectorType === 'learned-audio').model} · available in this app; other apps need the same model and pack revision`
                    : activeAudioSpace?.model === 'fusion-v4'
                      ? 'Fusion vectors are active locally, but there is no revision-safe sound space to include in this passport yet.'
                      : 'Not available yet. Analyse songs with the Mac worker to add one.'}
              </span>
            </li>
            <li>
              <strong>Anchor tracks</strong>
              <span>{passport?.anchors.liked.length || 0} songs that define your taste. Any app can match them to its own catalogue.</span>
            </li>
            <li>
              <strong>Genres, moods, artists</strong>
              <span>A coarse fallback for apps that share no model with you.</span>
            </li>
          </ul>

          <div className="passport-actions">
            <button
              type="button"
              className="taste-export-btn"
              disabled={!canExport}
              onClick={() => downloadJson(passport, `sisic-taste-passport-${today}.json`)}
            >
              <Download size={15} />
              <span>Export passport</span>
            </button>
            <button type="button" className="taste-export-btn passport-btn--ghost" onClick={() => fileInputRef.current?.click()}>
              <Upload size={15} />
              <span>Import a passport</span>
            </button>
            <input ref={fileInputRef} type="file" accept="application/json,.json" className="passport-file-input" onChange={handleImportFile} aria-label="Import a taste passport file" />
            {typeof onImportListeningHistory === 'function' && (
              <>
                <button
                  type="button"
                  className="taste-export-btn passport-btn--ghost"
                  disabled={importingHistory}
                  onClick={() => historyInputRef.current?.click()}
                >
                  <Upload size={15} />
                  <span>{importingHistory ? 'Importing history...' : 'Import Spotify / YTM history'}</span>
                </button>
                <input
                  ref={historyInputRef}
                  type="file"
                  accept=".zip,.json,application/zip,application/json"
                  className="passport-file-input"
                  onChange={handleImportHistoryFile}
                  aria-label="Import Spotify or YouTube Music history archive"
                />
              </>
            )}
          </div>

          {externalHistoryPack?.events?.length > 0 && (
            <p className="passport-notice passport-notice--info" role="status">
              Active external history: {externalHistoryPack.events.length.toLocaleString()} events
              {externalHistoryPack.sources?.spotify?.matchedStreams ? ` · Spotify ${externalHistoryPack.sources.spotify.matchedStreams.toLocaleString()}` : ''}
              {externalHistoryPack.sources?.youtubeMusic?.matchedStreams ? ` · YTM ${externalHistoryPack.sources.youtubeMusic.matchedStreams.toLocaleString()}` : ''}
              {personalRankerState?.collabEnabled ? ` · Co-occurrence graph active (${personalRankerState.collabGraph?.edgeCount?.toLocaleString?.() || 0} edges)` : ''}
            </p>
          )}

          {notice.text && <p className={`passport-notice passport-notice--${notice.tone}`} role="status">{notice.text}</p>}

          {imported && theirMix && (
            <div className="passport-import">
              <div className="passport-import__head">
                <div>
                  <strong>From {imported.passport.generator.name}</strong>
                  <span>
                    {imported.fileName}
                    {imported.passport.createdAt ? ` · ${new Date(imported.passport.createdAt).toLocaleDateString()}` : ''}
                    {` · ${imported.passport.anchors.liked.length} anchor tracks`}
                  </span>
                </div>
                <button type="button" className="passport-link" onClick={() => { setImported(null); setNotice({ tone: 'info', text: '' }); }}>Remove</button>
              </div>
              {imported.passport.descriptors.genres.length > 0 && (
                <div className="artist-chips-container">
                  {imported.passport.descriptors.genres.slice(0, 5).map(genre => (
                  <div key={genre.label} className="artist-affinity-chip" style={{ padding: '4px 10px', borderRadius: '999px', background: 'var(--bg-raised)', color: 'var(--text-muted)' }}><span className="chip-name">{genre.label}</span></div>
                  ))}
                </div>
              )}
              <p className="passport-import__how">{theirMix.songs.length ? `A ${theirMix.songs.length}-song mix from your library is ready. ${theirMix.explanation}` : theirMix.explanation}</p>
              <div className="passport-actions">
                <button type="button" className="taste-export-btn" disabled={!theirMix.songs.length || !onPlayMix} onClick={() => playMix(theirMix, 'their mix')}>
                  <Play size={15} />
                  <span>Play their mix</span>
                </button>
                <button
                  type="button"
                  className="taste-export-btn passport-btn--ghost"
                  disabled={!canExport || !onPlayMix}
                  onClick={() => playMix(scoreLibraryWithPassport(blendedPassport(), pool, { limit: MIX_SIZE, gemmaVectors }), 'a blend of you both')}
                >
                  <Merge size={15} />
                  <span>Play a blend of us</span>
                </button>
                <button
                  type="button"
                  className="taste-export-btn passport-btn--ghost"
                  disabled={!canExport}
                  onClick={() => downloadJson(blendedPassport(), `sisic-taste-blend-${today}.json`)}
                >
                  <Download size={15} />
                  <span>Export blend</span>
                </button>
              </div>
            </div>
          )}

          <p className="passport-privacy"><Info size={14} aria-hidden="true" /> Passports are built and read on this device. Nothing is uploaded, and imported files are checked and size-limited before use.</p>
        </section>
      </div>
    </div>
  );
}
