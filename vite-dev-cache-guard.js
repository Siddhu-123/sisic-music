// Guards the dev-only /@sisic-dev-cache/snapshot endpoint, which serves the whole local library
// and listening history. Plugin middlewares run before Vite's own host check, so a DNS-rebinding
// page (evil.example resolving to 127.0.0.1) or a cross-site fetch could otherwise read it.
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

function hostnameOf(hostHeader = '') {
  const value = String(hostHeader || '').trim().toLowerCase();
  if (!value) return '';
  if (value.startsWith('[')) return value.slice(0, value.indexOf(']') + 1);
  return value.split(':')[0];
}

export function isAllowedDevCacheRequest(headers = {}) {
  const host = hostnameOf(headers.host);
  if (!LOOPBACK_HOSTS.has(host) && !host.endsWith('.localhost')) return false;
  const fetchSite = String(headers['sec-fetch-site'] || '').toLowerCase();
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') return false;
  const origin = headers.origin;
  if (origin) {
    try {
      const parsed = new URL(origin);
      if (!LOOPBACK_HOSTS.has(parsed.hostname) && !parsed.hostname.endsWith('.localhost')) return false;
    } catch {
      return false;
    }
  }
  return true;
}
