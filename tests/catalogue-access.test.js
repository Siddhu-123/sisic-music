import assert from 'node:assert/strict';
import test from 'node:test';
import { onRequest } from '../functions/unique_songs.json.js';

const env = {
  AUTH_DB: { prepare: () => ({ bind: sid => ({ first: async () => (sid === 'good' ? { sid, user_sub: 'u1', expires_at: Date.now() + 60_000 } : null) }) }) },
  ASSETS: { fetch: async () => Response.json([{ artist: 'Private', track: 'Song' }], { headers: { ETag: '"1"', 'Cache-Control': 'public, max-age=0' } }) },
};
const ask = (cookie, use = env, method = 'GET') => onRequest({ env: use, request: new Request('https://sisic-music.pages.dev/unique_songs.json', { method, headers: cookie ? { Cookie: `__Host-sisic_session=${cookie}` } : {} }) });

test('the song catalogue is only given to someone signed in', async () => {
  for (const [cookie, use, status] of [['', env, 401], ['bad', env, 401], ['good', { ASSETS: env.ASSETS }, 401], ['good', { ...env, AUTH_DB: { prepare() { throw new Error('down'); } } }, 503]]) {
    const refused = await ask(cookie, use);
    assert.equal(refused.status, status);
    assert.equal(refused.headers.get('Cache-Control'), 'no-store');
    assert.ok(!(await refused.text()).includes('Private'));
  }
  assert.equal((await ask('good', env, 'POST')).status, 405);
  const given = await ask('good');
  assert.equal(given.status, 200);
  assert.match(given.headers.get('Cache-Control'), /^private/);
  assert.equal(given.headers.get('ETag'), '"1"');
  assert.equal((await given.json()).length, 1);
});
