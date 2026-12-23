import { resolveUser } from '../_session.js';
import { embedText, readRequest, understand } from './_model.js';

export const MAX_BODY_BYTES = 16 * 1024;

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
});

export async function handleAssistantRequest({ request, env }) {
  const origin = request.headers.get('Origin');
  if (origin !== null && origin !== new URL(request.url).origin) return json({ error: 'forbidden_origin' }, 403);
  if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
  if (!env?.AUTH_DB || !env?.AI) return json({ error: 'unconfigured' }, 503);
  if (!await resolveUser(request, env)) return json({ error: 'unauthorized' }, 401);

  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) return json({ error: 'too_large' }, 413);
  let body;
  try { body = JSON.parse(raw); } catch { return json({ error: 'bad_json' }, 400); }
  const chat = readRequest(body);
  if (!chat) return json({ error: 'bad_request' }, 400);

  try {
    const action = await understand(env.AI, chat);
    if (!action) return json({ error: 'unclear' }, 502);
    const described = [action.language && `${action.language} songs.`, action.sound, action.decade && `${action.decade} music.`].filter(Boolean).join(' ');
    const vector = described ? await embedText(env.AI, `task: search result | query: ${described}`).catch(() => null) : null;
    return json({ action, vector });
  } catch {
    // Also where the free daily allowance ends: Workers AI answers with an error and the app uses its own parser.
    return json({ error: 'ai_unavailable' }, 503);
  }
}

export const onRequest = context => handleAssistantRequest({ request: context.request, env: context.env });
