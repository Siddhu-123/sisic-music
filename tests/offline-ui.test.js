import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { createServer } from 'vite';

function createMemoryCaches() {
  const stores = new Map();
  return {
    stores,
    async open(name) {
      if (!stores.has(name)) stores.set(name, new Map());
      const entries = stores.get(name);
      return {
        async match(key) { return entries.get(String(key))?.clone(); },
        async put(key, response) { entries.set(String(key), response.clone()); },
        async delete(key) { return entries.delete(String(key)); },
        async keys() { return [...entries.keys()]; },
      };
    },
  };
}

function sameDeps(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (!Object.is(a[i], b[i])) return false;
  }
  return true;
}

function mountComponent(renderFn, props) {
  const internals = React.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  const previous = internals.H;
  const states = [];
  const refs = [];
  const effects = [];
  const memos = [];
  let stateIdx = 0;
  let refIdx = 0;
  let effectIdx = 0;
  let memoIdx = 0;
  let idIdx = 0;
  let tree = null;
  let mounted = true;
  let currentProps = props;

  const render = () => {
    if (!mounted) return null;
    stateIdx = 0;
    refIdx = 0;
    effectIdx = 0;
    memoIdx = 0;
    idIdx = 0;
    const pendingEffects = [];
    internals.H = {
      useState(init) {
        const idx = stateIdx++;
        if (idx >= states.length) {
          states.push(typeof init === 'function' ? init() : init);
        }
        const setState = updater => {
          const prev = states[idx];
          const next = typeof updater === 'function' ? updater(prev) : updater;
          if (!Object.is(prev, next)) {
            states[idx] = next;
            render();
          }
        };
        return [states[idx], setState];
      },
      useRef(init) {
        const idx = refIdx++;
        if (idx >= refs.length) refs.push({ current: init });
        return refs[idx];
      },
      useEffect(fn, deps) {
        const idx = effectIdx++;
        const prev = effects[idx];
        if (!prev || !deps || !sameDeps(prev.deps, deps)) {
          pendingEffects.push({ idx, fn, deps, prevCleanup: prev?.cleanup });
        }
      },
      useMemo(fn, deps) {
        const idx = memoIdx++;
        const prev = memos[idx];
        if (!prev || !deps || !sameDeps(prev.deps, deps)) {
          const value = fn();
          memos[idx] = { value, deps };
        }
        return memos[idx].value;
      },
      useCallback(fn, deps) {
        return internals.H.useMemo(() => fn, deps);
      },
      useId() {
        return `:test-id-${idIdx++}:`;
      },
    };
    try {
      tree = renderFn(currentProps);
    } finally {
      internals.H = previous;
    }
    for (const item of pendingEffects) {
      item.prevCleanup?.();
      const cleanup = item.fn();
      effects[item.idx] = { deps: item.deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined };
    }
    return tree;
  };

  render();
  return {
    getTree: () => tree,
    rerender(nextProps) {
      currentProps = nextProps;
      return render();
    },
    unmount() {
      mounted = false;
      for (const eff of effects) eff?.cleanup?.();
    },
  };
}

function findElements(node, predicate, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) findElements(child, predicate, out);
    return out;
  }
  if (predicate(node)) out.push(node);
  if (node.props?.children !== undefined) findElements(node.props.children, predicate, out);
  return out;
}

function textOf(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (typeof node === 'object' && node.props) return textOf(node.props.children);
  return '';
}

