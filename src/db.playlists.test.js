import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

// Node has no IndexedDB. This keeps tables in memory, undoes a transaction that fails, and refuses, as IndexedDB does,
// a table that the transaction did not name.
const fakeDexie = `data:text/javascript,${encodeURIComponent(`
  const KEYS = { songs: 'id', playlists: 'playlistKey', playlistSongs: 'playlistKey+songKey', syncOutbox: 'opId', metadata: 'key', playbackEvents: 'eventId' };
  export default class Dexie {
    constructor() { this.rows = {}; this.scope = null; this.fail = null; this.next = 1; for (const name of Object.keys(KEYS)) this[name] = this.table(name); }
    version() { return { stores: () => ({ upgrade() {} }) }; }
    on() {}
    table(name) {
      const db = this, rows = () => {
        if (db.scope && !db.scope.includes(name)) throw new Error(name + ' is not part of this transaction');
        return (db.rows[name] ||= new Map());
      };
      const keyOf = row => String(KEYS[name].split('+').map(field => row[field]));
      const found = test => ({
        filter: more => found(row => test(row) && more(row)),
        toArray: async () => [...rows().values()].filter(test), first: async () => [...rows().values()].find(test),
        delete: async () => { for (const [key, row] of rows()) if (test(row)) rows().delete(key); },
      });
      const put = async row => { if (db.fail === name) throw new Error('the disk is full'); rows().set(keyOf(row), row); };
      return {
        name, put, get: async key => rows().get(String(key)), add: async row => put({ id: db.next++, ...row }),
        update: async (key, patch) => put({ ...rows().get(String(key)), ...patch }),
        delete: async key => { rows().delete(String(key)); }, bulkDelete: async keys => { keys.forEach(key => rows().delete(String(key))); },
        toArray: async () => [...rows().values()], count: async () => rows().size,
        where: field => ({ equals: value => found(row => row[field] === value) }),
      };
    }
    async transaction(mode, ...args) {
      const run = args.pop(), names = args.map(table => table.name), outer = this.scope;
      if (outer && names.some(name => !outer.includes(name))) throw new Error('the outer transaction does not cover ' + names);
      const before = Object.fromEntries(Object.entries(this.rows).map(([name, rows]) => [name, new Map(rows)]));
      this.scope = names;
      try { return await run(); } catch (error) { if (!outer) this.rows = before; throw error; } finally { this.scope = outer; }
    }
  }
`)}`;
registerHooks({ resolve: (specifier, context, next) => (specifier === 'dexie' && context.parentURL?.endsWith('/src/db.js') ? { url: fakeDexie, shortCircuit: true } : next(specifier, context)) });
const { addSongToPlaylist, addSongsToPlaylist, applyPlaylistChanges, claimSyncOutbox, createPlaylist, db, deletePlaylist, forgetSentOutbox, getPlaylistSnapshotForDrive, knowsImportedLinks, playbackEventsSent, recordPlaybackEvent, removeSongFromPlaylist, removeSongsFromPlaylist, restorePlaylist, syncLibraryToDb, updateSyncOutbox, upsertSongToDb } = await import('./db.js');

const song = name => ({ artist: 'Artist', track: name, songKey: `artist::${name}` });
const now = async () => ({ playlists: await db.playlists.toArray(), songs: (await db.playlistSongs.toArray()).map(link => link.songKey) });
const noted = async () => (await db.syncOutbox.toArray()).map(row => [row.entityType, row.entityKey]);
const changes = {
  'make one': () => createPlaylist('Other'),
  'add a song': () => addSongToPlaylist(song('new'), 'Trip'),
  'add songs': () => addSongsToPlaylist([song('new'), song('newer')], 'Trip'),
  'add while saving a song': () => upsertSongToDb(song('new'), 'Trip'),
  'take a song out': () => removeSongFromPlaylist('artist::one', 'trip'),
  'take songs out': () => removeSongsFromPlaylist(['artist::one', 'artist::two'], 'trip'),
  delete: () => deletePlaylist('trip'),
  'bring back': () => restorePlaylist({ playlistKey: 'back', name: 'Back' }, ['artist::one']),
};
const start = async () => { db.rows = {}; await addSongsToPlaylist([song('one'), song('two')], 'Trip'); db.rows.syncOutbox.clear(); };

test('every change of a playlist is noted for the account in the same step, or does not happen', async () => {
  for (const [name, change] of Object.entries(changes)) {
    await start();
    const before = await now();
    db.fail = 'syncOutbox';
    await assert.rejects(change(), /disk is full/, name);
    assert.deepEqual(await now(), before, `${name}: nothing changed`);
    db.fail = null;
    await change();
    assert.notDeepEqual(await now(), before, name);
    assert.deepEqual(await noted(), [name === 'delete' ? ['playlist-delete', 'trip'] : ['playlist-index', 'playlists']], name);
  }
});

test('bringing a deleted playlist back takes the noted deletion away', async () => {
  await start();
  const { playlist, songKeys } = await deletePlaylist('trip');
  await restorePlaylist(playlist, songKeys);
  assert.deepEqual(await noted(), [['playlist-index', 'playlists']]);
  assert.deepEqual((await now()).songs, ['artist::one', 'artist::two']);
});

