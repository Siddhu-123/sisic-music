import test from 'node:test';
import assert from 'node:assert/strict';
import { albumFacts, fileFacts, formatBytes, formatDate, formatLength, listeningFacts, mergeKnown, recordingFacts, soundFacts } from './songFacts.js';

test('formats file sizes, lengths and dates', () => {
  assert.equal(formatBytes(0), '');
  assert.equal(formatBytes(2048), '2 KB');
  assert.equal(formatBytes(8.4 * 1024 * 1024), '8.4 MB');
  assert.equal(formatLength(291), '4:51');
  assert.equal(formatLength(3725.4), '1:02:05');
  assert.equal(formatLength(undefined), '');
  assert.equal(formatDate('2021'), '2021');
  assert.match(formatDate('2021-12-06'), /2021/);
  assert.equal(formatDate('soon'), 'soon');
});

test('lists what is known about the file and the sound', () => {
  const song = { mimeType: 'audio/mpeg', size: 8_000_000, sourceDuration: '200', bpm: 119.6, musicalKey: 'G minor', keyConfidence: 0.3, energy: 0.276, loudnessLufs: -9.24, filename: 'a.mp3', sourceSelectionMode: 'ytmusic-songs' };
  assert.deepEqual(fileFacts(song), [['File', 'MP3 · 7.6 MB'], ['Bitrate', 'about 320 kbps'], ['Name in Drive', 'a.mp3'], ['Chosen by', 'Automatic match']]);
  assert.deepEqual(soundFacts(song), [['Tempo', '120 BPM'], ['Key', 'G minor'], ['Key certainty', '30%'], ['Energy', '28 of 100'], ['Loudness', '-9.2 LUFS']]);
});

test('lists what the catalogues know, and leaves out what they do not', () => {
  const rows = Object.fromEntries(albumFacts({ title: 'Atrangi Re', artist: 'A.R. Rahman', artists: ['A.R. Rahman'], type: 'album', released: '2021-12-06', label: 'T-Series', count: 7, seconds: 1721, upc: '890', fans: 0, genres: [] }));
  assert.deepEqual(Object.keys(rows), ['Album artist', 'Type', 'Released', 'Label', 'Tracks', 'Barcode (UPC)']);
  assert.equal(rows.Tracks, '7, 28:41 in all');
  assert.deepEqual(albumFacts(null), []);
  assert.deepEqual(recordingFacts({}, null), []);
  const track = Object.fromEntries(recordingFacts({}, { number: 6, disc: 1, isrc: 'INS182115958', rank: 191934, countries: 214, seconds: 291, explicit: false }));
  assert.deepEqual([track.Length, track['Track number'], track.ISRC, track.Explicit, track['Available in']], ['4:51', '6', 'INS182115958', 'No', '214 countries']);
});

test('an empty value in one copy of a song never hides the real one in another', () => {
  const local = { track: 'Ava Enna', playCount: 1, bpm: null, musicalKey: '', styles: [], loudnessLufs: null };
  const drive = { track: 'Ava Enna (raw)', playCount: 0, bpm: 134.03, musicalKey: 'F major', styles: ['Folk'], loudnessLufs: -6.2 };
  assert.deepEqual(mergeKnown(local, undefined, drive), { track: 'Ava Enna', playCount: 1, bpm: 134.03, musicalKey: 'F major', styles: ['Folk'], loudnessLufs: -6.2 });
});

test('skips what is unknown', () => {
  assert.deepEqual(soundFacts({ bpm: null, loudnessLufs: null }), []);
  assert.deepEqual(fileFacts({ mimeType: 'audio/unknown', size: 0 }), [['Name in Drive', 'Not in Drive yet']]);
  assert.deepEqual(listeningFacts({}), [['Plays', 'Not counted'], ['Last played', 'Not played yet']]);
});
