import assert from 'node:assert/strict';
import test from 'node:test';
import { deflateRawSync } from 'node:zlib';
import { findPicture, shortCode, unpackPicture } from './groovePictures.js';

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