test('what comes from the account is not sent back to it', async () => {
  await start();
  await applyPlaylistChanges(
    [{ playlistKey: 'trip', name: 'Trip', songKeys: ['artist::one', 'artist::two'] }, { playlistKey: 'gone', name: 'Gone', songKeys: [] }],
    [{ playlistKey: 'trip', name: 'Trip', songKeys: ['artist::two', 'artist::three'] }],
  );
  assert.deepEqual([(await now()).songs, await noted()], [['artist::two', 'artist::three'], []]);
});

test('what is changed here while the playlists are being brought in stays, and is still to be sent', async () => {
  const trip = (...names) => ({ playlistKey: 'trip', name: 'Trip', songKeys: names.map(name => `artist::${name}`) });
  const songs = async () => (await getPlaylistSnapshotForDrive()).map(item => [item.playlistKey, item.songKeys.map(key => key.split('::')[1]).sort().join(' ')]);
  for (const [what, change, after, expected, waiting] of [
    ['added to a playlist deleted elsewhere', changes['add a song'], [], [['trip', 'new one two']], ['playlist-index']],
    ['added to one changed elsewhere', changes['add a song'], [trip('two', 'three')], [['trip', 'new three two']], ['playlist-index']],
    ['taken out', changes['take a song out'], [trip('one', 'two', 'three')], [['trip', 'three two']], ['playlist-index']],
    ['a new one made', changes['make one'], [], [['other', '']], ['playlist-index']],
    ['deleted here', changes.delete, [trip('one', 'two')], [], ['playlist-delete']],
    ['nothing', async () => {}, [trip('two', 'three')], [['trip', 'three two']], []],
  ]) {
    await start();
    const before = await getPlaylistSnapshotForDrive();
    await change();
    await applyPlaylistChanges(before, after);
    assert.deepEqual([await songs(), (await noted()).map(([type]) => type)], [expected, waiting], what);
  }
});

test('a deletion that another device overruled is not sent later, while it is being sent either', async () => {
  for (const state of ['queued', 'processing']) {
    await start();
    await deletePlaylist('trip');
    const [deletion] = await db.syncOutbox.toArray();
    if (state === 'processing') await claimSyncOutbox(deletion.opId);
    const before = await getPlaylistSnapshotForDrive();
    assert.deepEqual(before, []);
    await applyPlaylistChanges(before, [{ playlistKey: 'trip', name: 'Trip', songKeys: ['artist::one', 'artist::two', 'artist::three'] }]);
    assert.deepEqual([(await now()).songs, await noted()], [['artist::one', 'artist::two', 'artist::three'], []], state);
    assert.deepEqual((await getPlaylistSnapshotForDrive()).map(item => item.songKeys.length), [3]);
  }
});

const exported = (...names) => names.map(name => ({ ...song(name), playlistName: 'Liked Songs', source: 'spotify' }));
const liked = async () => (await db.playlistSongs.toArray()).filter(link => link.playlistName === 'Liked Songs').map(link => link.songKey.split('::')[1]);

test('a song of the Spotify export goes into its playlist once: taken out, it stays out, and new ones still come', async () => {
  db.rows = {};
  await syncLibraryToDb(exported('one', 'two'));
  assert.deepEqual([await liked(), await noted()], [['one', 'two'], [['playlist-index', 'playlists']]], 'and the account hears of it');
  const [{ playlistKey }] = await db.playlists.toArray();
  await removeSongFromPlaylist('artist::one', playlistKey);
  db.rows.syncOutbox.clear();
  await syncLibraryToDb(exported('one', 'two'));
  assert.deepEqual([await liked(), await noted()], [['two'], []], 'nothing new, nothing sent');
  await syncLibraryToDb(exported('one', 'two', 'three'));
  assert.deepEqual(await liked(), ['two', 'three']);
  await deletePlaylist(playlistKey);
  await syncLibraryToDb(exported('one', 'two', 'three', 'four'));
  assert.deepEqual([await liked(), (await db.playlists.toArray()).length], [[], 0], 'a deleted playlist does not come back');
});

test('a library that was synced before this was remembered, and a second device, get nothing back', async () => {
  for (const [name, before, options] of [['synced before', { key: 'lastSync', value: 'then' }, {}], ['second device', null, { alreadyLinked: true }]]) {
    db.rows = {};
    if (before) await db.metadata.put(before);
    assert.equal(await knowsImportedLinks(), Boolean(before));
    await syncLibraryToDb(exported('taken out'), options);
    assert.deepEqual(await liked(), [], name);
    // While the playlist itself is not here yet, a new song waits; it is not forgotten.
    await syncLibraryToDb(exported('taken out', 'new'), options);
    assert.deepEqual(await liked(), [], name);
    await db.playlists.put({ playlistKey: 'liked songs', name: 'Liked Songs' });
    await syncLibraryToDb(exported('taken out', 'new'), options);
    assert.deepEqual(await liked(), ['new'], name);
    assert.equal((await db.songs.toArray()).length, 2, 'the songs themselves are all there');
  }
});

