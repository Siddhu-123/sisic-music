import assert from 'node:assert/strict';
import test from 'node:test';
import { deflateRawSync } from 'node:zlib';
import { db } from '../db.js';
import { PLACES } from '../vinyl/disc.js';
import { driveService } from './GoogleDriveService.js';
import { findPicture, fitsSong, forgetGroovePicture, newerGroovePicture, readGroovePicture, shortCode, unpackPicture } from './groovePictures.js';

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

/** Drive and the device's own store. `file` is what Drive has now. */
function drive(t, file) {
  const kept = new Map(), here = { kept, file, ranges: [], lists: 0, signedIn: true };
  t.mock.method(db.metadata, 'get', async key => kept.get(key));
  t.mock.method(db.metadata, 'put', async row => { kept.set(row.key, row); });
  t.mock.method(db.metadata, 'bulkDelete', async keys => { keys.forEach(key => kept.delete(key)); });
  Object.defineProperty(driveService, 'isAuthenticated', { get: () => here.signedIn, configurable: true });
  t.after(() => { delete driveService.isAuthenticated; });
  t.mock.method(driveService, 'findJsonIndexFile', async () => { here.lists += 1; return { id: 'pack', modifiedTime: here.file.at }; });
  t.mock.method(driveService, 'authorizedFetch', async (url, { headers }) => {
    const [from, to] = headers.Range.match(/\d+/g).map(Number);
    here.ranges.push(from);
    if (here.broken) throw new Error('offline');
    return new Response(here.file.bytes.subarray(from, to + 1), { status: 206 });
  });
  return here;
}
/** Another visit: nothing is remembered but what the device keeps. */
const visit = async (here, ids) => { const state = here.kept.get('groovePictures'), rows = ids.map(id => here.kept.get(`groove:${id}`)); for (const id of ids) await forgetGroovePicture(id); if (state) here.kept.set('groovePictures', state); rows.forEach(row => row && here.kept.set(row.key, row)); here.lists = 0; here.ranges.length = 0; };
const settled = () => new Promise(resolve => { setTimeout(resolve, 5); });

test('a groove is asked for once, from the kept list when that has it, and a wrong one is forgotten', async t => {
  const here = drive(t, grooveFile({ one: [0x21], two: [0x43] })), { kept, ranges } = here;
  here.file.at = 'first';
  kept.set('groovePictures', { value: { fileId: 'pack', modifiedTime: 'first', list: here.file.list } });
  const [first, again] = await Promise.all([readGroovePicture('one'), readGroovePicture('one')]);
  assert.deepEqual([...first], [1, 2]);
  assert.equal(first, again);
  assert.deepEqual([ranges.length, here.lists], [1, 1]); // one trip, and one look at the file's date a visit
  here.file = { ...grooveFile({ one: [0x21], two: [0x43], three: [0x65] }), at: 'second' }; // the Mac has added a song
  await visit(here, ['one']);
  assert.deepEqual([...await readGroovePicture('three')], [5, 6]);
  assert.equal(here.lists, 1);
  assert.equal(await readGroovePicture('none'), null);
  assert.equal(fitsSong(new Uint8Array(PLACES * 75), 100), true);
  assert.equal(fitsSong(new Uint8Array(PLACES * 75), 120), false);
  await forgetGroovePicture('three');
  assert.deepEqual([kept.has('groove:three'), kept.has('groovePictures'), kept.has('groove:one')], [false, false, true]);
});

test('a groove that was drawn again is shown again, and the last one while there is no other', async t => {
  const here = drive(t, { ...grooveFile({ one: [0x21] }), at: 'first' });
  await visit(here, ['one']);
  assert.deepEqual([...await readGroovePicture('one')], [1, 2]);
  await visit(here, ['one']);
  assert.deepEqual([...await readGroovePicture('one')], [1, 2]);
  assert.deepEqual([here.ranges.length, here.lists], [0, 1]); // the same file: nothing is read
  here.file = { ...grooveFile({ one: [0x43] }), at: 'second' };
  await visit(here, ['one']);
  assert.deepEqual([...await readGroovePicture('one')], [1, 2]); // at once, from the device
  await settled();
  assert.deepEqual([...await readGroovePicture('one')], [3, 4]); // and the next time as it is now
  here.file = { ...grooveFile({ one: [0x65] }), at: 'third' };
  await visit(here, ['one']); await readGroovePicture('one'); await settled(); here.broken = true;
  assert.deepEqual([...await readGroovePicture('one')], [3, 4]);
  await visit(here, ['one']); here.signedIn = false;
  assert.deepEqual([...await readGroovePicture('one')], [3, 4]);
});

test('coming back to the page shows a groove drawn again meanwhile, and asks Drive no more than every ten minutes', async t => {
  let clock = Date.now() + 1e9;
  t.mock.method(Date, 'now', () => clock);
  const here = drive(t, { ...grooveFile({ one: [0x21] }), at: 'first' });
  await visit(here, ['one']);
  let shown = await readGroovePicture('one');
  assert.deepEqual([...shown], [1, 2]);
  here.file = { ...grooveFile({ one: [0x43] }), at: 'second' };
  assert.equal(await newerGroovePicture('one', shown), null);
  assert.equal(here.lists, 1, 'too soon to ask');
  clock += 11 * 60 * 1000;
  shown = await newerGroovePicture('one', shown);
  assert.deepEqual([...shown], [3, 4]);
  clock += 11 * 60 * 1000;
  assert.equal(await newerGroovePicture('one', shown), null, 'nothing new');
  assert.equal(here.lists, 3);
  here.broken = true; here.file = { ...here.file, at: 'third' }; clock += 11 * 60 * 1000;
  await assert.rejects(newerGroovePicture('one', shown));
  assert.deepEqual([...await readGroovePicture('one')], [3, 4], 'the one that is there stays');
});

test('a groove kept from before the file was made again is replaced on the first return to the page', async t => {
  const here = drive(t, { ...grooveFile({ one: [0x21] }), at: 'first' });
  await visit(here, ['one']); await readGroovePicture('one');
  here.file = { ...grooveFile({ one: [0x43] }), at: 'second' };
  await visit(here, ['one']);
  const shown = await readGroovePicture('one'); // at once, from the device
  await settled();
  const next = await newerGroovePicture('one', shown);
  assert.deepEqual([[...shown], [...next], here.lists], [[1, 2], [3, 4], 1]);
  assert.equal(await newerGroovePicture('one', next), null);
});
