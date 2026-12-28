// Local design fixture: the real library from mac-app/.cache, playing CC0 test music (./audio), muted.
// Vite's production entry does not include this file. Nothing is written to Drive.
//
// ?state=signin | empty | offline | drive-error | importing   selects a state (default: full library)
// ?theme=dark|light                                             overrides the saved theme
// ?sound=1                                                       plays through the speakers
import './quiet.js';
import React, { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { driveService } from '../../src/services/GoogleDriveService.js';
import { db, bulkSeedSnapshotToDb, getPlaylistSnapshotForDrive, syncDownloadJobsToDb } from '../../src/db.js';
import { importGemmaVectors } from '../../src/services/gemmaVectors.js';
import { soundPack } from '../../src/services/assistant.js';
import { packCoverFor, setCoversPack } from '../../src/services/covers.js';
import { setStylesPack } from '../../src/services/songStyles.js';
import { setBestPartsPack } from '../../src/services/bestPart.js';
import { setLyricsPack } from '../../src/services/syncedLyrics.js';
import { GROOVES_FILENAME, shortCode } from '../../src/services/groovePictures.js';
import { asSongRecord } from '../../src/songIdentity.js';

if (!import.meta.env.DEV) throw new Error('The fixture only runs in the development server.');
const params = new URLSearchParams(location.search);
const state = params.get('state') || '';
const theme = params.get('theme') || localStorage.getItem('sisic_theme') || 'dark';
localStorage.setItem('sisic_theme', theme);
document.documentElement.setAttribute('data-theme', theme);

// Public artwork and Wikipedia lookups are the only requests that may leave this machine.
const ART_HOSTS = /(^|\.)(itunes\.apple\.com|mzstatic\.com|dzcdn\.net|wikipedia\.org|wikidata\.org)$/;
const localFetch = window.fetch.bind(window);
window.fetch = (input, options) => {
  const url = new URL(typeof input === 'string' ? input : (input.url || String(input)), location.href);
  const local = url.origin === location.origin || ['blob:', 'data:'].includes(url.protocol);
  if (local && url.pathname.startsWith('/api/discover/')) return discoverAnswer(url);
  if (!local && !ART_HOSTS.test(url.hostname)) return Promise.resolve(new Response('{}', { status: 503 }));
  return localFetch(input, options);
};
// Stands in for the discovery service, so Explore's outside lists and YouTube search show here too.
// The first video is Blender's free film; the second does not exist, to show the refusal.
// Search words: "nothing" finds none, "slow" takes 6 s, "broken" fails; any other word finds 20.
const discoverAnswer = async url => {
  const what = url.pathname.split('/').pop(), q = (url.searchParams.get('q') || '').toLowerCase();
  if (state === 'offline' || q.includes('broken')) return new Response('{}', { status: 502 });
  if (what === 'status') return Response.json({ youtube: true });
  // Album facts are the real thing, asked by the dev server.
  if (what === 'details' || what === 'credits') return localFetch(url.href);
  if (q.includes('slow')) await new Promise(done => setTimeout(done, 6000));
  if (q.includes('nothing')) return Response.json({ songs: [] });
  const from = { new: 20, similar: 60, chart: 100, trending: 160, search: 220, playlist: 260, video: 300 }[what];
  const list = ready.slice(from, from + (what === 'video' ? 1 : what === 'search' ? 20 : 30)).map((song, index) => ({
    track: index % 4 === 3 ? song.track : ['Paper Lanterns', 'A Much Longer Title That Goes On (From the Original Motion Picture)', 'Nila', 'Rain'][index % 4] + ` ${index + 1}`,
    artist: index % 4 === 3 ? song.artist : ['The Night Desk', 'Anirudh Ravichander, Jonita Gandhi, Dhanush & Others', 'Sid Sriram', 'Kaveri'][index % 4],
    album: '', cover: packCoverFor(song, snapshot.covers), seconds: 200, videoId: index === 1 ? 'sampleError' : 'aqz-KE-bpKQ',
  }));
  return Response.json({ ...(what === 'playlist' ? { title: 'Road trip, the long way round' } : {}), songs: list });
};
if (state === 'offline') Object.defineProperty(navigator, 'onLine', { get: () => false });

const silentTrack = () => {
  const rate = 4000, length = rate * 184;
  const view = new DataView(new ArrayBuffer(44 + length));
  const text = (offset, value) => [...value].forEach((char, i) => view.setUint8(offset + i, char.charCodeAt(0)));
  text(0, 'RIFF'); view.setUint32(4, 36 + length, true); text(8, 'WAVE'); text(12, 'fmt ');
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, rate, true); view.setUint32(28, rate, true); view.setUint16(32, 1, true); view.setUint16(34, 8, true);
  text(36, 'data'); view.setUint32(40, length, true);
  new Uint8Array(view.buffer, 44).fill(128);
  return new Blob([view.buffer], { type: 'audio/wav' });
};
const tracks = await Promise.all(['sweet-sun', 'street-of-love', 'no-cadillac'].map(async name => {
  const response = await localFetch(`/tests/browser/audio/${name}.mp3`);
  const isAudio = response.ok && response.headers.get('content-type')?.startsWith('audio/');
  const blob = isAudio ? await response.blob() : silentTrack();
  return { url: URL.createObjectURL(blob), mimeType: blob.type, size: blob.size };
}));
const trackFor = id => tracks[[...String(id)].reduce((sum, char) => sum + char.charCodeAt(0), 0) % tracks.length];

