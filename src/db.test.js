import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildLibraryRows, updateLibraryPlaylistMembership } from './db.js';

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

describe('db updateLibraryPlaylistMembership', () => {
  it('matches buildLibraryRows output and preserves object identity for unchanged songs across like/unlike/rename', () => {
    const total = 4100;
    const songsRaw = Array.from({ length: total }, (_, i) => ({
      songKey: `artist-${i}::track-${String(i).padStart(4, '0')}`,
      track: `Track ${String(i).padStart(4, '0')}`,
      artist: `Artist ${i}`,
      driveFileId: i < 3800 ? `drive-${i}` : null,
      isDeleted: i === 2,
      isDuplicate: i === 3,
    }));
    const playlistsRaw = [
      { playlistKey: 'liked songs', name: 'Liked Songs', updatedAt: '2026-01-01T00:00:00.000Z' },
      { playlistKey: 'chill', name: 'Chill', updatedAt: '2026-01-01T00:00:00.000Z' },
    ];
    const initialLinks = [
      { playlistKey: 'chill', songKey: songsRaw[0].songKey },
      { playlistKey: 'chill', songKey: songsRaw[2].songKey },
      { playlistKey: 'chill', songKey: songsRaw[3].songKey },
      { playlistKey: 'chill', songKey: 'missing::9999' },
    ];
    const metadataSongs = buildLibraryRows(songsRaw, [], [], [], [], { alreadySorted: true }).songs;

    // 1. Initial build matches buildLibraryRows
    const state1 = updateLibraryPlaylistMembership(null, {
      metadataSongs,
      playlistsRaw,
      links: initialLinks,
    });
    const baseline1 = buildLibraryRows(songsRaw, playlistsRaw, initialLinks, [], [], { alreadySorted: true });
    assert.deepEqual(state1.songs, baseline1.songs);
    assert.deepEqual(state1.playlists, baseline1.playlists);

    // 2. Like song[10] + update playlist updatedAt (simulating putPlaylistMembership)
    const playlistsAfterLike = [
      { ...playlistsRaw[0], updatedAt: '2026-01-02T00:00:00.000Z' },
      playlistsRaw[1],
    ];
    const linksAfterLike = [
      ...initialLinks,
      { playlistKey: 'liked songs', songKey: songsRaw[10].songKey },
    ];
    const state2 = updateLibraryPlaylistMembership(state1, {
      metadataSongs,
      playlistsRaw: playlistsAfterLike,
      links: linksAfterLike,
    });
    const baseline2 = buildLibraryRows(songsRaw, playlistsAfterLike, linksAfterLike, [], [], { alreadySorted: true });
    assert.deepEqual(state2.songs, baseline2.songs);
    assert.deepEqual(state2.playlists, baseline2.playlists);
    assert.notEqual(state2.songs[10], state1.songs[10]);
    for (let i = 0; i < total; i += 1) {
      if (i !== 10) {
        assert.equal(state2.songs[i], state1.songs[i], `unchanged song[${i}] should keep object identity`);
      }
    }

    // 3. Unlike song[10] restores metadataSongs[10] identity and keeps all other songs identical
    const state3 = updateLibraryPlaylistMembership(state2, {
      metadataSongs,
      playlistsRaw: playlistsAfterLike,
      links: initialLinks,
    });
    assert.deepEqual(state3.songs, baseline1.songs);
    assert.equal(state3.songs[10], metadataSongs[10]);
    for (let i = 0; i < total; i += 1) {
      if (i !== 10) {
        assert.equal(state3.songs[i], state2.songs[i], `unchanged song[${i}] should keep object identity on unlike`);
      }
    }

    // 4. Rename playlist 'Chill' -> 'Late Night' updates only songs in that playlist
    const renamedPlaylists = [
      playlistsAfterLike[0],
      { ...playlistsAfterLike[1], name: 'Late Night' },
    ];
    const state4 = updateLibraryPlaylistMembership(state3, {
      metadataSongs,
      playlistsRaw: renamedPlaylists,
      links: initialLinks,
    });
    const baseline4 = buildLibraryRows(songsRaw, renamedPlaylists, initialLinks, [], [], { alreadySorted: true });
    assert.deepEqual(state4.songs, baseline4.songs);
    assert.deepEqual(state4.playlists, baseline4.playlists);
    assert.notEqual(state4.songs[0], state3.songs[0]);
    assert.equal(state4.songs[1], state3.songs[1]);
    assert.equal(state4.songs[10], state3.songs[10]);
  });
});
