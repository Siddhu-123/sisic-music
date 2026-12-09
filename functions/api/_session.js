export function isSecureRequestUrl(url) {
  return new URL(String(url)).protocol === 'https:';
}

export function sessionCookieName(requestUrl) {
  return isSecureRequestUrl(requestUrl) ? '__Host-sisic_session' : 'sisic_session';
}

export function parseCookies(cookieHeader = '') {
  const cookies = new Map();
  for (const part of String(cookieHeader || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (name) {
      try {
        cookies.set(name, decodeURIComponent(val));
      } catch {
        cookies.set(name, val);
      }
    }
  }
  return cookies;
}

/**
 * Resolve the authenticated user from the first-party HttpOnly session cookie.
 * Matches the auth vault cookie naming and direct sid lookup in auth_sessions.
 */
export async function resolveUser(request, env, now = Date.now()) {
  if (!request?.url || !env?.AUTH_DB) return null;

  let cookieName;
  try {
    cookieName = sessionCookieName(request.url);
  } catch {
    return null;
  }

  const cookies = parseCookies(request.headers?.get?.('Cookie') || '');
  const sid = cookies.get(cookieName);
  if (!sid || sid.length > 512) return null;

  const row = await env.AUTH_DB.prepare(
    'SELECT sid, expires_at, user_sub FROM auth_sessions WHERE sid = ?'
  ).bind(sid).first();

  if (!row) return null;

  const expiresAt = Number(row.expires_at);
  if (!Number.isFinite(expiresAt) || expiresAt <= now) return null;

  const userSub = typeof row.user_sub === 'string' ? row.user_sub.trim() : '';
  if (!userSub) return null;

  return {
    sid: String(row.sid || sid),
    userSub,
  };
}
