// Once the account's own data has answered here, a bad moment (offline, a server error) must not send plays and
// playlists to the shared Drive files instead: they wait and are tried again.
const ANSWERED_KEY = 'sisic_user_data_answered';
const hasAnswered = () => { try { return globalThis.localStorage?.getItem(ANSWERED_KEY) === '1'; } catch { return false; } };
const rememberAnswer = () => { try { globalThis.localStorage?.setItem(ANSWERED_KEY, '1'); } catch { /* private mode */ } };

let cachedAvailability = null;
let availabilityProbePromise = null;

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

export function resetUserDataApiAvailabilityCache() {
  cachedAvailability = null;
  availabilityProbePromise = null;
}

export async function isUserDataApiAvailable({ fetchImpl = globalThis.fetch, baseUrl, force = false } = {}) {
  if (!force && cachedAvailability !== null) {
    return cachedAvailability;
  }
  if (!force && availabilityProbePromise) {
    return availabilityProbePromise;
  }

  const url = resolveMeUrl('taste', baseUrl);
  const probe = (async () => {
    try {
      const response = await fetchImpl(url, {
        method: 'GET',
        credentials: 'same-origin',
      });
      if (response.status >= 500 && hasAnswered()) return true;
      if (response.status === 404 || response.status >= 500) {
        cachedAvailability = false;
        return false;
      }
      const contentType = String(response.headers?.get?.('content-type') || '').toLowerCase();
      if (response.ok && contentType && !contentType.includes('application/json')) {
        cachedAvailability = false;
        return false;
      }
      const available = response.status === 401 || response.status === 403 || response.ok;
      cachedAvailability = available;
      if (available) rememberAnswer();
      return available;
    } catch {
      if (hasAnswered()) return true;
      cachedAvailability = false;
      return false;
    } finally {
      availabilityProbePromise = null;
    }
  })();

  availabilityProbePromise = probe;
  return probe;
}

export async function fetchMyEvents({ since, limit } = {}, { fetchImpl = globalThis.fetch, baseUrl } = {}) {
  const params = new URLSearchParams();
  if (since !== undefined && since !== null && since !== '') {
    params.set('since', String(since));
  }
  if (limit !== undefined && limit !== null && limit !== '') {
    params.set('limit', String(limit));
  }
  const query = params.toString();
  const baseTarget = resolveMeUrl('events', baseUrl);
  const url = query ? `${baseTarget}?${query}` : baseTarget;

  const response = await fetchImpl(url, {
    method: 'GET',
    credentials: 'same-origin',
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
    },
    body: JSON.stringify({ events }),
  });
  return parseJsonOrThrow(response, 'postMyEvents');
}

export async function getMyTaste({ fetchImpl = globalThis.fetch, baseUrl } = {}) {
  const response = await fetchImpl(resolveMeUrl('taste', baseUrl), {
    method: 'GET',
    credentials: 'same-origin',
  });
  return parseJsonOrThrow(response, 'getMyTaste');
}

export async function putMyTaste(obj, { fetchImpl = globalThis.fetch, baseUrl } = {}) {
  const response = await fetchImpl(resolveMeUrl('taste', baseUrl), {
    method: 'PUT',
    credentials: 'same-origin',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(obj ?? {}),
  });
  return parseJsonOrThrow(response, 'putMyTaste');
}

export async function getMyPlaylists({ fetchImpl = globalThis.fetch, baseUrl } = {}) {
  const response = await fetchImpl(resolveMeUrl('playlists', baseUrl), {
    method: 'GET',
    credentials: 'same-origin',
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
    },
    body: JSON.stringify(payload),
  });
  return parseJsonOrThrow(response, 'putMyPlaylists');
}
