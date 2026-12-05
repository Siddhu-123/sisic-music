import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { songActions, songLinkProps } from './songActions.js';

describe('songActions', () => {
  it('disables artist and album actions when metadata is missing and handles null song', () => {
    const handlers = {
      onPlay: () => {},
      onGoToArtist: () => {},
      onGoToAlbum: () => {},
    };
    const withoutAlbum = songActions({ artist: 'Artist', album: '' }, handlers, false);
    const artistAction = withoutAlbum.find(item => item.slot === 'artist');
    const albumAction = withoutAlbum.find(item => item.slot === 'album');
    assert.equal(artistAction.disabled, false);
    assert.equal(albumAction.disabled, true);

    const nullSongActions = songActions(null, handlers, false);
    assert.equal(nullSongActions.find(item => item.slot === 'artist').disabled, true);
    assert.equal(nullSongActions.find(item => item.slot === 'album').disabled, true);
  });

  it('builds clean hash hrefs in songLinkProps', () => {
    const song = { artist: 'Daft Punk', album: 'Discovery', genre: 'Electronic' };
    assert.equal(songLinkProps('artist', song).href, '#/artist/Daft%20Punk');
    assert.equal(songLinkProps('album', song).href, '#/album/Daft%20Punk/Discovery');
    assert.equal(songLinkProps('genre', song).href, '#/genre/Electronic');
  });
});
