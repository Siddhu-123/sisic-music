import { resolveUser } from '../_session.js';
import { discover } from './_sources.js';

const json = (body, status = 200, cache = 'no-store') => new Response(JSON.stringify(body), {
  status,
  headers: { 'Content-Type': 'application/json', 'Cache-Control': cache, 'X-Content-Type-Options': 'nosniff' },
});

export async function handleDiscoverRequest({ request, env, fetchImpl = fetch }) {
  const url = new URL(request.url);
  if (request.method !== 'GET') return json({ error: 'method_not_allowed' }, 405);
  if (!env?.AUTH_DB) return json({ error: 'unconfigured' }, 503);
  if (!await resolveUser(request, env)) return json({ error: 'unauthorized' }, 401);
  try {
    const result = await discover(url.pathname.replace(/^\/api\/discover\/?/, ''), url.searchParams, { fetchImpl, youtubeKey: env.YOUTUBE_API_KEY || '' });
    if (!result) return json({ error: 'not_found' }, 404);
    // Kept in this browser for an hour, so reopening Explore asks nobody. Never while a key is missing or a list came back empty.
    return json(result, 200, result.songs?.length || result.found || result.credits ? 'private, max-age=3600' : 'no-store');
  } catch {
    return json({ error: 'source_unavailable' }, 502);
  }
}

export const onRequest = context => handleDiscoverRequest({ request: context.request, env: context.env });
