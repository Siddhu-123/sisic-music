import { db, syncLibraryToDb } from '../db.js';
import { getSongKey } from '../songIdentity.js';

const TEST_SEED_VERSION = 2;

export const TEST_DEMO_SONGS = [
  {
    artist: 'Rex Orange County',
    track: 'Pluto Projector (Live at Rak Studios)',
    album: 'Live at Rak Studios',
    playlistName: 'Liked Songs',
    bpm: 80,
    musicalKey: 'F',
    energy: 0.48,
    loudnessLufs: -11.4,
    duration: 215,
    playCount: 18,
    testAudioUrl: './qa-audio/track-01.mp3',
  },
  {
    artist: 'Anirudh Ravichander',
    track: 'Anbenum (From "Leo")',
    album: 'Leo (Original Motion Picture Soundtrack)',
    playlistName: 'Liked Songs',
    bpm: 102,
    musicalKey: 'Dm',
    energy: 0.62,
    loudnessLufs: -10.2,
    duration: 214,
    playCount: 15,
    testAudioUrl: './qa-audio/track-02.mp3',
  },
  {
    artist: 'CLIMA LINDO',
    track: 'CLIMA LINDO',
    album: 'Single',
    playlistName: 'Late Night Synth',
    bpm: 126,
    musicalKey: 'Fm',
    energy: 0.85,
    loudnessLufs: -8.8,
    duration: 92,
    playCount: 22,
    testAudioUrl: './qa-audio/track-03.mp3',
  },
  {
    artist: 'Anirudh Ravichander',
    track: 'Hukum (Thalaivar Alappara)',
    album: 'Jailer',
    playlistName: 'Late Night Synth',
    bpm: 132,
    musicalKey: 'Em',
    energy: 0.91,
    loudnessLufs: -7.9,
    duration: 184,
    playCount: 27,
    testAudioUrl: './qa-audio/track-04.mp3',
  },
  {
    artist: 'Bappi Lahiri',
    track: 'Raga of Madness',
    album: 'Disco & Psych',
    playlistName: 'Focus & Beats',
    bpm: 116,
    musicalKey: 'Am',
    energy: 0.74,
    loudnessLufs: -10.5,
    duration: 198,
    playCount: 11,
    testAudioUrl: './qa-audio/track-05.mp3',
  },
  {
    artist: 'BL Studio',
    track: 'MATRIX (Studio Loop)',
    album: 'Studio Loops',
    playlistName: 'Focus & Beats',
    bpm: 120,
    musicalKey: 'Cm',
    energy: 0.79,
    loudnessLufs: -9.6,
    duration: 128,
    playCount: 14,
    testAudioUrl: './qa-audio/track-06.mp3',
  },
  {
    artist: 'Radhan',
    track: 'Emitemitemito',
    album: 'Arjun Reddy',
    playlistName: 'Liked Songs',
    bpm: 94,
    musicalKey: 'Gm',
    energy: 0.54,
    loudnessLufs: -11.9,
    duration: 224,
    playCount: 16,
    testAudioUrl: './qa-audio/track-07.mp3',
  },
  {
    artist: 'Vishal-Shekhar',
    track: 'Meherbaan',
    album: 'Bang Bang',
    playlistName: 'Liked Songs',
    bpm: 98,
    musicalKey: 'C',
    energy: 0.59,
    loudnessLufs: -10.8,
    duration: 302,
    playCount: 13,
    testAudioUrl: './qa-audio/track-08.mp3',
  },
];

const wavUrlCache = new Map();

/**
 * Fallback in-memory PCM WAV Blob URL if a track has no testAudioUrl.
 */
export function createSynthWavUrl(freqHz = 220, durationSec = 4) {
  const key = `${freqHz}:${durationSec}`;
  if (wavUrlCache.has(key)) return wavUrlCache.get(key);

  const sampleRate = 8000;
  const numSamples = Math.floor(sampleRate * durationSec);
  const buffer = new ArrayBuffer(44 + numSamples * 2);
  const view = new DataView(buffer);

  const writeStr = (offset, str) => {
    for (let i = 0; i < str.length; i += 1) view.setUint8(offset + i, str.charCodeAt(i));
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + numSamples * 2, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, numSamples * 2, true);

  for (let i = 0; i < numSamples; i += 1) {
    const t = i / sampleRate;
    const env = Math.min(1, t / 0.08) * Math.min(1, (durationSec - t) / 0.12);
    const tone = 0.6 * Math.sin(2 * Math.PI * freqHz * t)
      + 0.3 * Math.sin(2 * Math.PI * freqHz * 1.5 * t);
    const sample = Math.max(-1, Math.min(1, tone * env * 0.25));
    view.setInt16(44 + i * 2, Math.round(sample * 32767), true);
  }

  const blob = new Blob([buffer], { type: 'audio/wav' });
  const url = URL.createObjectURL(blob);
  wavUrlCache.set(key, url);
  return url;
}

/**
 * Seeds real QA demo tracks and playlists into IndexedDB when running
 * in an isolated AI-agent test session.
 */
export async function seedTestLibraryIfEmpty() {
  const versionEntry = await db.metadata.get('testSeedVersion').catch(() => null);
  const count = await db.songs.count();

  if (count > 0 && versionEntry?.value === TEST_SEED_VERSION) {
    return { seeded: false, totalSongs: count };
  }

  // Upgrade from older synthetic seed if present without touching user data.
  if (count > 0) {
    const existingTestSongs = await db.songs.filter(s => s.isTestTrack === true || s.source === 'test-seed').toArray();
    if (existingTestSongs.length === 0) {
      return { seeded: false, totalSongs: count };
    }
    const oldKeys = existingTestSongs.map(s => s.songKey);
    await db.transaction('rw', db.songs, db.playlistSongs, async () => {
      await db.songs.bulkDelete(existingTestSongs.map(s => s.id));
      await db.playlistSongs.where('songKey').anyOf(oldKeys).delete();
    });
  }

  const rows = TEST_DEMO_SONGS.map(track => ({
    ...track,
    songKey: getSongKey(track.artist, track.track),
    source: 'test-seed',
    isTestTrack: true,
    djMetadataVersion: 1,
  }));

  const result = await syncLibraryToDb(rows);

  await db.transaction('rw', db.songs, db.metadata, async () => {
    for (const row of rows) {
      const existing = await db.songs.where('songKey').equals(row.songKey).first();
      if (existing) {
        await db.songs.update(existing.id, {
          isTestTrack: true,
          testAudioUrl: row.testAudioUrl,
          bpm: row.bpm,
          musicalKey: row.musicalKey,
          energy: row.energy,
          loudnessLufs: row.loudnessLufs,
          duration: row.duration,
          playCount: row.playCount,
          djMetadataVersion: 1,
        });
      }
    }
    await db.metadata.put({ key: 'testSeedVersion', value: TEST_SEED_VERSION });
  });

  return { seeded: true, totalSongs: result.totalSongs };
}
