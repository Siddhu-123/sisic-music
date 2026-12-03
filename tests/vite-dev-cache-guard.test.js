import test from 'node:test';
import assert from 'node:assert/strict';
import { isAllowedDevCacheRequest } from '../vite-dev-cache-guard.js';

test('dev cache snapshot only answers same-origin loopback requests', () => {
  assert.equal(isAllowedDevCacheRequest({ host: '127.0.0.1:5187', 'sec-fetch-site': 'same-origin' }), true);
  assert.equal(isAllowedDevCacheRequest({ host: 'localhost:5173' }), true);
  assert.equal(isAllowedDevCacheRequest({ host: '[::1]:5173', origin: 'http://[::1]:5173' }), true);
  assert.equal(isAllowedDevCacheRequest({ host: 'app.localhost:5173' }), true);
  // DNS rebinding: attacker hostname resolving to 127.0.0.1.
  assert.equal(isAllowedDevCacheRequest({ host: 'evil.example:5187' }), false);
  assert.equal(isAllowedDevCacheRequest({ host: 'localhost.evil.example' }), false);
  assert.equal(isAllowedDevCacheRequest({}), false);
  // Cross-site fetches from another page.
  assert.equal(isAllowedDevCacheRequest({ host: '127.0.0.1:5187', 'sec-fetch-site': 'cross-site' }), false);
  assert.equal(isAllowedDevCacheRequest({ host: '127.0.0.1:5187', 'sec-fetch-site': 'same-site' }), false);
  assert.equal(isAllowedDevCacheRequest({ host: '127.0.0.1:5187', origin: 'https://evil.example' }), false);
  assert.equal(isAllowedDevCacheRequest({ host: '127.0.0.1:5187', origin: 'null' }), false);
});
