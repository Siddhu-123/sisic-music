import test from 'node:test';
import assert from 'node:assert/strict';
import { albumGroupKey, albumFilterLabel, groupAlbums, groupArtists, songMatchesFilter, splitArtists } from './libraryGroups.js';

const song = (track, artist, album) => ({ songKey: `${artist}-${track}`, track, artist, album });
const songs = [
  song('Tum Hi Ho', 'Arijit Singh', 'Aashiqui 2'),
  song('Sunn Raha Hai', 'Ankit Tiwari', 'Aashiqui 2 (Original Motion Picture Soundtrack)'),
  song('Hukum', 'Anirudh Ravichander', 'Jailer'),
  song('Chaleya', 'Anirudh Ravichander, Arijit Singh, Shilpa Rao', 'Jawan'),
  song('One', 'Artist A', 'Singles'),
  song('Two', 'Artist B', 'Singles'),
  song('Three', 'Artist B', 'Three - Single'),
];

test('splits credited artists', () => {
    assert.deepEqual(splitArtists('Anirudh Ravichander, Arijit Singh feat. X'), ['Anirudh Ravichander', 'Arijit Singh', 'X']);
    assert.deepEqual(splitArtists('Kyle Dixon & Michael Stein'), ['Kyle Dixon & Michael Stein']);
  });

test('groups a soundtrack across singers but keeps generic albums per artist', () => {
    const albums = groupAlbums(songs);
    const aashiqui = albums.find(group => group.key === 'aashiqui 2');
    assert.equal(aashiqui.songs.length, 2);
    assert.equal(aashiqui.artist, 'Various artists');
    assert.notEqual(albumGroupKey(songs[4]), albumGroupKey(songs[5]));
    assert.equal(albumGroupKey(songs[6]), 'three::artist b');
  });

test('puts a song on every credited artist', () => {
    const anirudh = groupArtists(songs).find(group => group.key === 'anirudh ravichander');
    assert.deepEqual(anirudh.songs.map(s => s.track), ['Hukum', 'Chaleya']);
    assert.deepEqual(songs.filter(s => songMatchesFilter(s, { type: 'artist', name: 'Arijit Singh' })).map(s => s.track), ['Tum Hi Ho', 'Chaleya']);
  });

test('album pages match the whole album and label generic ones with the artist', () => {
    assert.equal(songs.filter(s => songMatchesFilter(s, { type: 'album', artist: 'Arijit Singh', name: 'Aashiqui 2' })).length, 2);
    assert.deepEqual(songs.filter(s => songMatchesFilter(s, { type: 'album', artist: 'Artist B', name: 'Singles' })).map(s => s.track), ['Two']);
    assert.equal(albumFilterLabel({ type: 'album', artist: 'Arijit Singh', name: 'Aashiqui 2' }), 'Aashiqui 2');
    assert.equal(albumFilterLabel({ type: 'album', artist: 'Artist B', name: 'Singles' }), 'Artist B · Singles');
  });
