import test from 'node:test';
import assert from 'node:assert/strict';
import { askAssistant, parseLocally, pickSongs, runAction } from './assistant.js';
import { readReply, readRequest } from '../../functions/api/assistant/_model.js';
import { handleAssistantRequest } from '../../functions/api/assistant/[[path]].js';

const song = (id, track, artist, extra = {}) => ({ songKey: id, driveFileId: `d-${id}`, track, artist, ...extra });
const songs = [
  song('a', 'Naa Ready', 'Anirudh Ravichander'), song('b', 'Hukum', 'Anirudh Ravichander'), song('c', 'Blinding Lights', 'The Weeknd', { playCount: 4 }),
  song('d', 'Kesariya', 'Pritam, Arijit Singh'), { ...song('e', 'Not Here', 'The Weeknd'), driveFileId: null },
];
const b64 = values => btoa(String.fromCharCode(...values.map(value => value & 255)));
const ask = fields => ({ action: 'play', source: 'search', artist: '', title: '', decade: '', sound: '', language: '', count: 0, playlist: '', control: '', reply: '', ...fields });

test('everyday requests are understood without AI', () => {
  const playlists = ['Gym', 'Road Trip'];
  assert.equal(parseLocally('Play some Anirudh').title, 'Anirudh');
  assert.deepEqual((({ action, count, title }) => [action, count, title])(parseLocally('queue 10 Arijit Singh songs')), ['queue', 10, 'Arijit Singh']);
  assert.deepEqual((({ action, source, playlist }) => [action, source, playlist])(parseLocally('add this song to my gym playlist', { playlists })), ['add_to_playlist', 'current', 'Gym']);
  assert.deepEqual((({ action, playlist, mood }) => [action, playlist, mood])(parseLocally('make a playlist for a late night drive')), ['create_playlist', 'Late night drive', 'Late night']);
  assert.equal(parseLocally('next song').control, 'next');
  assert.equal(parseLocally('play something like this').source, 'similar');
  assert.equal(parseLocally('something like this but slower').source, 'similar');
  assert.equal(parseLocally('Loud, fast songs for the gym').mood, 'Energy');
  assert.equal(parseLocally('hello').action, 'none');
});

test('picked songs are always ready songs from the library', () => {
  assert.deepEqual(pickSongs(ask({ artist: 'the weeknd' }), { songs }).map(item => item.songKey), ['c']);
  assert.deepEqual(pickSongs(ask({ title: 'Blinding Lights', artist: 'The Weeknd' }), { songs }).map(item => item.songKey), ['c']);
  assert.equal(pickSongs(ask({ title: 'Anirudh' }), { songs }).length, 2);
  assert.deepEqual(pickSongs(ask({ artist: 'Adele' }), { songs }), []);
});

test('a described sound ranks by the sound pack, and a language only leans the order', () => {
  const sounds = { 'd-a': [b64([0, 127]), 'tamil'], 'd-c': [b64([127, 0]), 'english'], 'd-d': [b64([90, 90]), 'hindi'] };
  assert.deepEqual(pickSongs(ask({ sound: 'x', count: 2 }), { songs, vector: [1, 0], sounds }).map(item => item.songKey), ['c', 'd']);
  assert.equal(pickSongs(ask({ sound: 'x', language: 'Tamil', count: 1 }), { songs, vector: [0.7, 0.71], sounds })[0].songKey, 'd');
});

test('the answer says what happened', async () => {
  const done = [];
  const app = { songs, currentSong: songs[0], play: async list => done.push(['play', list.length]), queue: list => done.push(['queue', list.length]), control: name => done.push([name]), savePlaylist: async (name, list) => ({ name, created: true, added: list.length, undo() {} }) };
  assert.equal((await runAction({ action: ask({ artist: 'Anirudh' }) }, app)).text, 'Playing 2 songs.');
  assert.equal((await runAction({ action: ask({ action: 'create_playlist', artist: 'Anirudh', playlist: 'Ani' }) }, app)).text, 'Made “Ani” with 2 songs.');
  assert.equal((await runAction({ action: ask({ artist: 'Adele' }) }, app)).text, 'No songs by Adele in your library.');
  await runAction({ action: ask({ action: 'control', control: 'next' }) }, app);
  assert.deepEqual(done, [['play', 2], ['next']]);
});

test('the chat falls back to its own reading when the server cannot answer', async () => {
  const body = { messages: [{ role: 'user', content: 'play Hukum' }], playlists: [] };
  const offline = await askAssistant(body, async () => { throw new Error('offline'); });
  assert.equal(offline.local, true);
  assert.equal(offline.action.title, 'Hukum');
  assert.equal((await askAssistant(body, async () => new Response('{}', { status: 503 }))).local, true);
});

test('model output is checked before the app acts on it', () => {
  assert.equal(readReply('```json\n{"action":"play","artist":"Pritam","count":9999}\n```').count, 200);
  assert.equal(readReply('{"action":"delete_everything"}'), null);
  assert.equal(readReply('sorry'), null);
  assert.equal(readRequest({ messages: [{ role: 'system', content: 'x' }] }), null);
});

test('the endpoint needs a session, the same origin and POST', async () => {
  const env = { AI: { run: () => assert.fail('must not reach the model') }, AUTH_DB: { prepare: () => ({ bind: () => ({ first: async () => null }) }) } };
  const call = (init, origin = 'https://x.test') => handleAssistantRequest({ request: new Request('https://x.test/api/assistant', { ...init, headers: { Origin: origin } }), env });
  assert.equal((await call({ method: 'POST', body: '{}' })).status, 401);
  assert.equal((await call({ method: 'GET' })).status, 405);
  assert.equal((await call({ method: 'POST', body: '{}' }, 'https://evil.test')).status, 403);
});
