import { parseCookies, sessionCookieName, sha256Base64Url } from './auth/_vault.js';

export { parseCookies, sessionCookieName };

/** A name for the account that says nothing about it, so the browser can keep each person's data apart. */
export const accountKey = async userSub => (userSub ? (await sha256Base64Url(`sisic-account:${userSub}`)).slice(0, 22) : null);

/** A name for a session that opens nothing, so a page can say which one it means. */
export const sessionTag = async sid => (await sha256Base64Url(`sisic-session:${sid}`)).slice(0, 22);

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
