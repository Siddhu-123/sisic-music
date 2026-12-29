import { currentAccount } from './accountStore.js';

// The server refuses when the account signed in is no longer the one this page shows.
const accountHeader = () => (currentAccount() ? { 'X-Sisic-Account': currentAccount() } : {});

/**
 * Plays and playlists belong to one person and go to their own account. Only a build that says so keeps them in the
 * Drive files, which others may share: what a server answers (404, a page instead of data, nothing) never decides it.
 */
export const isUserDataInDrive = () => (import.meta.env?.VITE_USER_DATA_IN_DRIVE || globalThis.process?.env?.VITE_USER_DATA_IN_DRIVE) === '1';

function resolveMeUrl(endpoint, baseUrl = import.meta.env?.BASE_URL || '/') {
  const cleanEndpoint = String(endpoint || '').replace(/^\/+/, '');
  const rawBase = String(baseUrl || '/');
  const normalizedBase = rawBase.endsWith('/') ? rawBase : `${rawBase}/`;
  const relativePath = `api/me/${cleanEndpoint}`;

  if (typeof window !== 'undefined' && window.location?.href) {
    return new URL(relativePath, new URL(normalizedBase, window.location.href)).toString();
  }
  if (normalizedBase === './') {
    return `/${relativePath}`;
  }
  return `${normalizedBase}${relativePath}`;
}

async function parseJsonOrThrow(response, label) {
  if (!response.ok) {
    const err = new Error(`${label} failed with status ${response.status}`);
    err.status = response.status;
    throw err;
  }
  return response.json();
}

/** The newest first. The page after one that ended with `last` has `before: last.created_at, beforeId: last.id`. */
export async function fetchMyEvents({ since, limit, before, beforeId } = {}, { fetchImpl = globalThis.fetch, baseUrl } = {}) {
  const params = new URLSearchParams();
  if (since !== undefined && since !== null && since !== '') {
    params.set('since', String(since));
  }
  if (limit !== undefined && limit !== null && limit !== '') {
    params.set('limit', String(limit));
  }
  if (before !== undefined) {
    params.set('before', String(before));
    params.set('beforeId', beforeId);
  }
  const query = params.toString();
  const baseTarget = resolveMeUrl('events', baseUrl);
  const url = query ? `${baseTarget}?${query}` : baseTarget;

  const response = await fetchImpl(url, {
    method: 'GET',
    credentials: 'same-origin',
    headers: accountHeader(),
  });
  const data = await parseJsonOrThrow(response, 'fetchMyEvents');
  return Array.isArray(data?.events) ? data.events : [];
}

export async function postMyEvents(events = [], { fetchImpl = globalThis.fetch, baseUrl } = {}) {
  if (!Array.isArray(events)) {
    throw new TypeError('events must be an array.');
  }
  if (events.length === 0) {
    return { ok: true, accepted: 0, inserted: 0 };
  }
  const response = await fetchImpl(resolveMeUrl('events', baseUrl), {
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      'Content-Type': 'application/json',
      ...accountHeader(),
    },
    body: JSON.stringify({ events }),
  });
  return parseJsonOrThrow(response, 'postMyEvents');
}

export async function getMyTaste({ fetchImpl = globalThis.fetch, baseUrl } = {}) {
  const response = await fetchImpl(resolveMeUrl('taste', baseUrl), {
    method: 'GET',
    credentials: 'same-origin',
    headers: accountHeader(),
  });
  return parseJsonOrThrow(response, 'getMyTaste');
}

export async function putMyTaste(obj, { fetchImpl = globalThis.fetch, baseUrl } = {}) {
  const response = await fetchImpl(resolveMeUrl('taste', baseUrl), {
    method: 'PUT',
    credentials: 'same-origin',
    headers: {
      'Content-Type': 'application/json',
      ...accountHeader(),
    },
    body: JSON.stringify(obj ?? {}),
  });
  return parseJsonOrThrow(response, 'putMyTaste');
}

export async function getMyPlaylists({ fetchImpl = globalThis.fetch, baseUrl } = {}) {
  const response = await fetchImpl(resolveMeUrl('playlists', baseUrl), {
    method: 'GET',
    credentials: 'same-origin',
    headers: accountHeader(),
  });
  const data = await parseJsonOrThrow(response, 'getMyPlaylists');
  return {
    playlists: Array.isArray(data?.playlists) ? data.playlists : [],
    updatedAt: data?.updatedAt ?? null,
  };
}

export async function putMyPlaylists(playlists = [], baseUpdatedAt, { fetchImpl = globalThis.fetch, baseUrl } = {}) {
  if (!Array.isArray(playlists)) {
    throw new TypeError('playlists must be an array.');
  }
  const payload = baseUpdatedAt === undefined ? { playlists } : { playlists, baseUpdatedAt };
  const response = await fetchImpl(resolveMeUrl('playlists', baseUrl), {
    method: 'PUT',
    credentials: 'same-origin',
    headers: {
      'Content-Type': 'application/json',
      ...accountHeader(),
    },
    body: JSON.stringify(payload),
  });
  return parseJsonOrThrow(response, 'putMyPlaylists');
}
