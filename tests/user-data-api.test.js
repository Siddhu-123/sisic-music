import assert from 'node:assert/strict';
import test from 'node:test';

import { resolveUser } from '../functions/api/_session.js';
import {
  MAX_EVENTS_BODY_BYTES,
  MAX_EVENTS_PER_USER,
  MAX_TASTE_BYTES,
  handleMeRequest,
} from '../functions/api/me/[[path]].js';
import {
  fetchMyEvents,
  getMyTaste,
  isUserDataApiAvailable,
  postMyEvents,
  putMyTaste,
  resetUserDataApiAvailabilityCache,
} from '../src/services/userDataApi.js';

function createFakeD1() {
  const authSessions = new Map();
  const playEvents = new Map();
  const userSettings = new Map();
  let batchCalls = 0;

  function execute(sql, params) {
    const normalized = sql.replace(/\s+/g, ' ').trim();

    if (normalized.startsWith('SELECT sid, expires_at, user_sub FROM auth_sessions WHERE sid = ?')) {
      const row = authSessions.get(params[0]) || null;
      return { kind: 'first', row: row ? { ...row } : null };
    }

    if (normalized.startsWith('INSERT OR IGNORE INTO play_events')) {
      const [
        id,
        user_sub,
        song_key,
        event_type,
        seconds_played,
        duration_seconds,
        skip_reason,
        session_id,
        context_json,
        source_surface,
        created_at,
      ] = params;

      if (playEvents.has(id)) {
        return { kind: 'run', result: { success: true, meta: { changes: 0 } } };
      }
      playEvents.set(id, {
        id,
        user_sub,
        song_key,
        event_type,
        seconds_played,
        duration_seconds,
        skip_reason,
        session_id,
        context_json,
        source_surface,
        created_at,
      });
      return { kind: 'run', result: { success: true, meta: { changes: 1 } } };
    }

    if (normalized.startsWith('DELETE FROM play_events WHERE user_sub = ? AND id NOT IN')) {
      const [outerUserSub, innerUserSub, keepLimit] = params;
      const userRows = [];
      for (const row of playEvents.values()) {
        if (row.user_sub === innerUserSub) userRows.push(row);
      }
      userRows.sort((a, b) => (b.created_at - a.created_at) || String(b.id).localeCompare(String(a.id)));
      const keepIds = new Set(userRows.slice(0, Number(keepLimit)).map(r => r.id));
      let changes = 0;
      for (const [id, row] of playEvents.entries()) {
        if (row.user_sub === outerUserSub && !keepIds.has(id)) {
          playEvents.delete(id);
          changes++;
        }
      }
      return { kind: 'run', result: { success: true, meta: { changes } } };
    }

    if (normalized.includes('FROM play_events WHERE user_sub = ?')) {
      const hasSince = normalized.includes('created_at >= ?');
      const userSub = params[0];
      const since = hasSince ? Number(params[1]) : null;
      const limit = Number(hasSince ? params[2] : params[1]);
      const rows = [];
      for (const row of playEvents.values()) {
        if (row.user_sub !== userSub) continue;
        if (since !== null && row.created_at < since) continue;
        rows.push({
          id: row.id,
          song_key: row.song_key,
          event_type: row.event_type,
          seconds_played: row.seconds_played,
          duration_seconds: row.duration_seconds,
          skip_reason: row.skip_reason,
          session_id: row.session_id,
          context_json: row.context_json,
          source_surface: row.source_surface,
          created_at: row.created_at,
        });
      }
      rows.sort((a, b) => (b.created_at - a.created_at) || String(b.id).localeCompare(String(a.id)));
      return { kind: 'all', result: { success: true, results: rows.slice(0, limit) } };
    }

    if (normalized.startsWith('SELECT taste_json, updated_at FROM user_settings WHERE user_sub = ?')) {
      const row = userSettings.get(params[0]) || null;
      return { kind: 'first', row: row ? { ...row } : null };
    }

    if (normalized.startsWith('INSERT INTO user_settings')) {
      const [user_sub, taste_json, updated_at] = params;
      userSettings.set(user_sub, { user_sub, taste_json, updated_at });
      return { kind: 'run', result: { success: true, meta: { changes: 1 } } };
    }

    throw new Error(`Unsupported SQL in fake D1: ${normalized}`);
  }

  return {
    authSessions,
    playEvents,
    userSettings,
    getBatchCalls: () => batchCalls,
    prepare(sql) {
      return {
        bind(...params) {
          return {
            _sql: sql,
            _params: params,
            async first() {
              const out = execute(sql, params);
              return out.row ?? null;
            },
            async all() {
              const out = execute(sql, params);
              return out.result;
            },
            async run() {
              const out = execute(sql, params);
              return out.result;
            },
          };
        },
      };
    },
    async batch(statements) {
      batchCalls++;
      return statements.map(stmt => execute(stmt._sql, stmt._params).result);
    },
  };
}

