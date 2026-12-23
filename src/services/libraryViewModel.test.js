import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildPlaylistVisibleSongs,
  computePlaylistMembershipDiff,
  getPlaylistPickerState,
  mergeExternalAndNativeEvents,
  mergeLikedSongKeys,
  resolveEffectiveLibrarySongs,
  resolveLibrarySearchSongs,
  resolveSongPlaylistKeys,
  selectCanonicalDriveSongs,
  selectUpcomingQueueItems,
  substringMatchSongs,
} from './libraryViewModel.js';

describe('libraryViewModel', () => {
  it('preserves fuller dev cache songs when partial Drive scan arrives in dev', () => {
    const devCache = [{ songKey: 'a::1' }, { songKey: 'b::2' }, { songKey: 'c::3' }];
    const partialDrive = [{ songKey: 'a::1' }];
    assert.equal(selectCanonicalDriveSongs(devCache, partialDrive, { isDev: true }).length, 3);
    assert.equal(selectCanonicalDriveSongs(devCache, partialDrive, { isDev: false }).length, 1);
  });

  it('resolves fuller driveIndexSongs in dev when dbSongs lags behind', () => {
    const dbSongs = [{ songKey: 'a::1' }];
    const driveIndexSongs = [{ songKey: 'a::1' }, { songKey: 'b::2' }];
    assert.equal(resolveEffectiveLibrarySongs({ dbSongs, driveIndexSongs, isDev: true }).length, 2);
    assert.equal(resolveEffectiveLibrarySongs({ dbSongs, driveIndexSongs, isDev: false }).length, 1);
  });

  it('merges native and external liked keys without duplicates', () => {
    assert.deepEqual(
      mergeLikedSongKeys(['a::1', 'b::2'], ['b::2', 'c::3', '']),
      ['a::1', 'b::2', 'c::3'],
    );
  });

  it('merges external and native playback events in chronological order', () => {
    const merged = mergeExternalAndNativeEvents(
      [{ songKey: 's1', createdAt: '2026-10-01T10:00:00Z' }],
      [{ songKey: 's2', createdAt: '2026-09-01T10:00:00Z' }],
    );
    assert.deepEqual(merged.map(e => e.songKey), ['s2', 's1']);
  });

  it('includes catalogue matches when universal search runs outside a playlist', () => {
    const ready = [{ songKey: 'r1', track: 'Ready Song', artist: 'Other', driveFileId: 'drv-1' }];
    const browse = [
      ...ready,
      { songKey: 'c1', track: 'Toxic', artist: 'Britney Spears', isCatalogueOnly: true },
      { songKey: 'c2', track: '...Baby One More Time', artist: 'Britney Spears', isCatalogueOnly: true },
    ];
    const results = resolveLibrarySearchSongs({
      searchQuery: 'Britney Spears',
      selectedPlaylistKey: null,
      driveReadySongs: ready,
      browseSongs: browse,
    });
    assert.deepEqual(results.map(s => s.songKey), ['c1', 'c2']);
    assert.deepEqual(
      resolveLibrarySearchSongs({ searchQuery: '', selectedPlaylistKey: null, driveReadySongs: ready, browseSongs: browse }).map(s => s.songKey),
      ['r1'],
    );
  });

  it('finds nothing for nonsense, and puts a full match to request above a partial match that is ready', () => {
    const songs = [
      { songKey: 'r1', track: 'Ready Song', artist: 'Other', driveFileId: 'drv-1' },
      { songKey: 'r2', track: 'Kesariya Remix', artist: 'Someone', driveFileId: 'drv-2' },
      { songKey: 'c1', track: 'Kesariya', artist: 'Arijit Singh', isCatalogueOnly: true },
    ];
    const search = searchQuery => resolveLibrarySearchSongs({ searchQuery, driveReadySongs: songs, browseSongs: songs }).map(s => s.songKey);
    assert.deepEqual(search('zxqvbl song 9999'), []);
    assert.deepEqual(search('kesariya arijit'), ['c1', 'r2']);
    assert.deepEqual(search('kesariya'), ['r2', 'c1']);
    assert.deepEqual(search('song'), ['r1']);
  });

  it('scopes search to the selected playlist when inside a playlist view', () => {
    const playlist = [{ songKey: 'p1', track: 'Theme Song', artist: 'Composer' }];
    const browse = [...playlist, { songKey: 'c1', track: 'Toxic', artist: 'Britney Spears', isCatalogueOnly: true }];
    assert.equal(
      resolveLibrarySearchSongs({ searchQuery: 'Britney', selectedPlaylistKey: 'pl-1', playlistSongs: playlist, browseSongs: browse }).length,
      0,
    );
  });

  it('keeps queueIndex track in upcoming items when no currentSong is selected, and excludes it when playing', () => {
    const queue = [{ songKey: 'sky' }, { songKey: 'timeless' }, { songKey: 'blinding' }];
    assert.deepEqual(
      selectUpcomingQueueItems({ queue, queueIndex: 0, currentSong: null }).map(entry => [entry.song.songKey, entry.position]),
      [['sky', 0], ['timeless', 1], ['blinding', 2]],
    );
    assert.deepEqual(
      selectUpcomingQueueItems({ queue, queueIndex: 0, currentSong: queue[0] }).map(entry => [entry.song.songKey, entry.position]),
      [['timeless', 1], ['blinding', 2]],
    );
  });

  it('resolves existing visible playlist membership and computes add/remove diffs', () => {
    const visiblePlaylists = [{ playlistKey: 'bass' }, { playlistKey: 'chill' }];
    const song = { songKey: 'dzyz::chaos', playlistKeys: ['bass', 'listening history', 'bass'] };
    assert.deepEqual(resolveSongPlaylistKeys(song, visiblePlaylists), ['bass']);

    assert.deepEqual(
      computePlaylistMembershipDiff({ initialKeys: ['bass'], selectedKeys: ['chill'] }),
      { toAddKeys: ['chill'], toRemoveKeys: ['bass'] },
    );
    assert.deepEqual(
      computePlaylistMembershipDiff({ initialKeys: ['bass'], selectedKeys: [] }),
      { toAddKeys: [], toRemoveKeys: ['bass'] },
    );
  });

  it('disables playlist picker save and returns validation hints when no actionable change exists', () => {
    const emptySongState = getPlaylistPickerState({ hasSong: true, initialKeys: [], selectedKeys: [], newPlaylistName: '   ' });
    assert.equal(emptySongState.canSave, false);
    assert.match(emptySongState.hint, /select at least one playlist/i);

    const existingUnchanged = getPlaylistPickerState({ hasSong: true, initialKeys: ['bass'], selectedKeys: ['bass'], newPlaylistName: '' });
    assert.equal(existingUnchanged.canSave, false);
    assert.match(existingUnchanged.hint, /uncheck an existing one/i);

    const existingRemoval = getPlaylistPickerState({ hasSong: true, initialKeys: ['bass'], selectedKeys: [], newPlaylistName: '' });
    assert.equal(existingRemoval.canSave, true);
    assert.deepEqual(existingRemoval.toRemoveKeys, ['bass']);

    const newPlaylistOnly = getPlaylistPickerState({ hasSong: false, newPlaylistName: '' });
    assert.equal(newPlaylistOnly.canSave, false);
    assert.match(newPlaylistOnly.hint, /enter a playlist name/i);

    const validCreate = getPlaylistPickerState({ hasSong: false, newPlaylistName: 'Late Night' });
    assert.equal(validCreate.canSave, true);

    const conflictingCreate = getPlaylistPickerState({
      hasSong: false,
      newPlaylistName: '  late   night ',
      existingPlaylists: [{ playlistKey: 'late night', name: 'Late Night' }],
    });
    assert.equal(conflictingCreate.canSave, false);
    assert.match(conflictingCreate.hint, /already exists/i);

    const conflictingManage = getPlaylistPickerState({
      hasSong: true,
      initialKeys: [],
      selectedKeys: ['chill'],
      newPlaylistName: 'Chill',
      existingPlaylists: [{ playlistKey: 'chill', name: 'Chill' }],
    });
    assert.equal(conflictingManage.canSave, false);
    assert.match(conflictingManage.hint, /already exists/i);
  });

  it('buildPlaylistVisibleSongs excludes deleted, duplicate, and missing songs and dedupes per playlist', () => {
    const songsByKey = new Map([
      ['a::z', { songKey: 'a::z', track: 'Zebra', artist: 'A', playlistKeys: ['mix', 'mix'] }],
      ['a::a', { songKey: 'a::a', track: 'Alpha', artist: 'A', playlistKeys: ['mix'] }],
      ['del::1', { songKey: 'del::1', track: 'Deleted', artist: 'D', playlistKeys: ['mix'] }],
      ['dup::1', { songKey: 'dup::1', track: 'Duplicate', artist: 'D', playlistKeys: ['mix'] }],
      ['flag::1', { songKey: 'flag::1', track: 'Flagged', artist: 'F', isDeleted: true, playlistKeys: ['mix'] }],
    ]);
    const playlists = [{ playlistKey: 'mix', name: 'Mix' }, { playlistKey: 'empty', name: 'Empty' }];

    const visible = buildPlaylistVisibleSongs({
      songsByKey,
      playlists,
      deletedSongKeys: new Set(['del::1']),
      duplicateSongKeys: new Set(['dup::1']),
    });

    assert.deepEqual(visible.get('mix').map(s => s.songKey), ['a::a', 'a::z']);
    assert.deepEqual(visible.get('empty'), []);
  });

  it('substringMatchSongs trims queries and matches track, artist, and album', () => {
    const songs = [
      { songKey: '1', track: 'Intro', artist: 'Artist', album: 'Midnight Deluxe' },
      { songKey: '2', track: 'Other', artist: 'Someone', album: 'Daylight' },
    ];
    assert.deepEqual(substringMatchSongs('  midnight  ', songs).map(s => s.songKey), ['1']);
  });
});