// The groove file as it is on Drive, with the test music's own grooves. mac-app/build_groove_pack.py drew them.
const grooves = await Promise.all(['sweet-sun', 'street-of-love', 'no-cadillac'].map(async name => {
  const response = await localFetch(`/tests/browser/audio/${name}.groove`);
  return response.ok && !response.headers.get('content-type')?.includes('html') ? response.blob() : null;
}));
const groovePack = () => {
  const list = grooves.every(Boolean) ? ready : [], head = new DataView(new ArrayBuffer(8 + (list.length * 6)));
  head.setUint32(0, 0x53475231); head.setUint32(4, list.length, true);
  const pictures = list.map((song, i) => {
    const picture = grooves[tracks.indexOf(trackFor(song.driveFileId))];
    head.setUint32(8 + (i * 6), shortCode(song.driveFileId), true); head.setUint16(12 + (i * 6), picture.size, true);
    return picture;
  });
  return new Blob([head, ...pictures]);
};

const snapshot = state === 'empty' || state === 'signin'
  ? { songs: [], playlists: [], playbackEvents: [] }
  : await fetch('/@sisic-dev-cache/snapshot').then(response => response.json());
const songs = snapshot.songs.map(raw => asSongRecord(raw));
const ready = songs.filter(song => song.driveFileId);