function makeSession(db, { sid, userSub, expiresAt }) {
  db.authSessions.set(sid, {
    sid,
    user_sub: userSub,
    expires_at: expiresAt,
    created_at: 1000,
    last_used_at: 1000,
  });
}

function httpsRequest(path, { method = 'GET', sid = '', cookieName = '__Host-sisic_session', origin, body } = {}) {
  const headers = new Headers();
  if (sid) headers.set('Cookie', `${cookieName}=${encodeURIComponent(sid)}`);
  if (origin !== undefined) headers.set('Origin', origin);
  if (body !== undefined) headers.set('Content-Type', 'application/json');
  return new Request(`https://app.sisic.example${path}`, {
    method,
    headers,
    body: typeof body === 'string' ? body : body !== undefined ? JSON.stringify(body) : undefined,
  });
}

test('resolveUser rejects missing cookie, wrong cookie name, expired session, and missing user_sub', async () => {
  const db = createFakeD1();
  const now = 1_700_000_000_000;
  makeSession(db, { sid: 'sid-valid', userSub: 'google-sub-1', expiresAt: now + 60_000 });
  makeSession(db, { sid: 'sid-expired', userSub: 'google-sub-1', expiresAt: now });
  makeSession(db, { sid: 'sid-nosub', userSub: '', expiresAt: now + 60_000 });

  assert.equal(await resolveUser(httpsRequest('/api/me/events'), { AUTH_DB: db }, now), null);
  assert.equal(
    await resolveUser(httpsRequest('/api/me/events', { sid: 'sid-valid', cookieName: 'sisic_session' }), { AUTH_DB: db }, now),
    null,
  );
  assert.equal(
    await resolveUser(httpsRequest('/api/me/events', { sid: 'sid-expired' }), { AUTH_DB: db }, now),
    null,
  );
  assert.equal(
    await resolveUser(httpsRequest('/api/me/events', { sid: 'sid-nosub' }), { AUTH_DB: db }, now),
    null,
  );

  assert.deepEqual(
    await resolveUser(httpsRequest('/api/me/events', { sid: 'sid-valid' }), { AUTH_DB: db }, now),
    { sid: 'sid-valid', userSub: 'google-sub-1' },
  );

  // Non-HTTPS localhost uses sisic_session instead of __Host-sisic_session
  const httpReq = new Request('http://localhost:8788/api/me/events', {
    headers: { Cookie: 'sisic_session=sid-valid' },
  });
  assert.deepEqual(await resolveUser(httpReq, { AUTH_DB: db }, now), {
    sid: 'sid-valid',
    userSub: 'google-sub-1',
  });
});

test('401 JSON returned without cookie or with expired session', async () => {
  const db = createFakeD1();
  const now = 1_700_000_000_000;
  makeSession(db, { sid: 'sid-expired', userSub: 'u1', expiresAt: now - 1 });

  for (const req of [
    httpsRequest('/api/me/events'),
    httpsRequest('/api/me/events', { sid: 'sid-expired' }),
    httpsRequest('/api/me/taste'),
    httpsRequest('/api/me/taste', { method: 'PUT', body: { a: 1 } }),
  ]) {
    const resp = await handleMeRequest({ request: req, env: { AUTH_DB: db }, now: () => now });
    assert.equal(resp.status, 401);
    const json = await resp.json();
    assert.equal(json.error, 'unauthorized');
  }
});