function installDomGlobals() {
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const channels = new Map();

  class MockBroadcastChannel {
    constructor(name) {
      this.name = name;
      this.onmessage = null;
      if (!channels.has(name)) channels.set(name, new Set());
      channels.get(name).add(this);
    }
    postMessage(data) {
      for (const peer of channels.get(this.name) || []) {
        if (peer !== this) peer.onmessage?.({ data });
      }
    }
    close() {
      channels.get(this.name)?.delete(this);
    }
  }

  const prevBC = globalThis.BroadcastChannel;
  globalThis.BroadcastChannel = MockBroadcastChannel;
  globalThis.window = {
    innerWidth: 1280,
    innerHeight: 800,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  globalThis.document = {
    activeElement: null,
    body: { style: { overflow: '' } },
    addEventListener: () => {},
    removeEventListener: () => {},
  };

  return () => {
    if (prevBC === undefined) delete globalThis.BroadcastChannel;
    else globalThis.BroadcastChannel = prevBC;
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
    if (prevDocument === undefined) delete globalThis.document;
    else globalThis.document = prevDocument;
  };
}

test('SongCard and SongInfoPanel revalidate already-saved state when another tab removes the offline copy', async () => {
  const restoreDom = installDomGlobals();
  const prevCaches = globalThis.caches;
  const mem = createMemoryCaches();
  globalThis.caches = mem;

  const vite = await createServer({
    server: { middlewareMode: true, hmr: false, ws: false },
    appType: 'custom',
    logLevel: 'silent',
    optimizeDeps: { noDiscovery: true },
  });

  try {
    const offline = await vite.ssrLoadModule('/src/services/offlineService.js');
    const { SongCard } = await vite.ssrLoadModule('/src/components/SongCard.jsx');
    const { SongInfoPanel } = await vite.ssrLoadModule('/src/components/SongInfoPanel.jsx');

    const song = {
      songKey: 'reval-1',
      driveFileId: 'reval-file-1',
      track: 'Track One',
      artist: 'Artist One',
      status: 'ready',
    };

    const audio = await mem.open(offline.OFFLINE_AUDIO_CACHE);
    const metadata = await mem.open('sisic-offline-metadata-v1');
    await audio.put(offline.offlineAudioUrl(song.driveFileId), new Response('12345', {
      headers: { 'Content-Type': 'audio/mpeg', 'Content-Length': '5' },
    }));
    await metadata.put(`http://localhost/offline-metadata/${encodeURIComponent(song.driveFileId)}`, new Response(JSON.stringify({
      songKey: song.songKey,
      driveFileId: song.driveFileId,
      bytes: 5,
      savedAt: 1,
      lastPlayedAt: 1,
      complete: true,
    })));
    assert.equal(await offline.isOffline(song), true);

    const card = mountComponent(SongCard.type, { song, onPlay: () => {} });
    const panel = mountComponent(SongInfoPanel, { song, onClose: () => {} });

    await new Promise(resolve => setTimeout(resolve, 10));

    // Verify both initially render the saved state.
    const initialPanelBtn = findElements(panel.getTree(), el => el.type === 'button' && /offline/i.test(textOf(el)))[0];
    assert.match(textOf(initialPanelBtn), /Remove offline/);
    const initialTileFace = findElements(card.getTree(), el => typeof el.type === 'function' && el.type.name === 'TileFace')[0];
    assert.match(initialTileFace.props.statusText, /Available offline/);

    // Simulate another tab deleting the offline copy from Cache Storage and broadcasting the change.
    await audio.delete(offline.offlineAudioUrl(song.driveFileId));
    await metadata.delete(`http://localhost/offline-metadata/${encodeURIComponent(song.driveFileId)}`);
    const peerChannel = new globalThis.BroadcastChannel('sisic-offline-changes');
    peerChannel.postMessage(song.driveFileId);
    peerChannel.close();

    await new Promise(resolve => setTimeout(resolve, 25));

    const updatedPanelBtn = findElements(panel.getTree(), el => el.type === 'button' && /offline/i.test(textOf(el)))[0];
    assert.match(textOf(updatedPanelBtn), /Save offline/);
    const updatedTileFace = findElements(card.getTree(), el => typeof el.type === 'function' && el.type.name === 'TileFace')[0];
    assert.doesNotMatch(updatedTileFace.props.statusText, /Available offline/);
    assert.equal(updatedTileFace.props.statusText, ''); // a song that is simply ready says nothing

    card.unmount();
    panel.unmount();

    // Also verify SongInfoPanel revalidates stale saved state on mount if cache changed silently.
    await audio.put(offline.offlineAudioUrl(song.driveFileId), new Response('12345', {
      headers: { 'Content-Type': 'audio/mpeg', 'Content-Length': '5' },
    }));
    await metadata.put(`http://localhost/offline-metadata/${encodeURIComponent(song.driveFileId)}`, new Response(JSON.stringify({
      songKey: song.songKey,
      driveFileId: song.driveFileId,
      bytes: 5,
      savedAt: 1,
      lastPlayedAt: 1,
      complete: true,
    })));
    assert.equal(await offline.isOffline(song), true);
    await audio.delete(offline.offlineAudioUrl(song.driveFileId));
    await metadata.delete(`http://localhost/offline-metadata/${encodeURIComponent(song.driveFileId)}`);
    const freshPanel = mountComponent(SongInfoPanel, { song, onClose: () => {} });
    await new Promise(resolve => setTimeout(resolve, 25));
    const freshPanelBtn = findElements(freshPanel.getTree(), el => el.type === 'button' && /offline/i.test(textOf(el)))[0];
    assert.match(textOf(freshPanelBtn), /Save offline/);
    freshPanel.unmount();
  } finally {
    await vite.close();
    globalThis.caches = prevCaches;
    restoreDom();
  }
});

test('SongCard and SongInfoPanel record and surface failure state when Cache Storage is unavailable', async () => {
  const restoreDom = installDomGlobals();
  const prevCaches = globalThis.caches;
  globalThis.caches = undefined;

  const vite = await createServer({
    server: { middlewareMode: true, hmr: false, ws: false },
    appType: 'custom',
    logLevel: 'silent',
    optimizeDeps: { noDiscovery: true },
  });

  try {
    const { SongCard } = await vite.ssrLoadModule('/src/components/SongCard.jsx');
    const { SongInfoPanel } = await vite.ssrLoadModule('/src/components/SongInfoPanel.jsx');

    const song = {
      songKey: 'nocache-ui',
      driveFileId: 'nocache-ui-id',
      track: 'No Cache Track',
      artist: 'Artist',
      status: 'ready',
    };

    const panel = mountComponent(SongInfoPanel, { song, onClose: () => {} });
    const saveBtn = findElements(panel.getTree(), el => el.type === 'button' && /Save offline/.test(textOf(el)))[0];
    assert.ok(saveBtn, 'SongInfoPanel should render Save offline button');
    await saveBtn.props.onClick();

    const alert = findElements(panel.getTree(), el => el.type === 'p' && el.props?.role === 'alert')[0];
    assert.ok(alert, 'SongInfoPanel must render an alert showing the Cache Storage error');
    assert.match(textOf(alert), /unavailable/i);
    const retryBtn = findElements(panel.getTree(), el => el.type === 'button' && /Try offline again/.test(textOf(el)))[0];
    assert.ok(retryBtn, 'SongInfoPanel must offer Try offline again after early failure');

    // Also verify SongCard shows failed status and Try offline again action.
    const song2 = { ...song, songKey: 'nocache-card', driveFileId: 'nocache-card-id' };
    const card = mountComponent(SongCard.type, { song: song2, onPlay: () => {} });
    const article = findElements(card.getTree(), el => el.type === 'article')[0];
    article.props.onContextMenu({ preventDefault() {}, stopPropagation() {} });

    const menu = findElements(card.getTree(), el => typeof el.type === 'function' && el.type.name === 'SongCardMenu')[0];
    assert.ok(menu, 'SongCardMenu should mount on context menu');
    await menu.props.onToggleOffline();

    const failedTileFace = findElements(card.getTree(), el => typeof el.type === 'function' && el.type.name === 'TileFace')[0];
    assert.match(failedTileFace.props.statusText, /Offline failed/);
    assert.match(failedTileFace.props.statusTitle, /unavailable/i);
    const updatedMenu = findElements(card.getTree(), el => typeof el.type === 'function' && el.type.name === 'SongCardMenu')[0];
    assert.equal(updatedMenu.props.offlineUi.actionLabel, 'Try offline again');
    assert.equal(updatedMenu.props.offlineUi.failed, true);

    card.unmount();
    panel.unmount();
  } finally {
    await vite.close();
    globalThis.caches = prevCaches;
    restoreDom();
  }
});
