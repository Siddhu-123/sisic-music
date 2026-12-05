export const AGENT_TEST_TOKEN_PARAM = 'test-token';
export const AGENT_TEST_STORAGE_KEY = 'sisic_agent_test_token';

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

export function sha256Hex(input = '') {
  const bytes = new TextEncoder().encode(String(input));
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  const h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(offset + (i * 4), false);
    for (let i = 16; i < 64; i += 1) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let [a, b, c, d, e, f, g, hh] = h;
    for (let i = 0; i < 64; i += 1) {
      const s1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (hh + s1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const s0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;

      hh = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h[0] = (h[0] + a) >>> 0;
    h[1] = (h[1] + b) >>> 0;
    h[2] = (h[2] + c) >>> 0;
    h[3] = (h[3] + d) >>> 0;
    h[4] = (h[4] + e) >>> 0;
    h[5] = (h[5] + f) >>> 0;
    h[6] = (h[6] + g) >>> 0;
    h[7] = (h[7] + hh) >>> 0;
  }

  return Array.from(h, word => word.toString(16).padStart(8, '0')).join('');
}

export function constantTimeEqual(a = '', b = '') {
  const left = String(a);
  const right = String(b);
  const maxLen = Math.max(left.length, right.length);
  let diff = left.length ^ right.length;
  for (let i = 0; i < maxLen; i += 1) {
    const codeA = i < left.length ? left.charCodeAt(i) : 0;
    const codeB = i < right.length ? right.charCodeAt(i) : 0;
    diff |= codeA ^ codeB;
  }
  return diff === 0 && maxLen > 0;
}

function safeStorageGet(storage, key) {
  try {
    return storage?.getItem(key) || '';
  } catch {
    return '';
  }
}

function safeStorageSet(storage, key, value) {
  try {
    storage?.setItem(key, value);
  } catch {
    // Ignore storage quota or privacy mode errors.
  }
}

function safeStorageRemove(storage, key) {
  try {
    storage?.removeItem(key);
  } catch {
    // Ignore storage errors.
  }
}

function splitHashRoute(hash = '') {
  const raw = String(hash || '').replace(/^#/, '');
  const qIndex = raw.indexOf('?');
  if (qIndex >= 0) {
    return { prefix: raw.slice(0, qIndex), query: raw.slice(qIndex + 1) };
  }
  return { prefix: '', query: raw };
}

function extractTokenFromHash(hash = '') {
  const { query } = splitHashRoute(hash);
  if (!query || !query.includes(AGENT_TEST_TOKEN_PARAM)) return null;
  const params = new URLSearchParams(query);
  return params.has(AGENT_TEST_TOKEN_PARAM) ? params.get(AGENT_TEST_TOKEN_PARAM) : null;
}

function stripTokenFromHash(hash = '') {
  const { prefix, query } = splitHashRoute(hash);
  if (!query) return hash;
  const params = new URLSearchParams(query);
  if (!params.has(AGENT_TEST_TOKEN_PARAM)) return hash;
  params.delete(AGENT_TEST_TOKEN_PARAM);
  const next = params.toString();
  if (prefix) return next ? `#${prefix}?${next}` : `#${prefix}`;
  return next ? `#${next}` : '';
}

/**
 * Resolves whether an AI-agent testing session should bypass the login gate.
 * Accepts either a SHA-256 hash (preferred, avoids embedding raw secrets in the bundle)
 * or a configured token string.
 */
export function resolveAgentTestSession({
  configuredToken = '',
  configuredTokenHash = '',
  search = '',
  hash = '',
  storage = null,
} = {}) {
  const rawHash = String(configuredTokenHash || '').trim().toLowerCase();
  const rawToken = String(configuredToken || '').trim();
  const expectedHash = /^[a-f0-9]{64}$/.test(rawHash)
    ? rawHash
    : (rawToken ? sha256Hex(rawToken) : '');

  if (!expectedHash) {
    return { active: false, matchedFromUrl: false };
  }

  const hashToken = extractTokenFromHash(hash);
  const params = new URLSearchParams(search || '');
  const queryToken = params.has(AGENT_TEST_TOKEN_PARAM) ? params.get(AGENT_TEST_TOKEN_PARAM) : null;
  const urlToken = hashToken !== null ? hashToken : queryToken;

  if (urlToken === 'clear' || urlToken === 'logout') {
    safeStorageRemove(storage, AGENT_TEST_STORAGE_KEY);
    return { active: false, matchedFromUrl: false };
  }

  if (urlToken && constantTimeEqual(sha256Hex(urlToken), expectedHash)) {
    safeStorageSet(storage, AGENT_TEST_STORAGE_KEY, expectedHash);
    return { active: true, matchedFromUrl: true };
  }

  if (constantTimeEqual(safeStorageGet(storage, AGENT_TEST_STORAGE_KEY), expectedHash)) {
    return { active: true, matchedFromUrl: false };
  }

  return { active: false, matchedFromUrl: false };
}

/**
 * Clears any persisted agent test session from sessionStorage.
 */
export function clearAgentTestSession(storage = typeof window !== 'undefined' ? window.sessionStorage : null) {
  safeStorageRemove(storage, AGENT_TEST_STORAGE_KEY);
}

/**
 * Browser helper that resolves the test session from window.location / sessionStorage
 * and strips the token parameter from query/hash once activated.
 */
export function isAgentTestSessionActive(
  configuredToken = import.meta.env?.VITE_AGENT_TEST_TOKEN || '',
  configuredTokenHash = import.meta.env?.VITE_AGENT_TEST_TOKEN_SHA256 || '',
) {
  if (typeof window === 'undefined') return false;
  const result = resolveAgentTestSession({
    configuredToken,
    configuredTokenHash,
    search: window.location.search,
    hash: window.location.hash,
    storage: window.sessionStorage,
  });

  if (result.matchedFromUrl && typeof window.history?.replaceState === 'function') {
    const url = new URL(window.location.href);
    url.searchParams.delete(AGENT_TEST_TOKEN_PARAM);
    url.hash = stripTokenFromHash(url.hash);
    const nextUrl = `${url.pathname}${url.search}${url.hash}`;
    window.history.replaceState(null, '', nextUrl);
  }

  return result.active;
}
