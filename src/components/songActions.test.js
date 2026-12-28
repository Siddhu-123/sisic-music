import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { allSongActions, songActions, songLinkProps } from './songActions.js';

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

describe('allSongActions', () => {
  const run = () => {};
  const handlers = Object.fromEntries(['onPlay', 'onPlayNext', 'onAddToQueue', 'onAddToPlaylist', 'onToggleLike', 'onMoreLikeThis', 'onInfo', 'onGoToArtist', 'onGoToAlbum', 'onPrepare', 'onToggleOffline', 'onReview', 'onDelete', 'onMarkDuplicate'].map(key => [key, run]));
  const slots = (song, more) => allSongActions(song, { ...handlers, ...more }).filter(item => !item.disabled).map(item => item.slot);
  const song = { track: 'One', artist: 'A', album: 'B' };

  it('offers review, duplicate and delete for a song in Drive', () => {
    assert.deepEqual(slots({ ...song, driveFileId: 'f' }), ['play', 'next', 'queue', 'playlist', 'like', 'similar', 'info', 'artist', 'album', 'offline', 'duplicate', 'review', 'delete']);
  });
  it('offers to restore a duplicate instead of marking it', () => {
    const found = slots({ ...song, driveFileId: 'f' }, { onRestoreDuplicate: run });
    assert.ok(found.includes('restore') && !found.includes('duplicate'));
  });
  it('offers a deleted song to be got again, not played, kept offline or deleted', () => {
    const found = slots({ ...song, driveFileId: 'old', isDeleted: true });
    assert.ok(found.includes('download'));
    for (const slot of ['play', 'next', 'queue', 'offline', 'duplicate', 'delete']) assert.ok(!found.includes(slot), slot);
  });
});

it('the tile menu has a style for every phase it passes through', () => {
  const css = readFileSync(new URL('../song-tiles.css', import.meta.url), 'utf8');
  for (const phase of ['open', 'settled', 'closing']) assert.ok(css.includes(`.is-${phase}`), phase); // the class is built from the phase, so a search for it finds nothing
});
