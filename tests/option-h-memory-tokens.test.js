import test from 'node:test';
import assert from 'node:assert/strict';
import { GoogleDriveService } from '../src/services/GoogleDriveService.js';
import { getStoredRefreshToken, refreshAccessTokenWithWorker, exchangeCodeWithWorker, clearStoredRefreshToken } from '../src/services/cloudflareAuth.js';

function makeStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return { getItem: k => (map.has(k) ? map.get(k) : null), setItem: (k, v) => map.set(k, String(v)), removeItem: k => map.delete(k), map };
}

async function withBrowser(fn) {
  const prev = { window: globalThis.window, session: globalThis.sessionStorage, local: globalThis.localStorage, worker: process.env.VITE_AUTH_WORKER_URL };
  const session = makeStorage({ sisic_access_token: 'old-token', sisic_access_token_expiry: String(Date.now() + 3_600_000) });
  const local = makeStorage();
  globalThis.window = { location: { protocol: 'https:', href: 'https://sisic-music.pages.dev/' } };
  globalThis.sessionStorage = session;
  globalThis.localStorage = local;
  delete process.env.VITE_AUTH_WORKER_URL;
  try {
    await fn({ session, local });
  } finally {
    clearStoredRefreshToken();
    globalThis.window = prev.window;
    globalThis.sessionStorage = prev.session;
    globalThis.localStorage = prev.local;
    if (prev.worker === undefined) delete process.env.VITE_AUTH_WORKER_URL;
    else process.env.VITE_AUTH_WORKER_URL = prev.worker;
  }
}

const tokenValues = storage => [...storage.map.values()].filter(v => /token-|old-token/.test(v));

test('Option H keeps the Google access token in memory only', async () => {
  await withBrowser(async ({ session, local }) => {
    const service = new GoogleDriveService();
    // A token left in sessionStorage by the GitHub Pages build is wiped, not adopted.
    assert.equal(service.accessToken, null);
    assert.deepEqual(tokenValues(session), []);

    service._persistToken('token-fresh', Date.now() + 3_600_000);
    assert.equal(service.isAuthenticated, true);
    assert.deepEqual(tokenValues(session), [], 'no token in sessionStorage');
    assert.deepEqual(tokenValues(local), [], 'no token in localStorage');
  });
});

test('Option H refresh and exchange never send or keep a refresh token in the page', async () => {
  await withBrowser(async () => {
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url, init });
      return { ok: true, status: 200, json: async () => ({ access_token: 'token-a', expires_in: 3600, refresh_token: 'token-should-be-dropped' }) };
    };
    await refreshAccessTokenWithWorker('token-legacy-refresh', { fetchImpl });
    assert.equal(calls[0].url, '/api/auth/refresh');
    assert.equal(calls[0].init.credentials, 'include');
    assert.equal(calls[0].init.body, '{}');
    assert.equal(getStoredRefreshToken(), null);

    await exchangeCodeWithWorker('code-1', 'postmessage', { fetchImpl });
    assert.equal(getStoredRefreshToken(), null);
  });
});
