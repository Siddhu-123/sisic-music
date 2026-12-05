import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildLibraryRows } from './db.js';

describe('db buildLibraryRows', () => {
  it('excludes missing, deleted, duplicate, and repeated link rows from playlist.count', () => {
    const songsRaw = [
      { songKey: 'a::1', track: 'Keep', artist: 'Artist A' },
      { songKey: 'b::2', track: 'Deleted Flag', artist: 'Artist B', isDeleted: true },
      { songKey: 'c::3', track: 'Duplicate Flag', artist: 'Artist C', isDuplicate: true },
    ];
    const playlistsRaw = [
      { playlistKey: 'favs', name: 'Favs' },
    ];
    const links = [
      { playlistKey: 'favs', songKey: 'a::1' },
      { playlistKey: 'favs', songKey: 'a::1' },
      { playlistKey: 'favs', songKey: 'b::2' },
      { playlistKey: 'favs', songKey: 'c::3' },
      { playlistKey: 'favs', songKey: 'missing::4' },
    ];

    const { playlists } = buildLibraryRows(songsRaw, playlistsRaw, links, [], []);
    assert.equal(playlists.length, 1);
    assert.equal(playlists[0].count, 1);
  });
});
