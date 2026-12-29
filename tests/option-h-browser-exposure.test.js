import assert from 'node:assert/strict';
import test from 'node:test';
import { handleAuthRequest } from '../functions/api/auth/[[path]].js';
import { createMemorySessionStore } from '../functions/api/auth/_vault.js';

const env = {
  GOOGLE_CLIENT_ID: 'client-id-test.apps.googleusercontent.com',
  GOOGLE_CLIENT_SECRET: 'client-secret-test',
  AUTH_ENC_KEY: 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY',
  GOOGLE_DRIVE_SCOPE: 'https://www.googleapis.com/auth/drive',
};
const ORIGIN = 'https://sisic-music.pages.dev';
const setCookies = res => (typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [res.headers.get('set-cookie')]).filter(Boolean);
const cookieValue = (lines, name) => {
  const line = lines.find(l => l.startsWith(`${name}=`));
  return line ? decodeURIComponent(line.split(';')[0].slice(name.length + 1)) : null;
};

test('an answer for the account before cannot sign out the one that signed in since', async () => {
  const asA = { Origin: ORIGIN, 'Sec-Fetch-Site': 'same-origin' };
  for (const [what, google] of [
    ['a token', () => Response.json({ access_token: 'a-2', expires_in: 3600 })],
    ['a new refresh token', () => Response.json({ access_token: 'a-2', refresh_token: 'refresh-a-2', expires_in: 3600 })],
    ['a refusal', () => Response.json({ error: 'invalid_grant' }, { status: 400 })],
  ]) {
    const store = createMemorySessionStore(), jar = new Map();
    // The browser: cookies go along with what is asked, and are taken over when an answer arrives.
    const ask = (path, { headers, ...init } = {}, fetchImpl) => handleAuthRequest({
      request: new Request(`${ORIGIN}/api/auth/${path}`, { ...init, headers: { ...headers, Cookie: [...jar].map(([name, value]) => `${name}=${value}`).join('; ') } }), env, fetchImpl, sessionStore: store });
    const arrive = res => { for (const line of setCookies(res)) { const [pair] = line.split(';'), at = pair.indexOf('='); if (/Max-Age=0/.test(line)) jar.delete(pair.slice(0, at)); else jar.set(pair.slice(0, at), pair.slice(at + 1)); } return res; };
    const signIn = async who => {
      const login = arrive(await ask('login'));
      const state = new URL(login.headers.get('Location')).searchParams.get('state');
      const id = `x.${btoa(JSON.stringify({ sub: who }))}.x`;
      arrive(await ask(`callback?code=c&state=${encodeURIComponent(state)}`, {}, async () => Response.json({ access_token: who, refresh_token: `refresh-${who}`, id_token: id, expires_in: 3600 })));
    };
    const session = async () => (await ask('session')).json();

    for (const answered of ['before B signs in', 'after B signed in']) {
      store.rows.clear(); jar.clear();
      await signIn('a');
      const { account } = await session();
      let answer;
      const google_ = new Promise(resolve => { answer = () => resolve(google()); });
      const late = ask('refresh', { method: 'POST', headers: asA }, () => google_);
      const lateSession = ask('session');
      if (answered === 'before B signs in') { answer(); await late; }
      await signIn('b');
      answer();
      arrive(await late); arrive(await lateSession);
      const now = await session();
      assert.equal(now.authenticatedSession, true, `${what}, ${answered}`);
      assert.notEqual(now.account, account);
      assert.equal((await ask('refresh', { method: 'POST', headers: asA }, async () => Response.json({ access_token: 'b-2', expires_in: 3600 }))).status, 200);
    }
  }
});

test('Option H never hands the Google refresh token to the browser and sets locked-down cookies', async () => {
  const store = createMemorySessionStore();
  const fetchImpl = async url => {
    assert.equal(String(url), 'https://oauth2.googleapis.com/token');
    return new Response(JSON.stringify({ access_token: 'access-1', refresh_token: 'refresh-SECRET', expires_in: 3600, scope: env.GOOGLE_DRIVE_SCOPE }), { status: 200 });
  };
  const call = request => handleAuthRequest({ request, env, fetchImpl, sessionStore: store });

  const login = await call(new Request(`${ORIGIN}/api/auth/login?returnTo=/ready`));
  const state = new URL(login.headers.get('Location')).searchParams.get('state');
  const tx = cookieValue(setCookies(login), '__Host-sisic_oauth_tx');

  const callback = await call(new Request(`${ORIGIN}/api/auth/callback?code=c1&state=${encodeURIComponent(state)}`, {
    headers: { Cookie: `__Host-sisic_oauth_tx=${encodeURIComponent(tx)}` },
  }));
  assert.equal(callback.status, 302);
  assert.equal(callback.headers.get('Location'), '/ready');
  assert.ok(!callback.headers.get('Location').includes('token'));
  const sessionLine = setCookies(callback).find(l => l.startsWith('__Host-sisic_session='));
  assert.ok(sessionLine, 'session cookie set');
  for (const flag of ['HttpOnly', 'Secure', 'SameSite=Lax', 'Path=/']) assert.ok(sessionLine.includes(flag), flag);
  assert.ok(!/Domain=/i.test(sessionLine), '__Host- cookie must not set Domain');
  const sid = cookieValue(setCookies(callback), '__Host-sisic_session');

  const refresh = await call(new Request(`${ORIGIN}/api/auth/refresh`, {
    method: 'POST',
    headers: { Origin: ORIGIN, 'Sec-Fetch-Site': 'same-origin', Cookie: `__Host-sisic_session=${encodeURIComponent(sid)}` },
    body: JSON.stringify({ refresh_token: 'attacker-supplied' }),
  }));
  assert.equal(refresh.status, 200);
  const text = await refresh.text();
  assert.ok(text.includes('access-1'));
  assert.ok(!text.includes('refresh-SECRET') && !text.includes('refresh_token'), 'refresh response carries no refresh token');
  assert.ok(!JSON.stringify([...store.rows.values()]).includes('refresh-SECRET'), 'vault row is encrypted');
});