// Sample worker jobs and duplicates, so Tasks, song review and Duplicates have something in every state.
const minutesAgo = minutes => new Date(Date.now() - minutes * 60000).toISOString();
const sampleJob = (index, status, extra = {}) => {
  const track = ['Paper Lanterns', 'Second Monsoon', 'Harbour Lights', 'Nila', 'Late Checkout', 'Slow Train South', 'Kadhal Rojave (Studio Version)', 'Glass Afternoon'][index];
  const artist = ['The Night Desk', 'Anirudh Ravichander', 'Maren Holt', 'Sid Sriram', 'Dev Hynes', 'Kaveri', 'A.R. Rahman', 'Low Tide Club'][index];
  return { jobId: `sample-job-${index}`, songKey: `sample::${index}`, track, artist, status, createdAt: minutesAgo(40 - index), updatedAt: minutesAgo(10 - index), ...extra };
};
const jobs = songs.length && state !== 'offline' ? [
  sampleJob(0, 'downloading', { progress: 0.62 }),
  sampleJob(1, 'queued'), sampleJob(2, 'queued'), sampleJob(3, 'queued'),
  sampleJob(4, 'needs-review', { reviewCandidates: [
    { videoId: 'aaaaaaaaaa1', title: 'Late Checkout (Official Audio)', uploader: 'Dev Hynes - Topic', duration: 214, score: 0.91, reason: 'Title and artist match; uploaded to the artist topic channel.' },
    { videoId: 'aaaaaaaaaa2', title: 'Late Checkout - Lyrics', uploader: 'Lyric Room', duration: 219, score: 0.74 },
    { videoId: 'aaaaaaaaaa3', title: 'Late Checkout (Live at the Forum) full set', uploader: 'gigarchive', duration: 1260, score: 0.4, durationLimitExceeded: true },
  ] }),
  sampleJob(5, 'failed', { lastError: 'yt-dlp could not find a playable source for this song.' }),
  sampleJob(6, 'needs-review', { duration: 742, durationLimitExceeded: true, reviewCandidates: [] }),
  sampleJob(7, 'blocked'),
] : [];
const jobSongs = jobs.map(({ songKey, track, artist }) => asSongRecord({ songKey, track, artist }));
const duplicates = ready.slice(40, 47).map(song => ({ songKey: song.songKey, driveFileId: song.driveFileId, track: song.track, artist: song.artist, markedAt: minutesAgo(600) }));
const deleted = ['Old Harbour', 'Rain on Tin', 'Second Hand Sun'].map((track, index) => ({ songKey: `sample-deleted::${index}`, track, artist: 'Low Tide Club', album: '', deletedAt: minutesAgo(900 + index), previousDriveFileId: `gone-${index}` }));

setLyricsPack({ songs: Object.fromEntries(ready.map((song, index) => [song.driveFileId, index % 5 === 4 ? { miss: true } : {
  synced: Array.from({ length: 34 }, (_, line) => [4000 + line * 5200, ['Sample line for layout checks', 'The words of the song go here', 'A longer sample line that has to wrap on a narrow phone screen', 'Short line', '', 'Another sample line'][line % 6]]),
}])) });

setBestPartsPack({ songs: Object.fromEntries(ready.map((song, index) => [song.driveFileId, index % 7 === 6 ? { miss: true } : { startSec: 12 + (index % 5) * 20 }])) });
if (snapshot.covers) setCoversPack({ songs: snapshot.covers });
if (snapshot.sounds) soundPack.set({ songs: snapshot.sounds });
if (snapshot.styles && params.get('styles') !== 'off') setStylesPack({ songs: snapshot.styles });