test('when it was not known whose export it is, its playlists come with a later sync', async () => {
  db.rows = {};
  await syncLibraryToDb(exported('one').map(({ playlistName: _, ...rest }) => rest));
  assert.deepEqual([await liked(), await knowsImportedLinks()], [[], false]);
  await syncLibraryToDb(exported('one'));
  assert.deepEqual([await liked(), await knowsImportedLinks()], [['one'], true]);
});

test('a play and the note to send it are saved together or not at all, and the note goes once it is sent', async () => {
  db.rows = {};
  const event = { id: 'play', eventType: 'playback-start', songKey: 'artist::one', createdAt: '2026-12-29T00:00:00Z' };
  for (const table of ['syncOutbox', 'playbackEvents']) {
    db.fail = table;
    await assert.rejects(recordPlaybackEvent(event), /disk is full/);
    db.fail = null;
    assert.deepEqual([await db.playbackEvents.count(), await db.syncOutbox.count()], [0, 0], table);
  }
  await recordPlaybackEvent(event, { sendAfter: '2026-12-29T00:01:00.000Z' });
  await recordPlaybackEvent({ ...event, id: 'other' });
  const rows = await db.syncOutbox.toArray();
  assert.deepEqual(rows.map(row => [row.entityKey, row.status, row.nextAttemptAt, row.payload.id]), [['play', 'queued', '2026-12-29T00:01:00.000Z', 'play'], ['other', 'queued', '', 'other']]);
  await playbackEventsSent([event]);
  assert.deepEqual((await db.syncOutbox.toArray()).map(row => row.entityKey), ['other']);
  assert.equal(await db.playbackEvents.count(), 2);

  // What the outbox sent itself goes as well, and so do rows that earlier versions kept.
  const claimed = await claimSyncOutbox(rows[1].opId);
  assert.equal(await updateSyncOutbox(claimed.opId, { status: 'done' }, 'someone else'), null);
  assert.equal(await db.syncOutbox.count(), 1);
  await updateSyncOutbox(claimed.opId, { status: 'done' }, claimed.claimId);
  assert.equal(await db.syncOutbox.count(), 0);
  await db.syncOutbox.put({ opId: 'old', status: 'done', entityType: 'playback-event' });
  await db.syncOutbox.put({ opId: 'waiting', status: 'queued', entityType: 'playlist-index' });
  await forgetSentOutbox();
  assert.deepEqual((await db.syncOutbox.toArray()).map(row => row.opId), ['waiting']);
});

test('the browser store writes down whose it is, for the tabs that ask later', async () => {
  const { enterAccount } = await import('./services/accountStore.js');
  await start();
  await enterAccount('a', { reload() {} });
  assert.equal((await db.metadata.get('owner')).value, '?', 'nobody can say whose the songs from before are');
  db.rows = {};
  await enterAccount('b', { reload() {} });
  assert.equal((await db.metadata.get('owner')).value, 'b', 'an empty one goes to who comes first');
});

test('an imported playlist stays an imported one when a song is added here, and one made here becomes one by the import', async () => {
  db.rows = {};
  await syncLibraryToDb(exported('one'));
  await addSongToPlaylist(song('two'), 'Liked Songs');
  await addSongsToPlaylist([song('three')], 'Liked Songs');
  await addSongToPlaylist(song('one'), 'Mine');
  assert.deepEqual((await getPlaylistSnapshotForDrive()).map(item => [item.name, item.source, item.songKeys.length]), [['Liked Songs', 'spotify', 3], ['Mine', 'sisic', 1]]);
  db.rows = {};
  await addSongToPlaylist(song('two'), 'Liked Songs');
  await syncLibraryToDb(exported('one'));
  assert.deepEqual((await getPlaylistSnapshotForDrive()).map(item => item.source), ['spotify']);
});

test('the account\'s playlists and what was agreed on are written in one step, or not at all', async () => {
  const { bringInMyPlaylists } = await import('./services/playlistStore.js');
  const before = globalThis.fetch;
  try {
    db.rows = {};
    const gym = songKeys => ({ playlistKey: 'gym', name: 'gym', source: 'sisic', songKeys });
    globalThis.fetch = async () => Response.json({ playlists: [gym(['a', 'b'])], updatedAt: 5 });
    db.fail = 'metadata';
    await assert.rejects(bringInMyPlaylists(), /disk is full/);
    db.fail = null;
    assert.deepEqual(await getPlaylistSnapshotForDrive(), []);
    await bringInMyPlaylists();
    globalThis.fetch = async () => Response.json({ playlists: [gym(['a'])], updatedAt: 4 }); // asked for before, answered after
    await bringInMyPlaylists();
    assert.deepEqual([(await getPlaylistSnapshotForDrive())[0].songKeys, (await db.metadata.get('playlistBase')).value.updatedAt], [['a', 'b'], 5]);
  } finally { db.fail = null; globalThis.fetch = before; }
});
