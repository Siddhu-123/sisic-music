import { accountKey, resolveUser } from '../_session.js';

const encoder = new TextEncoder();

export const MAX_EVENTS_PER_BATCH = 200;
export const MAX_EVENTS_LIMIT = 2000;
export const RETENTION_MS = 730 * 24 * 60 * 60 * 1000;
export const MAX_EVENTS_BODY_BYTES = 512 * 1024;
export const MAX_TASTE_BYTES = 256 * 1024;
export const MAX_PLAYLISTS_BYTES = 1024 * 1024;

const MAX_EVENT_DURATION_SECONDS = 7 * 24 * 60 * 60;
const FIELD_LIMITS = {
  id: 128,
  songKey: 512,
  eventType: 64,
  skipReason: 256,
  sessionId: 128,
  sourceSurface: 64,
  contextJson: 4096,
};

const SECURITY_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
  'X-Frame-Options': 'DENY',
};

const INSERT_EVENT_SQL = `INSERT OR IGNORE INTO play_events (
  id, user_sub, song_key, event_type, seconds_played, duration_seconds,
  skip_reason, session_id, context_json, source_surface, created_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

const PRUNE_EVENTS_SQL = 'DELETE FROM play_events WHERE user_sub = ? AND created_at < ?';

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      ...SECURITY_HEADERS,
    },
  });
}

function rawJsonResponse(jsonText, status = 200) {
  return new Response(jsonText, {
    status,
    headers: {
      'Content-Type': 'application/json',
      ...SECURITY_HEADERS,
    },
  });
}

function resolveResource(pathname) {
  const normalized = String(pathname || '').replace(/\/+$/, '');
  const match = normalized.match(/\/api\/me\/([^/]+)$/);
  return match ? match[1] : '';
}

async function readBoundedText(request, maxBytes) {
  const contentLength = Number(request.headers.get('Content-Length'));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    return { error: 'payload_too_large' };
  }
  const text = await request.text();
  if (text.length > maxBytes || encoder.encode(text).byteLength > maxBytes) {
    return { error: 'payload_too_large' };
  }
  return { text };
}

function parseCreatedAtMs(value, fallbackMs) {
  if (value === undefined || value === null || value === '') return fallbackMs;
  if (typeof value === 'number') {
    return Number.isFinite(value) && value >= 0 ? Math.trunc(value) : null;
  }
  if (typeof value === 'string') {
    if (/^\d+$/.test(value)) {
      const num = Number(value);
      return Number.isSafeInteger(num) ? num : null;
    }
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) && parsed >= 0 ? Math.trunc(parsed) : null;
  }
  return null;
}

function validateStringField(value, fallback, maxLen, { required = false } = {}) {
  if (value === undefined || value === null || (value === '' && !required)) {
    return required ? null : fallback;
  }
  if (typeof value !== 'string') return null;
  if (required && value.length === 0) return null;
  if (value.length > maxLen) return null;
  return value;
}

function validateNonNegNumber(value, fallback) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > MAX_EVENT_DURATION_SECONDS) {
    return null;
  }
  return value;
}

function validateContextJson(event) {
  if (event.context_json !== undefined) {
    if (event.context_json === null) return { ok: true, value: null };
    if (typeof event.context_json !== 'string' || event.context_json.length > FIELD_LIMITS.contextJson) {
      return { ok: false };
    }
    return { ok: true, value: event.context_json };
  }
  if (event.context !== undefined) {
    if (event.context === null) return { ok: true, value: null };
    if (typeof event.context !== 'object' || Array.isArray(event.context)) {
      return { ok: false };
    }
    const serialized = JSON.stringify(event.context);
    if (serialized.length > FIELD_LIMITS.contextJson) {
      return { ok: false };
    }
    return { ok: true, value: serialized };
  }
  return { ok: true, value: null };
}

function normalizeEvent(raw, fallbackMs) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: 'Each event must be an object.' };
  }

  const id = validateStringField(raw.id, '', FIELD_LIMITS.id, { required: true });
  if (id === null) return { error: 'Event id must be a non-empty string up to 128 chars.' };

  const songKey = validateStringField(raw.songKey ?? raw.song_key, '', FIELD_LIMITS.songKey);
  if (songKey === null) return { error: 'Invalid songKey.' };

  const eventType = validateStringField(raw.eventType ?? raw.event_type, 'playback-event', FIELD_LIMITS.eventType);
  if (eventType === null) return { error: 'Invalid eventType.' };

  const secondsPlayed = validateNonNegNumber(
    raw.secondsPlayed ?? raw.seconds_played ?? raw.positionSeconds,
    0,
  );
  if (secondsPlayed === null) return { error: 'Invalid secondsPlayed.' };

  const durationSeconds = validateNonNegNumber(raw.durationSeconds ?? raw.duration_seconds, 0);
  if (durationSeconds === null) return { error: 'Invalid durationSeconds.' };

  const skipReason = validateStringField(raw.skipReason ?? raw.skip_reason, '', FIELD_LIMITS.skipReason);
  if (skipReason === null) return { error: 'Invalid skipReason.' };

  const sessionId = validateStringField(raw.sessionId ?? raw.session_id, '', FIELD_LIMITS.sessionId);
  if (sessionId === null) return { error: 'Invalid sessionId.' };

  const sourceSurface = validateStringField(
    raw.sourceSurface ?? raw.source_surface ?? raw.source,
    'player',
    FIELD_LIMITS.sourceSurface,
  );
  if (sourceSurface === null) return { error: 'Invalid sourceSurface.' };

  const ctx = validateContextJson(raw);
  if (!ctx.ok) return { error: 'Invalid context.' };

  const createdAt = parseCreatedAtMs(raw.createdAt ?? raw.created_at, fallbackMs);
  if (createdAt === null) return { error: 'Invalid createdAt.' };

  return {
    event: {
      id,
      song_key: songKey,
      event_type: eventType,
      seconds_played: secondsPlayed,
      duration_seconds: durationSeconds,
      skip_reason: skipReason,
      session_id: sessionId,
      context_json: ctx.value,
      source_surface: sourceSurface,
      created_at: createdAt,
    },
  };
}

async function handleGetEvents(url, env, user) {
  const sinceRaw = url.searchParams.get('since');
  let since = null;
  if (sinceRaw !== null && sinceRaw !== '') {
    if (!/^\d+$/.test(sinceRaw)) {
      return jsonResponse({ error: 'invalid_query', message: 'since must be a non-negative integer.' }, 400);
    }
    const parsed = Number(sinceRaw);
    if (!Number.isSafeInteger(parsed)) {
      return jsonResponse({ error: 'invalid_query', message: 'since must be a non-negative integer.' }, 400);
    }
    since = parsed;
  }

  const limitRaw = url.searchParams.get('limit');
  let limit = MAX_EVENTS_LIMIT;
  if (limitRaw !== null && limitRaw !== '') {
    if (!/^\d+$/.test(limitRaw)) {
      return jsonResponse({ error: 'invalid_query', message: 'limit must be a positive integer.' }, 400);
    }
    const parsed = Number(limitRaw);
    if (!Number.isSafeInteger(parsed) || parsed < 1) {
      return jsonResponse({ error: 'invalid_query', message: 'limit must be a positive integer.' }, 400);
    }
    limit = Math.min(parsed, MAX_EVENTS_LIMIT);
  }

  // The next page: what comes after the last row of the one before. Its id counts, as plays can share a time.
  const beforeRaw = url.searchParams.get('before'), beforeId = url.searchParams.get('beforeId') || '';
  const before = beforeRaw === null || beforeRaw === '' ? null : Number(beforeRaw);
  if (before !== null && (!/^\d+$/.test(beforeRaw) || !Number.isSafeInteger(before) || !beforeId || beforeId.length > FIELD_LIMITS.id)) {
    return jsonResponse({ error: 'invalid_query', message: 'before must be a non-negative integer and come with beforeId.' }, 400);
  }

  const stmt = env.AUTH_DB.prepare(
    `SELECT id, song_key, event_type, seconds_played, duration_seconds, skip_reason, session_id, context_json, source_surface, created_at
     FROM play_events
     WHERE user_sub = ?${since === null ? '' : ' AND created_at >= ?'}${before === null ? '' : ' AND created_at <= ? AND (created_at < ? OR id < ?)'}
     ORDER BY created_at DESC, id DESC
     LIMIT ?`
  ).bind(user.userSub, ...(since === null ? [] : [since]), ...(before === null ? [] : [before, before, beforeId]), limit);

  const result = await stmt.all();
  return jsonResponse({ events: result?.results || [] }, 200);
}

async function handlePostEvents(request, env, user, currentNow) {
  const bodyRead = await readBoundedText(request, MAX_EVENTS_BODY_BYTES);
  if (bodyRead.error === 'payload_too_large') {
    return jsonResponse({ error: 'payload_too_large', message: 'Request body exceeds 512 KB limit.' }, 413);
  }

  let body;
  try {
    body = JSON.parse(bodyRead.text);
  } catch {
    return jsonResponse({ error: 'invalid_json', message: 'Request body must be valid JSON.' }, 400);
  }

  if (!body || typeof body !== 'object' || Array.isArray(body) || !Array.isArray(body.events)) {
    return jsonResponse({ error: 'invalid_body', message: 'Body must be { events: [...] }.' }, 400);
  }

  if (body.events.length > MAX_EVENTS_PER_BATCH) {
    return jsonResponse({ error: 'too_many_events', message: `Maximum ${MAX_EVENTS_PER_BATCH} events per call.` }, 400);
  }

  if (body.events.length === 0) {
    return jsonResponse({ ok: true, accepted: 0, inserted: 0 }, 200);
  }

  const normalized = [];
  for (let i = 0; i < body.events.length; i++) {
    const res = normalizeEvent(body.events[i], currentNow);
    if (res.error) {
      return jsonResponse({ error: 'invalid_event', message: `Event at index ${i}: ${res.error}` }, 400);
    }
    normalized.push(res.event);
  }

  // Too old to be kept: said in the answer, not stored and thrown away again under the name of "inserted".
  const kept = normalized.filter(ev => ev.created_at >= currentNow - RETENTION_MS);
  const statements = kept.map(ev =>
    env.AUTH_DB.prepare(INSERT_EVENT_SQL).bind(
      ev.id,
      user.userSub,
      ev.song_key,
      ev.event_type,
      ev.seconds_played,
      ev.duration_seconds,
      ev.skip_reason,
      ev.session_id,
      ev.context_json,
      ev.source_surface,
      ev.created_at,
    )
  );

  statements.push(
    env.AUTH_DB.prepare(PRUNE_EVENTS_SQL).bind(user.userSub, currentNow - RETENTION_MS)
  );

  const results = await env.AUTH_DB.batch(statements);
  let inserted = 0;
  for (let i = 0; i < kept.length; i++) {
    inserted += Number(results?.[i]?.meta?.changes || 0);
  }

  return jsonResponse({ ok: true, accepted: kept.length, inserted, tooOld: normalized.length - kept.length }, 200);
}

async function handleGetTaste(env, user) {
  const row = await env.AUTH_DB.prepare(
    'SELECT taste_json, updated_at FROM user_settings WHERE user_sub = ?'
  ).bind(user.userSub).first();

  if (!row || !row.taste_json) {
    return rawJsonResponse('null', 200);
  }
  return rawJsonResponse(row.taste_json, 200);
}

async function handlePutTaste(request, env, user, currentNow) {
  const bodyRead = await readBoundedText(request, MAX_TASTE_BYTES);
  if (bodyRead.error === 'payload_too_large') {
    return jsonResponse({ error: 'payload_too_large', message: 'Taste payload exceeds 256 KB limit.' }, 413);
  }

  let parsed;
  try {
    parsed = JSON.parse(bodyRead.text);
  } catch {
    return jsonResponse({ error: 'invalid_json', message: 'Request body must be valid JSON.' }, 400);
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return jsonResponse({ error: 'invalid_body', message: 'Taste payload must be a JSON object.' }, 400);
  }

  const canonical = JSON.stringify(parsed);
  if (encoder.encode(canonical).byteLength > MAX_TASTE_BYTES) {
    return jsonResponse({ error: 'payload_too_large', message: 'Taste payload exceeds 256 KB limit.' }, 413);
  }

  await env.AUTH_DB.prepare(
    `INSERT INTO user_settings (user_sub, taste_json, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(user_sub) DO UPDATE SET
       taste_json = excluded.taste_json,
       updated_at = excluded.updated_at`
  ).bind(user.userSub, canonical, currentNow).run();

  return jsonResponse({ ok: true, updated_at: currentNow }, 200);
}

const isPlaylist = row => Boolean(row) && typeof row === 'object' && !Array.isArray(row)
  && typeof row.playlistKey === 'string' && row.playlistKey !== '' && typeof row.name === 'string'
  && Array.isArray(row.songKeys) && row.songKeys.every(key => typeof key === 'string');

function parseStoredPlaylists(playlistsJson) {
  if (!playlistsJson) return [];
  try {
    const parsed = JSON.parse(playlistsJson);
    return Array.isArray(parsed) ? parsed.filter(isPlaylist) : []; // saved before rows were checked
  } catch {
    return [];
  }
}

async function conflictPlaylistsResponse(env, user) {
  const current = await env.AUTH_DB.prepare(
    'SELECT playlists_json, updated_at FROM user_playlists WHERE user_sub = ?'
  ).bind(user.userSub).first();
  return jsonResponse({
    error: 'conflict',
    message: 'Playlists have changed on the server.',
    playlists: current ? parseStoredPlaylists(current.playlists_json) : [],
    updatedAt: current ? Number(current.updated_at) : null,
  }, 409);
}

async function handleGetPlaylists(env, user) {
  const row = await env.AUTH_DB.prepare(
    'SELECT playlists_json, updated_at FROM user_playlists WHERE user_sub = ?'
  ).bind(user.userSub).first();

  if (!row) {
    return jsonResponse({ playlists: [], updatedAt: null }, 200);
  }

  return jsonResponse({
    playlists: parseStoredPlaylists(row.playlists_json),
    updatedAt: Number(row.updated_at),
  }, 200);
}

async function handlePutPlaylists(request, env, user, currentNow) {
  const bodyRead = await readBoundedText(request, MAX_PLAYLISTS_BYTES + 4096);
  if (bodyRead.error === 'payload_too_large') {
    return jsonResponse({ error: 'payload_too_large', message: 'Playlists payload exceeds 1 MB limit.' }, 413);
  }

  let body;
  try {
    body = JSON.parse(bodyRead.text);
  } catch {
    return jsonResponse({ error: 'invalid_json', message: 'Request body must be valid JSON.' }, 400);
  }

  if (!body || typeof body !== 'object' || Array.isArray(body) || !Array.isArray(body.playlists)) {
    return jsonResponse({ error: 'invalid_body', message: 'Body must be { playlists: [...] }.' }, 400);
  }

  if (!body.playlists.every(isPlaylist)) {
    return jsonResponse({ error: 'invalid_body', message: 'Each playlist needs playlistKey, name and songKeys, a list of text.' }, 400);
  }

  const hasBaseUpdatedAt = Object.prototype.hasOwnProperty.call(body, 'baseUpdatedAt') && body.baseUpdatedAt !== undefined;
  let baseUpdatedAt;
  if (hasBaseUpdatedAt) {
    if (
      body.baseUpdatedAt !== null
      && (typeof body.baseUpdatedAt !== 'number' || !Number.isSafeInteger(body.baseUpdatedAt) || body.baseUpdatedAt < 0)
    ) {
      return jsonResponse({ error: 'invalid_body', message: 'baseUpdatedAt must be null or a non-negative integer.' }, 400);
    }
    baseUpdatedAt = body.baseUpdatedAt;
  }

  const canonical = JSON.stringify(body.playlists);
  if (encoder.encode(canonical).byteLength > MAX_PLAYLISTS_BYTES) {
    return jsonResponse({ error: 'payload_too_large', message: 'Playlists payload exceeds 1 MB limit.' }, 413);
  }

  if (hasBaseUpdatedAt) {
    // Always newer than the one it replaces: two writes in the same millisecond, or a clock set back, must still differ.
    const revision = baseUpdatedAt === null ? currentNow : Math.max(currentNow, baseUpdatedAt + 1);
    const writeResult = baseUpdatedAt === null
      ? await env.AUTH_DB.prepare(
        `INSERT OR IGNORE INTO user_playlists (user_sub, playlists_json, updated_at)
         VALUES (?, ?, ?)`
      ).bind(user.userSub, canonical, currentNow).run()
      : await env.AUTH_DB.prepare(
        `UPDATE user_playlists
         SET playlists_json = ?, updated_at = ?
         WHERE user_sub = ? AND updated_at = ?`
      ).bind(canonical, revision, user.userSub, baseUpdatedAt).run();

    if (Number(writeResult?.meta?.changes || 0) === 0) {
      return conflictPlaylistsResponse(env, user);
    }
    return jsonResponse({ ok: true, updatedAt: revision }, 200);
  }

  const saved = await env.AUTH_DB.prepare(
    `INSERT INTO user_playlists (user_sub, playlists_json, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(user_sub) DO UPDATE SET
       playlists_json = excluded.playlists_json,
       updated_at = MAX(excluded.updated_at, user_playlists.updated_at + 1)
     RETURNING updated_at`
  ).bind(user.userSub, canonical, currentNow).first();

  return jsonResponse({ ok: true, updatedAt: Number(saved.updated_at) }, 200);
}

export async function handleMeRequest({ request, env, now = () => Date.now() }) {
  const url = new URL(request.url);
  const origin = request.headers.get('Origin');
  if (origin !== null && origin !== url.origin) {
    return jsonResponse({ error: 'forbidden_origin', message: 'Cross-origin requests are not allowed.' }, 403);
  }

  if (request.method === 'OPTIONS') {
    return jsonResponse({ error: 'method_not_allowed', message: 'Method not allowed.' }, 405);
  }

  if (!env?.AUTH_DB) {
    return jsonResponse({ error: 'db_unconfigured', message: 'AUTH_DB binding missing.' }, 503);
  }

  const currentNow = now();
  const user = await resolveUser(request, env, currentNow);
  if (!user) {
    return jsonResponse({ error: 'unauthorized', message: 'Valid session required.' }, 401);
  }
  // A page still showing one person's data must not read or write another's after a sign-in in the next tab.
  const shown = request.headers.get('X-Sisic-Account');
  if (shown && shown !== await accountKey(user.userSub)) {
    return jsonResponse({ error: 'account_changed', message: 'Another account is signed in.' }, 401);
  }

  const resource = resolveResource(url.pathname);
  if (resource === 'events') {
    if (request.method === 'GET') return handleGetEvents(url, env, user);
    if (request.method === 'POST') return handlePostEvents(request, env, user, currentNow);
    return jsonResponse({ error: 'method_not_allowed', message: 'Method not allowed.' }, 405);
  }

  if (resource === 'taste') {
    if (request.method === 'GET') return handleGetTaste(env, user);
    if (request.method === 'PUT') return handlePutTaste(request, env, user, currentNow);
    return jsonResponse({ error: 'method_not_allowed', message: 'Method not allowed.' }, 405);
  }

  if (resource === 'playlists') {
    if (request.method === 'GET') return handleGetPlaylists(env, user);
    if (request.method === 'PUT') return handlePutPlaylists(request, env, user, currentNow);
    return jsonResponse({ error: 'method_not_allowed', message: 'Method not allowed.' }, 405);
  }

  return jsonResponse({ error: 'not_found', message: 'Unknown user data endpoint.' }, 404);
}

export function onRequest(context) {
  return handleMeRequest({ request: context.request, env: context.env });
}
