import { useCallback, useMemo, useSyncExternalStore } from 'react';

const screens = { home: 'home', explore: 'explore', library: 'library', ready: 'library', duplicates: 'duplicates', deleted: 'deleted', downloads: 'downloads', galaxy: 'constellation' };
const panels = new Set(['taste', 'eq', 'storage', 'queue', 'info', 'expanded', 'review', 'playlist', 'delete-playlist', 'similar', 'confirm', 'actions', 'ask', 'lyrics', 'drawer', 'sleeve']);
// What opens inside a panel closes with it.
const inside = { expanded: ['lyrics', 'drawer', 'sleeve'] };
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
  else if (kind === 'library' && ['playlists', 'albums', 'artists'].includes(first) && segments.length === 2) libraryTab = first;
  else if (['artist', 'genre'].includes(kind) && segments.length === 2 && first) { view = 'library'; filter = { type: kind, name: first }; }
  else if (kind === 'album' && segments.length === 3 && first && second) { view = 'library'; filter = { type: kind, artist: first, name: second }; }
  else if (!view || segments.length !== 1) view = 'home';
  const panelStack = params.getAll('panel').filter(panel => panels.has(panel));
  return { path: view === 'home' && kind !== 'home' ? '/home' : path, view, kind, playlistKey, filter, libraryTab, params, panels: panelStack, panel: panelStack.filter(panel => panel !== 'actions').at(-1) || null }; // the song menu stands over a panel, which stays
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
const INNER = new RegExp(`&panel=(${Object.values(inside).flat().join('|')})(?=&|$)`, 'g');
export const withoutInner = hash => hash.replace(INNER, '');
const outerSnapshot = () => withoutInner(snapshot());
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
// The browser goes back a moment after it is asked. What the app does until then waits, or it would land on the wrong page.
let waiting = null;
function goBack(browser, steps) {
  const queue = waiting = [];
  const arrive = () => {
    if (waiting !== queue) return;
    waiting = null;
    queue.forEach(run => run());
  };
  browser.addEventListener('popstate', arrive, { once: true });
  setTimeout(arrive, 500);
  browser.history.go(-steps);
}

export function createHashNavigation(browser) {
  const navigate = (path, { params = new URLSearchParams(), replace = false } = {}) => {
    if (waiting) { waiting.push(() => navigate(path, { params, replace })); return; }
    const parent = browser.location.hash;
    const hash = buildRouteHash(path, params, parent);
    if (hash === parent) return;
    const state = { ...browser.history.state, sisicRouteParents: replace ? [] : [...(browser.history.state?.sisicRouteParents || []), parent].slice(-6) };
    browser.history[replace ? 'replaceState' : 'pushState'](state, '', hash);
    browser.dispatchEvent(new Event(changeEvent));
  };
  const openPanel = (panel, values = {}) => {
    if (waiting) { waiting.push(() => openPanel(panel, values)); return; }
    const current = parseHashRoute(browser.location.hash);
    const params = new URLSearchParams(current.params);
    if (current.panels.at(-1) !== panel) params.append('panel', panel);
    for (const [key, value] of Object.entries(values)) params.set(key, value);
    navigate(current.path, { params });
  };
  const closePanel = (panel) => {
    const current = parseHashRoute(browser.location.hash);
    if (waiting) { waiting.push(() => closePanel(panel)); return; }
    if (!current.panels.includes(panel)) return;
    const remaining = current.panels.filter((value, index) => (value !== panel || index !== current.panels.lastIndexOf(panel)) && !inside[panel]?.includes(value));
    const parents = browser.history.state?.sisicRouteParents || [];
    for (let steps = 1; steps <= parents.length; steps += 1) {
      const previous = parseHashRoute(parents.at(-steps));
      if (previous.path !== current.path) break;
      if (JSON.stringify(previous.panels) !== JSON.stringify(remaining)) continue;
      goBack(browser, steps);
      return;
    }
    const params = new URLSearchParams(current.params);
    params.delete('panel');
    remaining.forEach(value => params.append('panel', value));
    navigate(current.path, { params, replace: true });
  };
  return { navigate, openPanel, closePanel };
}

/** What opens inside a panel concerns that panel alone: others do not see it, so the whole app is not drawn again for it. */
export function useHashRoute({ inner = false } = {}) {
  const hash = useSyncExternalStore(subscribe, inner ? snapshot : outerSnapshot, () => '');
  const route = useMemo(() => parseHashRoute(hash), [hash]);
  const controller = useMemo(() => createHashNavigation(window), []);
  const updateParams = useCallback(function update(values) {
    if (waiting) { waiting.push(() => update(values)); return; }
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
