import assert from 'node:assert/strict';
import test from 'node:test';
import { deflateRawSync } from 'node:zlib';
import { db } from '../db.js';
import { PLACES } from '../vinyl/disc.js';
import { driveService } from './GoogleDriveService.js';
import { findPicture, fitsSong, forgetGroovePicture, readGroovePicture, shortCode, unpackPicture } from './groovePictures.js';

test('a picture is found by its Drive id behind the list', () => {
  const ids = ['first', 'second', 'third'], lengths = [100, 7, 2000];
  const list = new Uint8Array(18), view = new DataView(list.buffer);
  ids.forEach((id, i) => { view.setUint32(i * 6, shortCode(id), true); view.setUint16((i * 6) + 4, lengths[i], true); });
  assert.equal(shortCode('a'), 0xe40c292c); // FNV-1a, as in build_groove_pack.py
  assert.deepEqual(findPicture(list, 'first'), { from: 26, to: 126 });
  assert.deepEqual(findPicture(list, 'third'), { from: 133, to: 2133 });
  assert.equal(findPicture(list, 'none'), null);
});

test('two places are kept in one byte, the earlier one low', async () => {
  assert.deepEqual([...await unpackPicture(deflateRawSync(new Uint8Array([0x21, 0xf3])))], [1, 2, 3, 15]);
});

/** A file like the one on Drive: { bytes, list }. */
function grooveFile(pictures) {
  const packed = Object.entries(pictures).map(([id, places]) => [id, deflateRawSync(new Uint8Array(places))]);
  const list = new Uint8Array(packed.length * 6), view = new DataView(list.buffer);
  packed.forEach(([id, bytes], i) => { view.setUint32(i * 6, shortCode(id), true); view.setUint16((i * 6) + 4, bytes.length, true); });
  const head = new Uint8Array(8);
  new DataView(head.buffer).setUint32(0, 0x53475231);
  new DataView(head.buffer).setUint32(4, packed.length, true);
  return { list, bytes: new Uint8Array([...head, ...list, ...packed.flatMap(([, bytes]) => [...bytes])]) };
}

test('a groove is asked for once, from the kept list when that has it, and a wrong one is forgotten', async t => {
  const kept = new Map(), ranges = [];
  t.mock.method(db.metadata, 'get', async key => kept.get(key));
  t.mock.method(db.metadata, 'put', async row => { kept.set(row.key, row); });
  t.mock.method(db.metadata, 'bulkDelete', async keys => { keys.forEach(key => kept.delete(key)); });
  Object.defineProperty(driveService, 'isAuthenticated', { value: true, configurable: true });
  t.after(() => { delete driveService.isAuthenticated; });
  let file = grooveFile({ one: [0x21], two: [0x43] }), lists = 0;
  t.mock.method(driveService, 'findJsonIndexFile', async () => { lists += 1; return { id: 'pack', modifiedTime: String(file.bytes.length) }; });
  t.mock.method(driveService, 'authorizedFetch', async (url, { headers }) => {
    const [from, to] = headers.Range.match(/\d+/g).map(Number);
    ranges.push(from);
    return new Response(file.bytes.subarray(from, to + 1), { status: 206 });
  });
  kept.set('groovePictures', { value: { fileId: 'pack', modifiedTime: 'before', list: file.list } });
  const [first, again] = await Promise.all([readGroovePicture('one'), readGroovePicture('one')]);
  assert.deepEqual([...first], [1, 2]);
  assert.equal(first, again);
  assert.deepEqual([ranges.length, lists], [1, 0]); // one trip, and none for the list
  file = grooveFile({ one: [0x21], two: [0x43], three: [0x65] }); // the Mac has added a song
  assert.deepEqual([...await readGroovePicture('three')], [5, 6]);
  assert.equal(lists, 1);
  assert.equal(await readGroovePicture('none'), null);
  assert.equal(fitsSong(new Uint8Array(PLACES * 75), 100), true);
  assert.equal(fitsSong(new Uint8Array(PLACES * 75), 120), false);
  await forgetGroovePicture('three');
  assert.deepEqual([kept.has('groove:three'), kept.has('groovePictures'), kept.has('groove:one')], [false, false, true]);
});