const signedIn = state !== 'signin';
Object.assign(driveService, {
  ...(signedIn ? { accessToken: 'local-fixture-token', tokenExpiry: Date.now() + 86400000, tokenVersion: 'local-fixture', hasAuthorizedSession: true } : {}),
  tokenClient: {},
  driveUserState: { user: { permissionId: 'fixture-user', displayName: 'Fixture' }, tokenVersion: '' },
  getCurrentDriveUser: async () => ({ permissionId: 'fixture-user', displayName: 'Fixture' }),
  refreshTokenSilently: async () => signedIn,
  getAudioStreamUrl: id => trackFor(id).url,
  findJsonIndexFile: async (folder, name) => name === GROOVES_FILENAME && signedIn ? { id: 'grooves', modifiedTime: `${ready.length} ${ready[0]?.driveFileId} ${grooves.map(picture => picture?.size)}` } : null,
  authorizedFetch: async (url, { headers } = {}) => {
    const [from, to] = /\/files\/grooves\?/.test(url) ? headers.Range.slice(6).split('-').map(Number) : [];
    return to ? new Response(groovePack().slice(from, to + 1), { status: 206 }) : new Response('{}', { status: 503 });
  },
  getAudioFileMetadata: async id => ({ id, mimeType: trackFor(id).mimeType, size: trackFor(id).size }),
  loadDriveIndexes: async () => {
    if (state === 'drive-error') throw new Error('Google Drive did not answer. Check your connection and try again.');
    return { songs, playlists: await getPlaylistSnapshotForDrive(), jobs, deleted, duplicates, playbackEvents: snapshot.playbackEvents };
  },
  listDownloadJobs: async () => jobs,
  readSongIndex: async () => ({ songs }),
  fetchSpotifyLibrary: async () => ({ playlists: [] }),
});
for (const name of ['requestSongDownload', 'writePlaylistIndex', 'appendPlaybackLog', 'syncSongIndex', 'updateSongMetadata', 'updateSongReview',
  'recordSourceFeedback', 'retryDownloadSearch', 'selectDownloadCandidate', 'trashDownloadRequest', 'deleteReadySong', 'addDuplicateSong',
  'removeDuplicateSong', 'removeDuplicateSongs', 'removeDeletedSong', 'confirmSongIndexMatch']) {
  driveService[name] = async () => ({ ok: true });
}
for (const name of ['deleteReadySong', 'addDuplicateSong']) {
  driveService[name] = async (folder, { songKey, track, artist, album, driveFileId }) => ({ songKey, track, artist, album, driveFileId, deletedAt: minutesAgo(0) });
}
// A request behaves like the real one: queued, then downloading, then in Drive (7 s in all; "Nila" fails instead).
driveService.requestSongDownload = async song => {
  const job = { jobId: `sample-job-${song.songKey}`, songKey: song.songKey, track: song.track, artist: song.artist, status: 'queued', createdAt: minutesAgo(0), updatedAt: minutesAgo(0) };
  const move = async changes => { Object.assign(job, changes, { updatedAt: minutesAgo(0) }); await syncDownloadJobsToDb([{ ...job }]); };
  jobs.push(job);
  setTimeout(() => move({ status: 'downloading', progress: 0.4 }), 3000);
  setTimeout(async () => {
    if (song.track.startsWith('Nila')) { await move({ status: 'failed', lastError: 'sample failure' }); return; }
    const driveFileId = `sample-drive-${song.songKey}`;
    songs.push({ ...asSongRecord(song), driveFileId });
    await db.songs.where('songKey').equals(song.songKey).modify({ driveFileId });
    await move({ status: 'done', driveFileId });
  }, 7000);
  return { queued: true, job: { ...job } };
};
driveService.findSongFile = async song => (song.driveFileId ? { id: song.driveFileId, mimeType: trackFor(song.driveFileId).mimeType } : null);
window.google = { accounts: { oauth2: { initTokenClient: () => ({}) } } };

if (songs.length && await db.songs.count() < songs.length) {
  await bulkSeedSnapshotToDb({ songs: [...songs, ...jobSongs], playlists: snapshot.playlists, playbackEvents: snapshot.playbackEvents });
  if (snapshot.vectorsPayload) await importGemmaVectors(snapshot.vectorsPayload, songs, { replaceFusionPack: true });
}
if (jobs.length) await syncDownloadJobsToDb(jobs);
if (state === 'empty' || state === 'signin') await Promise.all(db.tables.map(table => table.clear()));
if (state === 'importing') {
  await db.importJobs.bulkPut([
    { jobId: 'imp-1', fileName: 'Harbour Lights.flac', status: 'importing', progress: 0.45, createdAt: minutesAgo(1), updatedAt: minutesAgo(0) },
    { jobId: 'imp-2', fileName: 'Voice memo 14 (final mix) (master).m4a', status: 'reading-metadata', progress: 0.1, createdAt: minutesAgo(1), updatedAt: minutesAgo(0) },
    { jobId: 'imp-3', fileName: 'broken.aiff', status: 'failed', message: 'The file could not be decoded.', createdAt: minutesAgo(2), updatedAt: minutesAgo(0) },
  ]);
} else await db.importJobs?.where('jobId').startsWith('imp-').delete().catch(() => {});

window.__fixture = { db, songs, ready, driveService };
const { default: App } = await import('../../src/App.jsx');
createRoot(document.getElementById('root')).render(<StrictMode><App /></StrictMode>);