test('cross-user isolation across events and taste settings', async () => {
  const db = createFakeD1();
  const now = 1_700_000_000_000;
  makeSession(db, { sid: 'sid-owner', userSub: 'user-owner', expiresAt: now + 60_000 });
  makeSession(db, { sid: 'sid-brother', userSub: 'user-brother', expiresAt: now + 60_000 });

  const postOwner = await handleMeRequest({
    request: httpsRequest('/api/me/events', {
      method: 'POST',
      sid: 'sid-owner',
      body: {
        events: [
          {
            id: 'ev-owner-1',
            user_sub: 'user-brother',
            songKey: 'artist a::song 1',
            eventType: 'playback-complete',
            secondsPlayed: 180,
            durationSeconds: 185,
            sourceSurface: 'explore',
            context: { timeBucket: 'evening' },
            createdAt: '2026-12-10T01:00:00.000Z',
          },
        ],
      },
    }),
    env: { AUTH_DB: db },
    now: () => now,
  });
  assert.equal(postOwner.status, 200);
  assert.equal(db.playEvents.get('ev-owner-1').user_sub, 'user-owner');

  const postBrother = await handleMeRequest({
    request: httpsRequest('/api/me/events', {
      method: 'POST',
      sid: 'sid-brother',
      body: {
        events: [
          {
            id: 'ev-brother-1',
            songKey: 'artist b::song 2',
            eventType: 'user-skip',
            secondsPlayed: 12,
            durationSeconds: 200,
            skipReason: 'manual-next',
            sessionId: 'sess-b',
            createdAt: now + 5000,
          },
        ],
      },
    }),
    env: { AUTH_DB: db },
    now: () => now,
  });
  assert.equal(postBrother.status, 200);

  const ownerEventsResp = await handleMeRequest({
    request: httpsRequest('/api/me/events', { sid: 'sid-owner' }),
    env: { AUTH_DB: db },
    now: () => now,
  });
  assert.equal(ownerEventsResp.status, 200);
  const ownerEvents = await ownerEventsResp.json();
  assert.deepEqual(ownerEvents.events.map(e => e.id), ['ev-owner-1']);

  const brotherEventsResp = await handleMeRequest({
    request: httpsRequest('/api/me/events', { sid: 'sid-brother' }),
    env: { AUTH_DB: db },
    now: () => now,
  });
  const brotherEvents = await brotherEventsResp.json();
  assert.deepEqual(brotherEvents.events.map(e => e.id), ['ev-brother-1']);

  // Taste isolation
  const putOwnerTaste = await handleMeRequest({
    request: httpsRequest('/api/me/taste', {
      method: 'PUT',
      sid: 'sid-owner',
      body: { favoriteGenre: 'ambient' },
    }),
    env: { AUTH_DB: db },
    now: () => now,
  });
  assert.equal(putOwnerTaste.status, 200);

  const brotherTasteResp = await handleMeRequest({
    request: httpsRequest('/api/me/taste', { sid: 'sid-brother' }),
    env: { AUTH_DB: db },
    now: () => now,
  });
  assert.equal(brotherTasteResp.status, 200);
  assert.equal(await brotherTasteResp.json(), null);

  const ownerTasteResp = await handleMeRequest({
    request: httpsRequest('/api/me/taste', { sid: 'sid-owner' }),
    env: { AUTH_DB: db },
    now: () => now,
  });
  assert.deepEqual(await ownerTasteResp.json(), { favoriteGenre: 'ambient' });
});

test('idempotent repeat POST uses a single D1 batch and ignores duplicate ids', async () => {
  const db = createFakeD1();
  const now = 1_700_000_000_000;
  makeSession(db, { sid: 'sid-1', userSub: 'u1', expiresAt: now + 60_000 });

  const payload = {
    events: [
      { id: 'e1', songKey: 's1', createdAt: 1000 },
      { id: 'e2', songKey: 's2', createdAt: 2000 },
    ],
  };

  const firstResp = await handleMeRequest({
    request: httpsRequest('/api/me/events', { method: 'POST', sid: 'sid-1', body: payload }),
    env: { AUTH_DB: db },
    now: () => now,
  });
  assert.equal(firstResp.status, 200);
  assert.deepEqual(await firstResp.json(), { ok: true, accepted: 2, inserted: 2 });
  assert.equal(db.getBatchCalls(), 1);

  const repeatResp = await handleMeRequest({
    request: httpsRequest('/api/me/events', {
      method: 'POST',
      sid: 'sid-1',
      body: {
        events: [
          { id: 'e1', songKey: 's1-modified', createdAt: 1000 },
          { id: 'e3', songKey: 's3', createdAt: 3000 },
        ],
      },
    }),
    env: { AUTH_DB: db },
    now: () => now,
  });
  assert.equal(repeatResp.status, 200);
  assert.deepEqual(await repeatResp.json(), { ok: true, accepted: 2, inserted: 1 });
  assert.equal(db.getBatchCalls(), 2);
  assert.equal(db.playEvents.get('e1').song_key, 's1');

  const getResp = await handleMeRequest({
    request: httpsRequest('/api/me/events?since=2000&limit=10', { sid: 'sid-1' }),
    env: { AUTH_DB: db },
    now: () => now,
  });
  const got = await getResp.json();
  assert.deepEqual(got.events.map(e => e.id), ['e3', 'e2']);
});

