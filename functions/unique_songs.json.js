import { resolveUser } from './api/_session.js';

/** The song catalogue comes from one person's listening, so only someone signed in gets it. */
export async function onRequest({ request, env }) {
  if (!['GET', 'HEAD'].includes(request.method)) return new Response(null, { status: 405 });
  const refuse = status => new Response('[]', { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
  try {
    if (!await resolveUser(request, env)) return refuse(401);
  } catch { return refuse(503); }
  const file = await env.ASSETS.fetch(request);
  const headers = new Headers(file.headers);
  headers.set('Cache-Control', 'private, no-cache'); // kept by this browser only, and asked about again
  return new Response(file.body, { status: file.status, headers });
}
