import { accountKey } from '../functions/api/_session.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { resolveUser } from '../functions/api/_session.js';
import {
  MAX_EVENTS_BODY_BYTES,
  MAX_PLAYLISTS_BYTES,
  MAX_TASTE_BYTES,
  RETENTION_MS,
  handleMeRequest,
} from '../functions/api/me/[[path]].js';
import {
  fetchMyEvents,
  getMyPlaylists,
  getMyTaste,
  postMyEvents,
  putMyPlaylists,
  putMyTaste,
} from '../src/services/userDataApi.js';

function playEventKey(userSub, id) {
  return `${userSub}\0${id}`;
}

function createFakeD1() {
  const authSessions = new Map();
  const playEvents = new Map();
  const userSettings = new Map();
  const userPlaylists = new Map();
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

      const key = playEventKey(user_sub, id);
      if (playEvents.has(key)) {
        return { kind: 'run', result: { success: true, meta: { changes: 0 } } };
      }
      playEvents.set(key, {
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

    if (normalized.startsWith('DELETE FROM play_events WHERE user_sub = ? AND created_at < ?')) {
      const [userSub, cutoffRaw] = params;
      const cutoff = Number(cutoffRaw);
      let changes = 0;
      for (const [key, row] of playEvents.entries()) {
        if (row.user_sub === userSub && row.created_at < cutoff) {
          playEvents.delete(key);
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

    if (normalized.startsWith('SELECT playlists_json, updated_at FROM user_playlists WHERE user_sub = ?')) {
      const row = userPlaylists.get(params[0]) || null;
      return { kind: 'first', row: row ? { ...row } : null };
    }

    if (normalized.startsWith('INSERT OR IGNORE INTO user_playlists')) {
      const [user_sub, playlists_json, updated_at] = params;
      if (userPlaylists.has(user_sub)) {
        return { kind: 'run', result: { success: true, meta: { changes: 0 } } };
      }
      userPlaylists.set(user_sub, { user_sub, playlists_json, updated_at });
      return { kind: 'run', result: { success: true, meta: { changes: 1 } } };
    }

    if (normalized.startsWith('UPDATE user_playlists SET playlists_json = ?, updated_at = ? WHERE user_sub = ? AND updated_at = ?')) {
      const [playlists_json, updated_at, user_sub, baseUpdatedAt] = params;
      const existing = userPlaylists.get(user_sub);
      if (!existing || existing.updated_at !== baseUpdatedAt) {
        return { kind: 'run', result: { success: true, meta: { changes: 0 } } };
      }
      userPlaylists.set(user_sub, { user_sub, playlists_json, updated_at });
      return { kind: 'run', result: { success: true, meta: { changes: 1 } } };
    }

    if (normalized.startsWith('INSERT INTO user_playlists')) {
      const [user_sub, playlists_json, now] = params;
      const updated_at = Math.max(now, (userPlaylists.get(user_sub)?.updated_at ?? -1) + 1);
      userPlaylists.set(user_sub, { user_sub, playlists_json, updated_at });
      return { kind: 'first', row: { updated_at } };
    }

    throw new Error(`Unsupported SQL in fake D1: ${normalized}`);
  }

  return {
    authSessions,
    playEvents,
    userSettings,
    userPlaylists,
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
    httpsRequest('/api/me/playlists'),
    httpsRequest('/api/me/playlists', { method: 'PUT', body: { playlists: [] } }),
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
  assert.equal(db.playEvents.get(playEventKey('user-owner', 'ev-owner-1')).user_sub, 'user-owner');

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
      { id: 'e1', songKey: 's1', createdAt: now - 3000 },
      { id: 'e2', songKey: 's2', createdAt: now - 2000 },
    ],
  };

  const firstResp = await handleMeRequest({
    request: httpsRequest('/api/me/events', { method: 'POST', sid: 'sid-1', body: payload }),
    env: { AUTH_DB: db },
    now: () => now,
  });
  assert.equal(firstResp.status, 200);
  assert.deepEqual(await firstResp.json(), { ok: true, accepted: 2, inserted: 2, tooOld: 0 });
  assert.equal(db.getBatchCalls(), 1);

  const repeatResp = await handleMeRequest({
    request: httpsRequest('/api/me/events', {
      method: 'POST',
      sid: 'sid-1',
      body: {
        events: [
          { id: 'e1', songKey: 's1-modified', createdAt: now - 3000 },
          { id: 'e3', songKey: 's3', createdAt: now - 1000 },
        ],
      },
    }),
    env: { AUTH_DB: db },
    now: () => now,
  });
  assert.equal(repeatResp.status, 200);
  assert.deepEqual(await repeatResp.json(), { ok: true, accepted: 2, inserted: 1, tooOld: 0 });
  assert.equal(db.getBatchCalls(), 2);
  assert.equal(db.playEvents.get(playEventKey('u1', 'e1')).song_key, 's1');

  const getResp = await handleMeRequest({
    request: httpsRequest(`/api/me/events?since=${now - 2000}&limit=10`, { sid: 'sid-1' }),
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

test('users u1 and u2 can store events with the same id and each sees only their own', async () => {
  const db = createFakeD1();
  const now = 1_700_000_000_000;
  makeSession(db, { sid: 'sid-1', userSub: 'u1', expiresAt: now + 60_000 });
  makeSession(db, { sid: 'sid-2', userSub: 'u2', expiresAt: now + 60_000 });

  const postU1 = await handleMeRequest({
    request: httpsRequest('/api/me/events', {
      method: 'POST',
      sid: 'sid-1',
      body: { events: [{ id: 'shared-ev-1', songKey: 'u1-song', createdAt: now - 1000 }] },
    }),
    env: { AUTH_DB: db },
    now: () => now,
  });
  assert.equal(postU1.status, 200);
  assert.deepEqual(await postU1.json(), { ok: true, accepted: 1, inserted: 1, tooOld: 0 });

  const postU2 = await handleMeRequest({
    request: httpsRequest('/api/me/events', {
      method: 'POST',
      sid: 'sid-2',
      body: { events: [{ id: 'shared-ev-1', songKey: 'u2-song', createdAt: now }] },
    }),
    env: { AUTH_DB: db },
    now: () => now,
  });
  assert.equal(postU2.status, 200);
  assert.deepEqual(await postU2.json(), { ok: true, accepted: 1, inserted: 1, tooOld: 0 });

  assert.equal(db.playEvents.size, 2);
  assert.equal(db.playEvents.get(playEventKey('u1', 'shared-ev-1')).song_key, 'u1-song');
  assert.equal(db.playEvents.get(playEventKey('u2', 'shared-ev-1')).song_key, 'u2-song');

  const u1EventsResp = await handleMeRequest({
    request: httpsRequest('/api/me/events', { sid: 'sid-1' }),
    env: { AUTH_DB: db },
    now: () => now,
  });
  const u1Events = await u1EventsResp.json();
  assert.deepEqual(u1Events.events.map(e => ({ id: e.id, song_key: e.song_key })), [
    { id: 'shared-ev-1', song_key: 'u1-song' },
  ]);

  const u2EventsResp = await handleMeRequest({
    request: httpsRequest('/api/me/events', { sid: 'sid-2' }),
    env: { AUTH_DB: db },
    now: () => now,
  });
  const u2Events = await u2EventsResp.json();
  assert.deepEqual(u2Events.events.map(e => ({ id: e.id, song_key: e.song_key })), [
    { id: 'shared-ev-1', song_key: 'u2-song' },
  ]);
});

test('older plays come page by page, none twice or left out, also when many share one time', async () => {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('../migrations/0002_user_data.sql', import.meta.url), 'utf8'));
  const sessions = createFakeD1(), now = 1_796_850_000_000;
  makeSession(sessions, { sid: 'sid-1', userSub: 'u1', expiresAt: now + 100000 });
  const db = { ...sessions, prepare: sql => (sql.includes('play_events') ? { bind: (...values) => ({ all: async () => ({ results: sqlite.prepare(sql).all(...values) }) }) } : sessions.prepare(sql)) };
  const insert = sqlite.prepare('INSERT INTO play_events (id, user_sub, created_at) VALUES (?, ?, ?)');
  for (let i = 0; i < 50; i += 1) { insert.run(`Ev-${i}é`, 'u1', now - Math.floor(i / 9) * 1000); insert.run(`other-${i}`, 'u2', now); }
  const get = query => handleMeRequest({ request: httpsRequest(`/api/me/events?${query}`, { sid: 'sid-1' }), env: { AUTH_DB: db }, now: () => now });
  for (const [since, expected] of [[0, 50], [now - 2000, 27]]) {
    const seen = [];
    for (let page = ''; ;) {
      const { events } = await (await get(`since=${since}&limit=7${page}`)).json();
      seen.push(...events.map(event => event.id));
      if (events.length < 7) break;
      page = `&before=${events.at(-1).created_at}&beforeId=${encodeURIComponent(events.at(-1).id)}`;
    }
    assert.deepEqual([seen.length, new Set(seen).size, seen.some(id => id.startsWith('other'))], [expected, expected, false]);
  }
  for (const wrong of ['before=5', 'before=-1&beforeId=a', 'before=x&beforeId=a', `before=5&beforeId=${'a'.repeat(200)}`]) assert.equal((await get(wrong)).status, 400, wrong);
});

test('time-based retention deletes old u1 events while keeping recent u1 and all u2 events in one batch', async () => {
  const db = createFakeD1();
  const now = 1_700_000_000_000;
  const cutoff = now - RETENTION_MS;
  makeSession(db, { sid: 'sid-1', userSub: 'u1', expiresAt: now + 60_000 });

  const seed = (userSub, id, createdAt) => {
    db.playEvents.set(playEventKey(userSub, id), {
      id,
      user_sub: userSub,
      song_key: `${userSub}-${id}`,
      event_type: 'playback-event',
      seconds_played: 10,
      duration_seconds: 100,
      skip_reason: '',
      session_id: 's',
      context_json: null,
      source_surface: 'player',
      created_at: createdAt,
    });
  };

  seed('u1', 'old-1', cutoff - 10_000);
  seed('u1', 'old-2', cutoff - 1);
  seed('u1', 'boundary', cutoff);
  seed('u1', 'recent-1', cutoff + 1);
  seed('u2', 'other-old', 1);
  seed('u2', 'other-recent', now - 1000);

  const resp = await handleMeRequest({
    request: httpsRequest('/api/me/events', {
      method: 'POST',
      sid: 'sid-1',
      body: {
        events: [{ id: 'new-1', songKey: 'new-song', createdAt: now }, { id: 'too-old', songKey: 'old-song', createdAt: cutoff - 1 }, { id: 'just-kept', songKey: 'old-song', createdAt: cutoff }],
      },
    }),
    env: { AUTH_DB: db },
    now: () => now,
  });
  assert.equal(resp.status, 200);
  assert.deepEqual(await resp.json(), { ok: true, accepted: 2, inserted: 2, tooOld: 1 });
  assert.equal(db.getBatchCalls(), 1);

  assert.equal(db.playEvents.has(playEventKey('u1', 'just-kept')), true);
  assert.equal(db.playEvents.has(playEventKey('u1', 'old-1')), false);
  assert.equal(db.playEvents.has(playEventKey('u1', 'old-2')), false);
  assert.equal(db.playEvents.has(playEventKey('u1', 'boundary')), true);
  assert.equal(db.playEvents.has(playEventKey('u1', 'recent-1')), true);
  assert.equal(db.playEvents.has(playEventKey('u1', 'new-1')), true);
  assert.equal(db.playEvents.has(playEventKey('u2', 'other-old')), true);
  assert.equal(db.playEvents.has(playEventKey('u2', 'other-recent')), true);
});

test('userDataApi client sends same-origin credentials', async () => {
  const seen = [];
  const mockOkFetch = async (url, init) => {
    seen.push({ url, init });
    if (url.endsWith('/api/me/taste') && init.method === 'GET') {
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.endsWith('/api/me/playlists') && init.method === 'GET') {
      return new Response(JSON.stringify({ playlists: [{ playlistKey: 'liked-songs', songKeys: ['s1'] }], updatedAt: 1234 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.endsWith('/api/me/playlists') && init.method === 'PUT') {
      return new Response(JSON.stringify({ ok: true, updatedAt: 5678 }), {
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

  const events = await fetchMyEvents({ since: 500, limit: 25 }, { fetchImpl: mockOkFetch, baseUrl: '/sub/' });
  assert.deepEqual(events, [{ id: 'e1' }]);
  assert.equal(seen[0].url, '/sub/api/me/events?since=500&limit=25');
  assert.equal(seen[0].init.credentials, 'same-origin');

  await postMyEvents([{ id: 'e2' }], { fetchImpl: mockOkFetch, baseUrl: '/sub/' });
  assert.equal(seen[1].init.method, 'POST');
  assert.equal(seen[1].init.credentials, 'same-origin');

  await putMyTaste({ top: 'jazz' }, { fetchImpl: mockOkFetch, baseUrl: '/sub/' });
  assert.equal(seen[2].init.method, 'PUT');
  assert.equal(seen[2].init.credentials, 'same-origin');

  const taste = await getMyTaste({ fetchImpl: mockOkFetch, baseUrl: '/sub/' });
  assert.deepEqual(taste, { ok: true });

  const playlistRes = await getMyPlaylists({ fetchImpl: mockOkFetch, baseUrl: '/sub/' });
  assert.deepEqual(playlistRes, {
    playlists: [{ playlistKey: 'liked-songs', songKeys: ['s1'] }],
    updatedAt: 1234,
  });
  assert.equal(seen[4].url, '/sub/api/me/playlists');
  assert.equal(seen[4].init.credentials, 'same-origin');

  const putNoBase = await putMyPlaylists([{ playlistKey: 'p1', songKeys: ['a'] }], undefined, {
    fetchImpl: mockOkFetch,
    baseUrl: '/sub/',
  });
  assert.deepEqual(putNoBase, { ok: true, updatedAt: 5678 });
  assert.deepEqual(JSON.parse(seen[5].init.body), {
    playlists: [{ playlistKey: 'p1', songKeys: ['a'] }],
  });
  assert.equal(seen[5].init.credentials, 'same-origin');

  await putMyPlaylists([{ playlistKey: 'p1', songKeys: ['a', 'b'] }], 5678, {
    fetchImpl: mockOkFetch,
    baseUrl: '/sub/',
  });
  assert.deepEqual(JSON.parse(seen[6].init.body), {
    playlists: [{ playlistKey: 'p1', songKeys: ['a', 'b'] }],
    baseUpdatedAt: 5678,
  });

  await assert.rejects(() => putMyPlaylists({ notAnArray: true }), TypeError);
});

test('playlists GET/PUT isolation, validation, 413 size limit, and 409 optimistic concurrency', async () => {
  const db = createFakeD1();
  let currentNow = 1_700_000_000_000;
  makeSession(db, { sid: 'sid-owner', userSub: 'user-owner', expiresAt: currentNow + 600_000 });
  makeSession(db, { sid: 'sid-brother', userSub: 'user-brother', expiresAt: currentNow + 600_000 });

  // Foreign Origin is rejected on /api/me/playlists
  const foreignResp = await handleMeRequest({
    request: httpsRequest('/api/me/playlists', { sid: 'sid-owner', origin: 'https://evil.example' }),
    env: { AUTH_DB: db },
    now: () => currentNow,
  });
  assert.equal(foreignResp.status, 403);
  assert.equal(foreignResp.headers.get('Access-Control-Allow-Origin'), null);

  // Empty GET returns empty list and null updatedAt
  const emptyOwner = await handleMeRequest({
    request: httpsRequest('/api/me/playlists', { sid: 'sid-owner' }),
    env: { AUTH_DB: db },
    now: () => currentNow,
  });
  assert.equal(emptyOwner.status, 200);
  assert.deepEqual(await emptyOwner.json(), { playlists: [], updatedAt: null });

  // Non-array playlists rejected with 400
  const badBody = await handleMeRequest({
    request: httpsRequest('/api/me/playlists', {
      method: 'PUT',
      sid: 'sid-owner',
      body: { playlists: { liked: ['s1'] } },
    }),
    env: { AUTH_DB: db },
    now: () => currentNow,
  });
  assert.equal(badBody.status, 400);

  // Stale numeric baseUpdatedAt when no row exists returns 409 with empty current value
  const conflictMissing = await handleMeRequest({
    request: httpsRequest('/api/me/playlists', {
      method: 'PUT',
      sid: 'sid-owner',
      body: { playlists: [{ playlistKey: 'liked-songs', name: 'Liked Songs', songKeys: ['s1'] }], baseUpdatedAt: 12345 },
    }),
    env: { AUTH_DB: db },
    now: () => currentNow,
  });
  assert.equal(conflictMissing.status, 409);
  assert.deepEqual(await conflictMissing.json(), {
    error: 'conflict',
    message: 'Playlists have changed on the server.',
    playlists: [],
    updatedAt: null,
  });

  // Initial PUT with baseUpdatedAt: null succeeds
  const ownerPlaylists = [{ playlistKey: 'liked-songs', name: 'Liked Songs', songKeys: ['artist::song-1'] }];
  const createOwner = await handleMeRequest({
    request: httpsRequest('/api/me/playlists', {
      method: 'PUT',
      sid: 'sid-owner',
      body: { playlists: ownerPlaylists, baseUpdatedAt: null },
    }),
    env: { AUTH_DB: db },
    now: () => currentNow,
  });
  assert.equal(createOwner.status, 200);
  assert.deepEqual(await createOwner.json(), { ok: true, updatedAt: currentNow });

  // Brother still sees empty playlists and can save his own independently
  const emptyBrother = await handleMeRequest({
    request: httpsRequest('/api/me/playlists', { sid: 'sid-brother' }),
    env: { AUTH_DB: db },
    now: () => currentNow,
  });
  assert.deepEqual(await emptyBrother.json(), { playlists: [], updatedAt: null });

  const brotherPlaylists = [{ playlistKey: 'liked-songs', name: 'Liked Songs', songKeys: ['artist::brother-song'] }];
  currentNow += 1000;
  const saveBrother = await handleMeRequest({
    request: httpsRequest('/api/me/playlists', {
      method: 'PUT',
      sid: 'sid-brother',
      body: { playlists: brotherPlaylists },
    }),
    env: { AUTH_DB: db },
    now: () => currentNow,
  });
  assert.equal(saveBrother.status, 200);

  const getOwner = await handleMeRequest({
    request: httpsRequest('/api/me/playlists', { sid: 'sid-owner' }),
    env: { AUTH_DB: db },
    now: () => currentNow,
  });
  assert.deepEqual(await getOwner.json(), { playlists: ownerPlaylists, updatedAt: 1_700_000_000_000 });

  const getBrother = await handleMeRequest({
    request: httpsRequest('/api/me/playlists', { sid: 'sid-brother' }),
    env: { AUTH_DB: db },
    now: () => currentNow,
  });
  assert.deepEqual(await getBrother.json(), { playlists: brotherPlaylists, updatedAt: 1_700_000_001_000 });

  // Stale baseUpdatedAt (including null when row exists) returns 409 with current owner value
  currentNow += 1000;
  const conflictNull = await handleMeRequest({
    request: httpsRequest('/api/me/playlists', {
      method: 'PUT',
      sid: 'sid-owner',
      body: { playlists: [], baseUpdatedAt: null },
    }),
    env: { AUTH_DB: db },
    now: () => currentNow,
  });
  assert.equal(conflictNull.status, 409);
  const conflictNullJson = await conflictNull.json();
  assert.equal(conflictNullJson.error, 'conflict');
  assert.deepEqual(conflictNullJson.playlists, ownerPlaylists);
  assert.equal(conflictNullJson.updatedAt, 1_700_000_000_000);

  const conflictStale = await handleMeRequest({
    request: httpsRequest('/api/me/playlists', {
      method: 'PUT',
      sid: 'sid-owner',
      body: { playlists: [], baseUpdatedAt: 1_699_999_999_999 },
    }),
    env: { AUTH_DB: db },
    now: () => currentNow,
  });
  assert.equal(conflictStale.status, 409);
  assert.deepEqual((await conflictStale.json()).playlists, ownerPlaylists);

  // Matching baseUpdatedAt succeeds
  const updatedOwnerPlaylists = [
    ...ownerPlaylists,
    { playlistKey: 'road-trip', name: 'Road Trip', songKeys: ['artist::song-2'] },
  ];
  const updateOwner = await handleMeRequest({
    request: httpsRequest('/api/me/playlists', {
      method: 'PUT',
      sid: 'sid-owner',
      body: { playlists: updatedOwnerPlaylists, baseUpdatedAt: 1_700_000_000_000 },
    }),
    env: { AUTH_DB: db },
    now: () => currentNow,
  });
  assert.equal(updateOwner.status, 200);
  assert.deepEqual(await updateOwner.json(), { ok: true, updatedAt: currentNow });

  // Oversized playlists payload (> 1 MB serialized) returns 413 without clobbering stored data
  const bigPlaylists = JSON.stringify({
    playlists: [{ playlistKey: 'huge', name: 'Huge', songKeys: ['a'.repeat(MAX_PLAYLISTS_BYTES)] }],
  });
  const bigResp = await handleMeRequest({
    request: httpsRequest('/api/me/playlists', { method: 'PUT', sid: 'sid-owner', body: bigPlaylists }),
    env: { AUTH_DB: db },
    now: () => currentNow,
  });
  assert.equal(bigResp.status, 413);

  const verifyOwner = await handleMeRequest({
    request: httpsRequest('/api/me/playlists', { sid: 'sid-owner' }),
    env: { AUTH_DB: db },
    now: () => currentNow,
  });
  assert.deepEqual((await verifyOwner.json()).playlists, updatedOwnerPlaylists);
});

test('playlists saved twice in the same millisecond, or after the clock went back, still get a newer revision', async () => {
  const db = createFakeD1();
  makeSession(db, { sid: 's', userSub: 'u', expiresAt: 9e15 });
  const put = async (body, now) => {
    const response = await handleMeRequest({ request: httpsRequest('/api/me/playlists', { method: 'PUT', sid: 's', body }), env: { AUTH_DB: db }, now: () => now });
    return { status: response.status, ...(await response.json()) };
  };
  const first = await put({ playlists: [], baseUpdatedAt: null }, 1000);
  const second = await put({ playlists: [{ playlistKey: 'a', name: 'A', songKeys: [] }], baseUpdatedAt: first.updatedAt }, 1000);
  assert.equal(second.updatedAt, 1001);
  assert.equal((await put({ playlists: [], baseUpdatedAt: first.updatedAt }, 1000)).status, 409, 'the other device was behind');
  const third = await put({ playlists: [], baseUpdatedAt: second.updatedAt }, 500);
  assert.equal(third.updatedAt, 1002);
  assert.equal((await put({ playlists: [] }, 700)).updatedAt, 1003);
});

test('a page showing one account is refused once another is signed in', async () => {
  const db = createFakeD1();
  makeSession(db, { sid: 's', userSub: 'u2', expiresAt: 9e15 });
  const ask = async account => {
    const request = httpsRequest('/api/me/playlists', { sid: 's' });
    if (account) request.headers.set('X-Sisic-Account', account);
    return (await handleMeRequest({ request, env: { AUTH_DB: db }, now: () => 1 })).status;
  };
  assert.deepEqual([await ask(''), await ask(await accountKey('u2')), await ask(await accountKey('u1'))], [200, 200, 401]);
});

test('a playlist that is not one is refused, and one saved earlier does not break the others', async () => {
  const db = createFakeD1();
  makeSession(db, { sid: 's', userSub: 'u', expiresAt: 9e15 });
  const good = { playlistKey: 'a', name: 'A', songKeys: ['x::y'] };
  const ask = async (method, body) => {
    const response = await handleMeRequest({ request: httpsRequest('/api/me/playlists', { method, sid: 's', ...(body && { body }) }), env: { AUTH_DB: db }, now: () => 1000 });
    return { status: response.status, ...(await response.json()) };
  };
  for (const bad of [null, 1, 'a', [], {}, { ...good, songKeys: null }, { ...good, songKeys: 'x::y' }, { ...good, songKeys: ['x::y', 3] }, { ...good, playlistKey: '' }, { ...good, name: undefined }]) {
    const answer = await ask('PUT', { playlists: [good, bad], baseUpdatedAt: null });
    assert.deepEqual([answer.status, answer.error], [400, 'invalid_body'], JSON.stringify(bad));
  }
  assert.deepEqual((await ask('GET')).playlists, []);
  assert.equal((await ask('PUT', { playlists: [good], baseUpdatedAt: null })).status, 200);
});