test('oversized bodies and invalid event payloads are rejected', async () => {
  const db = createFakeD1();
  const now = 1_700_000_000_000;
  makeSession(db, { sid: 'sid-1', userSub: 'u1', expiresAt: now + 60_000 });

  const bigTaste = JSON.stringify({ pad: 'a'.repeat(MAX_TASTE_BYTES + 100) });
  const bigTasteResp = await handleMeRequest({
    request: httpsRequest('/api/me/taste', { method: 'PUT', sid: 'sid-1', body: bigTaste }),
    env: { AUTH_DB: db },
    now: () => now,
  });
  assert.equal(bigTasteResp.status, 413);

  const bigEventsBody = JSON.stringify({
    events: [{ id: 'x', songKey: 'a'.repeat(MAX_EVENTS_BODY_BYTES + 100) }],
  });
  const bigEventsResp = await handleMeRequest({
    request: httpsRequest('/api/me/events', { method: 'POST', sid: 'sid-1', body: bigEventsBody }),
    env: { AUTH_DB: db },
    now: () => now,
  });
  assert.equal(bigEventsResp.status, 413);

  const tooManyEvents = Array.from({ length: 201 }, (_, i) => ({ id: `ev-${i}` }));
  const tooManyResp = await handleMeRequest({
    request: httpsRequest('/api/me/events', {
      method: 'POST',
      sid: 'sid-1',
      body: { events: tooManyEvents },
    }),
    env: { AUTH_DB: db },
    now: () => now,
  });
  assert.equal(tooManyResp.status, 400);

  const badTypesResp = await handleMeRequest({
    request: httpsRequest('/api/me/events', {
      method: 'POST',
      sid: 'sid-1',
      body: { events: [{ id: 'ev-bad', secondsPlayed: 'not-a-number' }] },
    }),
    env: { AUTH_DB: db },
    now: () => now,
  });
  assert.equal(badTypesResp.status, 400);
});

test('foreign Origin is rejected and no CORS headers are emitted', async () => {
  const db = createFakeD1();
  const now = 1_700_000_000_000;
  makeSession(db, { sid: 'sid-1', userSub: 'u1', expiresAt: now + 60_000 });

  const foreignGet = await handleMeRequest({
    request: httpsRequest('/api/me/events', {
      sid: 'sid-1',
      origin: 'https://evil.example',
    }),
    env: { AUTH_DB: db },
    now: () => now,
  });
  assert.equal(foreignGet.status, 403);
  assert.equal(foreignGet.headers.get('Access-Control-Allow-Origin'), null);

  const sameOriginPost = await handleMeRequest({
    request: httpsRequest('/api/me/events', {
      method: 'POST',
      sid: 'sid-1',
      origin: 'https://app.sisic.example',
      body: { events: [{ id: 'same-1', songKey: 'k1' }] },
    }),
    env: { AUTH_DB: db },
    now: () => now,
  });
  assert.equal(sameOriginPost.status, 200);
  assert.equal(sameOriginPost.headers.get('Access-Control-Allow-Origin'), null);

  const optionsResp = await handleMeRequest({
    request: httpsRequest('/api/me/events', {
      method: 'OPTIONS',
      sid: 'sid-1',
      origin: 'https://app.sisic.example',
    }),
    env: { AUTH_DB: db },
    now: () => now,
  });
  assert.equal(optionsResp.status, 405);
  assert.equal(optionsResp.headers.get('Access-Control-Allow-Origin'), null);
});

