import { displayTrackTitle } from '../services/titleClean.js';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronRight, FileDown, FileUp, Merge, Play } from 'lucide-react';
import {
  blendTastePassports,
  binTasteVector,
  parseTastePassport,
  scoreLibraryWithPassport,
  resolveListeningTime,
  rankCoreArtists,
  signedTasteBarHeight,
  TASTE_PASSPORT_MAX_BYTES,
} from '../services/tastePassportService.js';
import { buildTastePassportAsync } from '../services/recsWorkerClient.js';
import { getPlaybackContext } from '../services/contextualRecommendationService.js';
import { chooseGalaxySpace } from '../services/galaxyService.js';
import { formatDate } from '../services/songFacts.js';
import { countOf } from '../utils/format.js';
import { Dialog } from './Dialog.jsx';
import { describeMemory, recommenderNumbers } from '../services/memoryView.js';
import { AsyncArtworkImage } from './AsyncArtworkImage.jsx';

const MAX_BARS = 64;
const songLink = song => `#/?panel=info&info-songKey=${encodeURIComponent(song.songKey)}`;

/** 1.4 million minutes means nothing; days and hours do. */
function listeningLabel(minutes) {
  if (!Number.isFinite(minutes)) return 'None yet';
  if (minutes < 60) return `${Math.round(minutes)} min`;
  return `${Math.round(minutes / 60).toLocaleString()} hours`;
}

function MemoryRow({ song, children }) {
  return (
    <a className="memory-row" href={songLink(song)}>
      <span className="track-row__name"><strong>{displayTrackTitle(song.track)}</strong><small>{song.artist}</small></span>
      <span className="memory-row__meta">{children}</span>
    </a>
  );
}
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

