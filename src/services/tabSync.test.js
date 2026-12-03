import test from 'node:test';
import assert from 'node:assert/strict';
import {
  broadcastTabMessage,
  subscribeStorageKey,
  subscribeTabMessages,
} from './tabSync.js';

function createMockChannel() {
  const listeners = new Set();
  return {
    addEventListener(type, fn) {
      if (type === 'message') listeners.add(fn);
    },
    removeEventListener(type, fn) {
      if (type === 'message') listeners.delete(fn);
    },
    postMessage(data) {
      for (const fn of listeners) fn({ data });
    },
  };
}

test('tabSync delivers messages to other tabs and ignores self-originated broadcasts', () => {
  const channel = createMockChannel();
  const receivedA = [];
  const receivedB = [];

  const unsubA = subscribeTabMessages(msg => receivedA.push(msg), { channel, senderId: 'tab-a' });
  const unsubB = subscribeTabMessages(msg => receivedB.push(msg), { channel, senderId: 'tab-b' });

  broadcastTabMessage('eq-presets-updated', { count: 2 }, { channel, senderId: 'tab-a' });

  assert.equal(receivedA.length, 0);
  assert.equal(receivedB.length, 1);
  assert.equal(receivedB[0].type, 'eq-presets-updated');
  assert.deepEqual(receivedB[0].payload, { count: 2 });

  unsubA();
  unsubB();
});

test('subscribeStorageKey filters storage events by key', () => {
  const listeners = new Set();
  const mockWindow = {
    addEventListener(type, fn) { if (type === 'storage') listeners.add(fn); },
    removeEventListener(type, fn) { if (type === 'storage') listeners.delete(fn); },
  };
  const values = [];
  const unsub = subscribeStorageKey('sisic_theme', val => values.push(val), mockWindow);

  for (const fn of listeners) {
    fn({ key: 'other_key', newValue: 'x' });
    fn({ key: 'sisic_theme', newValue: 'dark' });
  }
  assert.deepEqual(values, ['dark']);
  unsub();
  assert.equal(listeners.size, 0);
});
