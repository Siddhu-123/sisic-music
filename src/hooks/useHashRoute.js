import { useCallback, useMemo, useSyncExternalStore } from 'react';

const screens = { home: 'home', explore: 'explore', library: 'library', ready: 'library', duplicates: 'duplicates', downloads: 'downloads', galaxy: 'constellation' };
const panels = new Set(['taste', 'eq', 'storage', 'queue', 'info', 'expanded', 'review', 'playlist', 'delete-playlist', 'similar', 'confirm', 'actions', 'ask']);
const changeEvent = 'sisic-route-change';
const decode = value => { try { return decodeURIComponent(value); } catch { return value; } };

export function parseHashRoute(hash = '') {
  let raw = hash.replace(/^#/, '');
  // Also understand the legacy token-only fragment and auth's URLSearchParams serialization.
  if (!raw.startsWith('/')) {
    const legacy = new URLSearchParams(raw);
    const pathKey = [...legacy.keys()].find(key => key.startsWith('/'));
    if (pathKey) {
      const pathValue = legacy.get(pathKey);
      legacy.delete(pathKey);
      // URLSearchParams splits '/x?panel=eq' into key '/x?panel' and value 'eq'; put the value back.
      const head = pathValue ? `${pathKey}=${encodeURIComponent(pathValue)}` : pathKey;
      raw = `${head}${head.includes('?') ? '&' : '?'}${legacy}`;
    } else raw = `/home?${legacy}`;
  }
  const question = raw.indexOf('?');
  const path = (question < 0 ? raw : raw.slice(0, question)).replace(/\/$/, '') || '/home';
  const params = new URLSearchParams(question < 0 ? '' : raw.slice(question + 1));
  const segments = path.slice(1).split('/').map(decode);
  const [kind, first, second] = segments;
  let view = screens[kind];
  let playlistKey = null;
  let filter = null;
  let libraryTab = null;
  if (kind === 'library' && first === 'playlist' && segments.length === 3 && second) playlistKey = second;
  else if (kind === 'library' && ['albums', 'artists'].includes(first) && segments.length === 2) libraryTab = first;
  else if (['artist', 'genre'].includes(kind) && segments.length === 2 && first) { view = 'library'; filter = { type: kind, name: first }; }
  else if (kind === 'album' && segments.length === 3 && first && second) { view = 'library'; filter = { type: kind, artist: first, name: second }; }
  else if (!view || segments.length !== 1) view = 'home';
  const panelStack = params.getAll('panel').filter(panel => panels.has(panel));
  return { path: view === 'home' && kind !== 'home' ? '/home' : path, view, kind, playlistKey, filter, libraryTab, params, panels: panelStack, panel: panelStack.at(-1) || null };
}

export function buildRouteHash(path, params = new URLSearchParams()) {
  const next = new URLSearchParams(params);
  // Never carry the agent test token into new URLs (history, shared links); auth reads it once at load.
  next.delete('test-token');
  const query = next.toString();
  return `#${path}${query ? `?${query}` : ''}`;
}

export function metadataPath(type, song) {
  if (type === 'album') return `/album/${encodeURIComponent(song.artist || 'Unknown artist')}/${encodeURIComponent(song.album || '')}`;
  return `/${type}/${encodeURIComponent(song[type] || '')}`;
}

const snapshot = () => typeof window === 'undefined' ? '' : window.location.hash;
function subscribe(listener) {
  window.addEventListener('hashchange', listener);
  window.addEventListener('popstate', listener);
  window.addEventListener(changeEvent, listener);
  return () => {
    window.removeEventListener('hashchange', listener);
    window.removeEventListener('popstate', listener);
    window.removeEventListener(changeEvent, listener);
  };
}

// Exported controller lets node tests exercise real history semantics without a DOM renderer.
export function createHashNavigation(browser) {
  const navigate = (path, { params = new URLSearchParams(), replace = false } = {}) => {
    const parent = browser.location.hash;
    const hash = buildRouteHash(path, params, parent);
    if (hash === parent) return;
    const state = { ...browser.history.state, sisicRouteParent: replace ? null : parent };
    browser.history[replace ? 'replaceState' : 'pushState'](state, '', hash);
    browser.dispatchEvent(new Event(changeEvent));
  };
  const openPanel = (panel, values = {}) => {
    const current = parseHashRoute(browser.location.hash);
    const params = new URLSearchParams(current.params);
    if (current.panel !== panel) params.append('panel', panel);
    for (const [key, value] of Object.entries(values)) params.set(key, value);
    navigate(current.path, { params });
  };
  const closePanel = (panel) => {
    const current = parseHashRoute(browser.location.hash);
    if (!current.panels.includes(panel)) return;
    const remaining = current.panels.filter((value, index) => value !== panel || index !== current.panels.lastIndexOf(panel));
    const parent = browser.history.state?.sisicRouteParent;
    if (parent != null) {
      const previous = parseHashRoute(parent);
      if (previous.path === current.path && JSON.stringify(previous.panels) === JSON.stringify(remaining)) {
        browser.history.back();
        return;
      }
    }
    const params = new URLSearchParams(current.params);
    params.delete('panel');
    remaining.forEach(value => params.append('panel', value));
    navigate(current.path, { params, replace: true });
  };
  return { navigate, openPanel, closePanel };
}

export function useHashRoute() {
  const hash = useSyncExternalStore(subscribe, snapshot, () => '');
  const route = useMemo(() => parseHashRoute(hash), [hash]);
  const controller = useMemo(() => createHashNavigation(window), []);
  const updateParams = useCallback(values => {
    const current = parseHashRoute(window.location.hash);
    const params = new URLSearchParams(current.params);
    for (const [key, value] of Object.entries(values)) {
      if (value == null || value === '') params.delete(key);
      else params.set(key, value);
    }
    controller.navigate(current.path, { params, replace: true });
  }, [controller]);
  return { route, ...controller, updateParams };
}