let lastPassport = null; // reopening shows the last answer at once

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
  playsSince = '',
}) {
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
  const [passport, setPassport] = useState(() => (lastPassport?.songs === songs ? lastPassport.passport : null));
  useEffect(() => {
    if (!isOpen) return undefined;
    let active = true;
    buildTastePassportAsync({ songs, playbackEvents: playbackEvents || [], likedSongKeys, gemmaVectors }).then(result => {
      lastPassport = { songs, passport: result };
      if (active) setPassport(result);
    });
    return () => { active = false; };
  }, [isOpen, songs, playbackEvents, likedSongKeys, gemmaVectors]);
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
  const rankedArtists = useMemo(
    () => rankCoreArtists(songs, [...(playbackEvents || []), ...(externalHistoryPack?.events || [])]),
    [songs, playbackEvents, externalHistoryPack],
  );
  const coreArtistCount = rankedArtists.length;
  const topArtists = rankedArtists.slice(0, 8);

  const memorySections = useMemo(
    () => (isOpen && listeningMemory ? describeMemory(listeningMemory.memory, songs, { now: listeningMemory.now }) : null),
    [isOpen, listeningMemory, songs],
  );
  const numbers = useMemo(() => recommenderNumbers(), []);

  const artistSongMap = useMemo(() => {
    const map = new Map();
    for (const song of songs) {
      const artist = String(song.artist || '').split(/\s*(?:,|&|\bfeat\.?|\bft\.?)\s*/i)[0].trim();
      if (artist && !map.has(artist.toLocaleLowerCase())) {
        map.set(artist.toLocaleLowerCase(), song);
      }
    }
    return map;
  }, [songs]);

  const listeningTime = useMemo(() => resolveListeningTime({
    events: playbackEvents,
    externalEvents: externalHistoryPack?.events,
    songs,
    fallbackMinutes: metrics.estimatedListeningMinutes,
  }), [playbackEvents, externalHistoryPack, songs, metrics.estimatedListeningMinutes]);

  const oldestPlay = useMemo(() => (playbackEvents || []).reduce((oldest, { createdAt }) => (createdAt && (!oldest || createdAt < oldest) ? createdAt : oldest), ''), [playbackEvents]);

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
    setNotice({ tone: result.errors.length ? 'warn' : 'info', text: result.errors.length ? `Imported, but ${countOf(result.errors.length, 'part')} skipped: ${result.errors[0]}` : `Imported ${file.name}. Nothing leaves your device.` });
  };

  const handleImportHistoryFile = async event => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file || typeof onImportListeningHistory !== 'function') return;
    setImportingHistory(true);
    setNotice({ tone: 'info', text: `Importing ${file.name}…` });
    try {
      const result = await onImportListeningHistory(file);
      const eventsCount = result?.merged?.events?.length || 0;
      const likesCount = result?.merged?.likedSongKeys?.length || 0;
      setNotice({
        tone: 'info',
        text: `Imported ${file.name}: ${countOf(eventsCount, 'play')} and ${countOf(likesCount, 'like')} added.${result?.imported?.unreadable?.length ? ` Could not be read: ${result.imported.unreadable.join(', ')}.` : ''}`,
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
    setNotice({ tone: 'info', text: `Playing ${label}: ${countOf(mix.songs.length, 'song')}. ${mix.explanation}` });
  };

  const blendedPassport = () => (passport && imported ? blendTastePassports(passport, imported.passport) : null);

  const librarySize = [libraryStats?.library, metrics.totalSongs, songs.length].find(Number.isFinite);
  const interests = primary?.interests || [];
  const interopSpace = passport?.spaces.find(space => space.interoperable);
  const learnedSpace = passport?.spaces.find(space => space.vectorType === 'learned-audio');
  const history = externalHistoryPack?.events?.length ? externalHistoryPack : null;

  return (
    <Dialog className="taste-profile-modal" title="Your taste" onClose={onClose}>
        <div className="taste-body">
          <dl className="stat-row">
            <div><dt>Time listening</dt><dd title={listeningTime.estimated ? 'Older plays did not record how long a song sounded, so part of this is worked out from positions and song lengths' : undefined}>{listeningTime.estimated && Number.isFinite(listeningTime.minutes) ? 'About ' : ''}{listeningLabel(listeningTime.minutes)}</dd></div>
            <div><dt>Songs</dt><dd>{librarySize.toLocaleString()}</dd></div>
            <div><dt>Artists played</dt><dd>{coreArtistCount.toLocaleString()}</dd></div>
          </dl>
          {playsSince
            ? <p className="taste-note">Your newest plays, from {formatDate(playsSince)} on{history ? ', and your imported history' : ''}. “Export my data” has the older ones too.</p>
            : oldestPlay && <p className="taste-note">Your plays since {formatDate(oldestPlay)}{history ? ', and your imported history' : ''}.{playsSince === null && ' Your account could not be read just now, so some may be missing.'}</p>}

          {interests.length > 0 && (
            <section aria-labelledby="taste-sounds">
              <h3 id="taste-sounds">{interests.length > 1 ? 'Your sounds' : 'Your sound'}</h3>
              <ul className="taste-sounds">
                {interests.map((interest, index) => {
                  const pct = interest?.weight != null && Number.isFinite(Number(interest.weight)) ? Math.round(Number(interest.weight) * 100) : null;
                  return (
                    <li key={interest.label} style={{ '--ink': `var(--ink-${(index % 8) + 1})` }}>
                      <span className="taste-sounds__name">{interest.label}</span>
                      <span className="taste-sounds__pct" title={pct === null ? 'Share not known' : undefined}>{pct === null ? '' : `${pct}%`}</span>
                      <span className="taste-sounds__bar" aria-hidden="true">{pct !== null && <span style={{ width: `${Math.max(2, pct)}%` }} />}</span>
                    </li>
                  );
                })}
              </ul>
              {currentBucketEntry && (
                <p className="taste-note">Picks right now also lean on {countOf(currentBucketEntry.sessions, `earlier ${currentBucket} session`)}.</p>
              )}
            </section>
          )}

          <section aria-labelledby="taste-artists">
            <h3 id="taste-artists">Artists you play most</h3>
            {topArtists.length === 0
              ? <p className="taste-note">Listen to a song for 30 seconds, or half its length, and its artist shows up here.</p>
              : (
                <ol className="taste-artists">
                  {topArtists.map(item => {
                    const song = artistSongMap.get(item.artist.toLowerCase());
                    return (
                      <li key={item.artist}>
                        <a href={`#/artist/${encodeURIComponent(item.artist)}`}>
                          <AsyncArtworkImage song={song || { artist: item.artist, track: item.artist }} alt="" size={160} sizes="80px" />
                          <span className="track-row__name"><strong>{item.artist}</strong><small>{countOf(item.plays, 'play')}</small></span>
                        </a>
                      </li>
                    );
                  })}
                </ol>
              )}
          </section>

          <section aria-labelledby="taste-memory">
            <h3 id="taste-memory">What autoplay is holding back</h3>
            <p className="taste-note">Songs you tap always play. This only affects what gets picked for you.</p>
            {memorySections && (
              <div className="memory-groups">
                <div>
                  <h4>Resting</h4>
                  {memorySections.cooling.length === 0 && <p className="taste-note">Nothing is resting.</p>}
                  {memorySections.cooling.slice(0, 8).map(item => (
                    <MemoryRow key={item.song.songKey} song={item.song}>until {item.untilLabel}{item.reason ? `, ${item.reason}` : ''}</MemoryRow>
                  ))}
                </div>
                <div>
                  <h4>Picked less after a skip</h4>
                  {memorySections.fading.length === 0 && <p className="taste-note">No recent skips count against a song.</p>}
                  {memorySections.fading.slice(0, 8).map(item => (
                    <MemoryRow key={item.song.songKey} song={item.song}>{Math.round(item.penalty * 100)}% less</MemoryRow>
                  ))}
                </div>
                <div>
                  <h4>Back in rotation</h4>
                  {memorySections.forgiven.length === 0 && <p className="taste-note">Nothing finished or picked by you in the last day.</p>}
                  {memorySections.forgiven.slice(0, 8).map(item => (
                    <MemoryRow key={item.song.songKey} song={item.song}>{item.kind}</MemoryRow>
                  ))}
                </div>
              </div>
            )}
          </section>

          <section aria-labelledby="taste-passport">
            <h3 id="taste-passport">Share your taste</h3>
            <p className="taste-note">A taste passport is one small file with the shape of your taste and {countOf(passport?.anchors.liked.length || 0, 'song')} that define it. It leaves out your play history. It is made and read on this device; nothing is uploaded.</p>
            <div className="button-row">
              <button type="button" className="btn-primary" disabled={!canExport} onClick={() => downloadJson(passport, `sisic-taste-passport-${today}.json`)}>
                <FileDown size={16} /> Export passport
              </button>
              <button type="button" className="panel-action-btn" onClick={() => fileInputRef.current?.click()}><FileUp size={16} /> Open a passport</button>
              <input ref={fileInputRef} type="file" accept="application/json,.json" className="import-input" onChange={handleImportFile} aria-label="Import a taste passport file" />
              {typeof onImportListeningHistory === 'function' && (
                <>
                  <button type="button" className="panel-action-btn" disabled={importingHistory} onClick={() => historyInputRef.current?.click()}>
                    <FileUp size={16} /> {importingHistory ? 'Importing history…' : 'Import Spotify or YouTube Music history'}
                  </button>
                  <input ref={historyInputRef} type="file" accept=".zip,.json,application/zip,application/json" className="import-input" onChange={handleImportHistoryFile} aria-label="Import Spotify or YouTube Music history archive" />
                </>
              )}
            </div>

            {notice.text && <p className={`taste-notice${notice.tone === 'info' ? '' : ' taste-notice--error'}`} role="status">{notice.text}</p>}

            {imported && theirMix && (
              <div className="taste-import">
                <div className="taste-import__head">
                  <div>
                    <strong>From {imported.passport.generator.name}</strong>
                    <small>
                      {imported.fileName}
                      {imported.passport.createdAt ? `, ${new Date(imported.passport.createdAt).toLocaleDateString()}` : ''}
                      {`, ${countOf(imported.passport.anchors.liked.length, 'song')}`}
                    </small>
                  </div>
                  <button type="button" className="text-btn" onClick={() => { setImported(null); setNotice({ tone: 'info', text: '' }); }}>Remove</button>
                </div>
                {imported.passport.descriptors.genres.length > 0 && <p>{imported.passport.descriptors.genres.slice(0, 5).map(genre => genre.label).join(', ')}</p>}
                <p className="taste-note">{theirMix.songs.length ? `A ${theirMix.songs.length}-song mix from your library is ready. ${theirMix.explanation}` : theirMix.explanation}</p>
                <div className="button-row">
                  <button type="button" className="btn-primary" disabled={!theirMix.songs.length || !onPlayMix} onClick={() => playMix(theirMix, 'their mix')}><Play size={16} fill="currentColor" /> Play their mix</button>
                  <button type="button" className="panel-action-btn" disabled={!canExport || !onPlayMix} onClick={() => playMix(scoreLibraryWithPassport(blendedPassport(), pool, { limit: MIX_SIZE, gemmaVectors }), 'a blend of you both')}><Merge size={16} /> Play a blend of us</button>
                  <button type="button" className="panel-action-btn" disabled={!canExport} onClick={() => downloadJson(blendedPassport(), `sisic-taste-blend-${today}.json`)}><FileDown size={16} /> Export blend</button>
                </div>
              </div>
            )}
          </section>

          <details className="advanced">
            <summary>How picks are made <ChevronRight size={16} /></summary>
            <dl className="facts facts--notes">
              {numbers.map(row => (
                <div key={row.label}><dt>{row.label}<small>{row.note}</small></dt><dd>{row.value}</dd></div>
              ))}
            </dl>
          </details>

          <details className="advanced">
            <summary>The numbers behind it <ChevronRight size={16} /></summary>
            {bars.length > 0 ? (
              <figure className="taste-vector">
                <div role="img" aria-label={`Your taste as ${tasteVector.length} numbers`}>
                  {bars.map((value, index) => (
                    <span
                      key={index}
                      title={`${(index * vectorGroup) + 1}${vectorGroup > 1 ? `–${Math.min(tasteVector.length, (index + 1) * vectorGroup)}` : ''}: ${value.toFixed(3)}`}
                      className={value >= 0 ? 'is-up' : 'is-down'}
                      style={{ '--h': `${signedTasteBarHeight(value, barScale)}%` }}
                    />
                  ))}
                </div>
                <figcaption>Your long-term taste: {tasteVector.length} numbers in the {spaceLabel(primary)} space, from {tasteSignalCount.toLocaleString()} plays, skips and likes. {interests.length > 1 ? 'Songs are matched to whichever of your sounds they fit best, not to an average.' : 'A second sound appears once your listening splits into distinct groups.'}</figcaption>
              </figure>
            ) : <p className="taste-note">Play or like a few songs and this fills in.</p>}
            <p className="taste-note">
              {interopSpace
                ? `The passport carries ${interopSpace.model} data, which any app using the same open model can read.`
                : learnedSpace
                  ? `The passport carries ${learnedSpace.model} data. Other apps need the same model and version to read it.`
                  : activeAudioSpace?.model === 'fusion-v4'
                    ? 'Sound matching is on, but the passport has no sound data yet because its version is not recorded.'
                    : 'The passport has no sound data yet. Analyse songs with the Mac app to add it.'}
            </p>
            {history && (
              <p className="taste-note">
                Imported history: {countOf(history.events.length, 'play')}
                {history.sources?.spotify?.matchedStreams ? `, ${history.sources.spotify.matchedStreams.toLocaleString()} from Spotify` : ''}
                {history.sources?.youtubeMusic?.matchedStreams ? `, ${history.sources.youtubeMusic.matchedStreams.toLocaleString()} from YouTube Music` : ''}
                {personalRankerState?.collabEnabled ? `, giving ${personalRankerState.collabGraph?.edgeCount?.toLocaleString?.() || 0} links between songs you play together` : ''}.
              </p>
            )}
          </details>
        </div>
    </Dialog>
  );
}
