import test from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../db.js';
import { createDrivePack, newSongsPack } from './drivePack.js';

test('songs added since show up in every pack, and the whole-library file wins once it has them', () => {
  const covers = createDrivePack({ filename: 'covers.json', stateKey: 'testCovers', part: 'cover' });
  let shown = 0;
  covers.subscribe(() => { shown++; });
  covers.set({ songs: { old: 'a' } });
  newSongsPack.set({ songs: { fresh: { cover: 'b', lyrics: { plain: 'la' } }, wordsOnly: { lyrics: { plain: 'la' } } } });
  assert.deepEqual(covers.get().songs, { old: 'a', fresh: 'b' });
  assert.equal(shown, 2);
  covers.set({ songs: { old: 'a', fresh: 'c' } });
  assert.deepEqual(covers.get().songs, { old: 'a', fresh: 'c' });
  newSongsPack.set({ songs: {} });
  assert.deepEqual(covers.get().songs, { old: 'a', fresh: 'c' });
  assert.equal(createDrivePack({ filename: 'x.json', stateKey: 'x', part: 'cover' }).get(), null);
});

test('only the file itself is kept on the device, not the songs added to it', async t => {
  const kept = new Map();
  t.mock.method(db.metadata, 'get', async key => kept.get(key));
  t.mock.method(db.metadata, 'put', async row => { kept.set(row.key, row); });
  const styles = createDrivePack({ filename: 'styles.json', stateKey: 'testStyles', part: 'style' });
  newSongsPack.set({ songs: { fresh: { style: [['Pop'], [], '', [1, 2, 3]] } } });
  const driveService = { findJsonIndexFile: async () => ({ id: 'f', modifiedTime: 't' }), readJsonFile: async () => ({ songs: { old: [['Rock'], [], '', [0, 0, 0]] } }) };
  assert.equal(await styles.syncFromDrive({ driveService, folderId: 'folder' }), true);
  assert.equal(await styles.syncFromDrive({ driveService, folderId: 'folder' }), false);
  assert.deepEqual(Object.keys(styles.get().songs).sort(), ['fresh', 'old']);
  assert.deepEqual(Object.keys(kept.get('testStyles').value.songs), ['old']);
});