test('retention cap keeps at most 50,000 events per user by deleting oldest in same batch', async () => {
  const db = createFakeD1();
  const now = 1_700_000_000_000;
  makeSession(db, { sid: 'sid-1', userSub: 'u1', expiresAt: now + 60_000 });

  for (let i = 0; i < MAX_EVENTS_PER_USER; i++) {
    db.playEvents.set(`seed-${i}`, {
      id: `seed-${i}`,
      user_sub: 'u1',
      song_key: 'song-seed',
      event_type: 'playback-event',
      seconds_played: 10,
      duration_seconds: 100,
      skip_reason: '',
      session_id: 's',
      context_json: null,
      source_surface: 'player',
      created_at: 1000 + i,
    });
  }
  db.playEvents.set('other-user-ev', {
    id: 'other-user-ev',
    user_sub: 'u2',
    song_key: 'other-song',
    event_type: 'playback-event',
    seconds_played: 10,
    duration_seconds: 100,
    skip_reason: '',
    session_id: 's',
    context_json: null,
    source_surface: 'player',
    created_at: 1,
  });

  const newEvents = Array.from({ length: 5 }, (_, i) => ({
    id: `new-${i}`,
    songKey: 'new-song',
    createdAt: 100_000 + i,
  }));

  const resp = await handleMeRequest({
    request: httpsRequest('/api/me/events', {
      method: 'POST',
      sid: 'sid-1',
      body: { events: newEvents },
    }),
    env: { AUTH_DB: db },
    now: () => now,
  });
  assert.equal(resp.status, 200);
  assert.equal(db.getBatchCalls(), 1);

  let u1Count = 0;
  for (const row of db.playEvents.values()) {
    if (row.user_sub === 'u1') u1Count++;
  }
  assert.equal(u1Count, MAX_EVENTS_PER_USER);

  // Oldest 5 seeded events (created_at 1000..1004) were deleted; seed-5 onward and new-0..4 remain
  for (let i = 0; i < 5; i++) {
    assert.equal(db.playEvents.has(`seed-${i}`), false);
    assert.equal(db.playEvents.has(`new-${i}`), true);
  }
  assert.equal(db.playEvents.has('seed-5'), true);
  assert.equal(db.playEvents.has('other-user-ev'), true);
});

test('userDataApi client probes once, caches availability, and sends same-origin credentials', async () => {
  resetUserDataApiAvailabilityCache();
  let calls = 0;
  const mock404Fetch = async () => {
    calls++;
    return new Response('Not found', { status: 404 });
  };
  assert.equal(await isUserDataApiAvailable({ fetchImpl: mock404Fetch, baseUrl: '/' }), false);
  assert.equal(await isUserDataApiAvailable({ fetchImpl: mock404Fetch, baseUrl: '/' }), false);
  assert.equal(calls, 1);

  resetUserDataApiAvailabilityCache();
  const mockNetworkErrorFetch = async () => {
    throw new Error('offline');
  };
  assert.equal(await isUserDataApiAvailable({ fetchImpl: mockNetworkErrorFetch, baseUrl: '/' }), false);

  resetUserDataApiAvailabilityCache();
  const seen = [];
  const mockOkFetch = async (url, init) => {
    seen.push({ url, init });
    if (url.endsWith('/api/me/taste') && init.method === 'GET') {
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.includes('/api/me/events') && init.method === 'GET') {
      return new Response(JSON.stringify({ events: [{ id: 'e1' }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  assert.equal(await isUserDataApiAvailable({ fetchImpl: mockOkFetch, baseUrl: '/sub/' }), true);
  assert.equal(seen[0].url, '/sub/api/me/taste');
  assert.equal(seen[0].init.credentials, 'same-origin');

  const events = await fetchMyEvents({ since: 500, limit: 25 }, { fetchImpl: mockOkFetch, baseUrl: '/sub/' });
  assert.deepEqual(events, [{ id: 'e1' }]);
  assert.equal(seen[1].url, '/sub/api/me/events?since=500&limit=25');
  assert.equal(seen[1].init.credentials, 'same-origin');

  await postMyEvents([{ id: 'e2' }], { fetchImpl: mockOkFetch, baseUrl: '/sub/' });
  assert.equal(seen[2].init.method, 'POST');
  assert.equal(seen[2].init.credentials, 'same-origin');

  await putMyTaste({ top: 'jazz' }, { fetchImpl: mockOkFetch, baseUrl: '/sub/' });
  assert.equal(seen[3].init.method, 'PUT');
  assert.equal(seen[3].init.credentials, 'same-origin');

  const taste = await getMyTaste({ fetchImpl: mockOkFetch, baseUrl: '/sub/' });
  assert.deepEqual(taste, { ok: true });
});
