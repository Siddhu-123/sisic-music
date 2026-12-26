import assert from 'node:assert/strict';
import { test } from 'node:test';
import { visitOf } from './useScrollPlace.js';

test('a page is a new visit when opened, and the same visit when gone back to', () => {
  const entries = [{}];
  let at = 0;
  const history = { get state() { return entries[at]; }, replaceState(state) { entries[at] = state; } };
  const push = () => { entries[at + 1] = { ...entries[at] }; at += 1; }; // the app carries the state over to a new entry
  const library = visitOf(history, '/library');
  push();
  const playlists = visitOf(history, '/library/playlists');
  push();
  const again = visitOf(history, '/library');
  assert.equal(new Set([library.id, playlists.id, again.id]).size, 3);
  assert.ok(!library.known && !playlists.known && !again.known);
  at -= 1;
  assert.deepEqual(visitOf(history, '/library/playlists'), { id: playlists.id, known: true });
  at -= 1;
  assert.deepEqual(visitOf(history, '/library'), { id: library.id, known: true });
});
