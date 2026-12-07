import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

export const DEFAULT_E2E_PORT = 5291; // 5191 is used by another local project; its origin must never be cleared
export const E2E_ORIGIN_MARKER_KEY = 'sisic-e2e-origin';
export const E2E_ORIGIN_MARKER_VALUE = '1';

export function resolveE2ePort(env = process.env) {
  const raw = env?.E2E_PORT;
  if (raw === undefined || String(raw).trim() === '') return DEFAULT_E2E_PORT;
  const text = String(raw).trim();
  if (!/^\d+$/.test(text)) {
    throw new RangeError(`Invalid E2E_PORT "${raw}": expected an integer between 1 and 65535`);
  }
  const port = Number(text);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new RangeError(`Invalid E2E_PORT "${raw}": expected an integer between 1 and 65535`);
  }
  return port;
}

export function isAllowedTestOrigin(origin, expectedPort) {
  if (!Number.isInteger(expectedPort) || expectedPort < 1 || expectedPort > 65535) {
    return { ok: false, reason: `Invalid expected E2E port: ${expectedPort}` };
  }
  let parsed;
  try {
    parsed = new URL(String(origin || ''));
  } catch {
    return { ok: false, reason: `Invalid origin URL "${origin}"` };
  }
  if (parsed.protocol !== 'http:') {
    return { ok: false, reason: `Refusing non-http origin "${parsed.origin}" for E2E storage reset` };
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === 'localhost' || host === '127.0.0.1';
  if (!isLoopback) {
    return { ok: false, reason: `Refusing non-local origin "${parsed.origin}" for E2E storage reset` };
  }
  const actualPort = parsed.port === '' ? 80 : Number(parsed.port);
  if (actualPort !== expectedPort) {
    return { ok: false, reason: `Refusing origin "${parsed.origin}": expected E2E port ${expectedPort}, got ${actualPort}` };
  }
  return { ok: true, origin: parsed.origin };
}

export function resolveE2eOrigin(env = process.env, port = resolveE2ePort(env)) {
  const raw = env?.E2E_ORIGIN;
  if (raw === undefined || String(raw).trim() === '') {
    return `http://localhost:${port}`;
  }
  const check = isAllowedTestOrigin(String(raw).trim(), port);
  if (!check.ok) throw new Error(check.reason);
  return check.origin;
}

export function validateE2eStorageReset({ origin, expectedPort, state }) {
  const originCheck = isAllowedTestOrigin(origin, expectedPort);
  if (!originCheck.ok) return originCheck;

  const {
    localStorageKeys = [],
    markerValue = null,
    sessionStorageKeys = [],
    cacheNames = [],
    databaseNames = [],
    canInspectDatabases = true,
  } = state || {};

  if (markerValue === E2E_ORIGIN_MARKER_VALUE) {
    return { ok: true, origin: originCheck.origin, empty: false, marked: true };
  }
  if (!canInspectDatabases) {
    return {
      ok: false,
      reason: `Refusing to clear origin "${originCheck.origin}": IndexedDB cannot be inspected and localStorage '${E2E_ORIGIN_MARKER_KEY}' marker is absent.`,
    };
  }
  const isEmpty = localStorageKeys.length === 0
    && sessionStorageKeys.length === 0
    && cacheNames.length === 0
    && databaseNames.length === 0;
  if (isEmpty) {
    return { ok: true, origin: originCheck.origin, empty: true, marked: false };
  }
  return {
    ok: false,
    reason: `Refusing to clear non-empty origin "${originCheck.origin}" without localStorage '${E2E_ORIGIN_MARKER_KEY}' marker (found localStorage=${localStorageKeys.length}, sessionStorage=${sessionStorageKeys.length}, caches=${cacheNames.length}, indexedDB=${databaseNames.length}).`,
  };
}

/**
 * Verifies the current page origin is an allowed local E2E origin and is either empty
 * or carries the E2E harness marker before clearing storage and re-stamping the marker.
 */
export async function resetE2eOriginStorage(
  page,
  { expectedPort, markerKey = E2E_ORIGIN_MARKER_KEY, markerValue = E2E_ORIGIN_MARKER_VALUE },
) {
  const inspected = await page.evaluate(async key => {
    const canInspectDatabases = typeof indexedDB?.databases === 'function';
    const databases = canInspectDatabases ? await indexedDB.databases() : [];
    const cacheNames = typeof caches !== 'undefined' ? await caches.keys() : [];
    return {
      origin: window.location.origin,
      state: {
        localStorageKeys: Object.keys(localStorage),
        markerValue: localStorage.getItem(key),
        sessionStorageKeys: Object.keys(sessionStorage),
        cacheNames,
        databaseNames: databases.map(db => db?.name).filter(Boolean),
        canInspectDatabases,
      },
    };
  }, markerKey);

  const decision = validateE2eStorageReset({
    origin: inspected.origin,
    expectedPort,
    state: inspected.state,
  });
  if (!decision.ok) {
    throw new Error(decision.reason);
  }

  await page.evaluate(async ({ key, value, existingDbs, expectedOrigin }) => {
    if (window.location.origin !== expectedOrigin) throw new Error('Refusing storage reset: page origin changed during inspection');
    localStorage.clear();
    localStorage.setItem(key, value);
    sessionStorage.clear();
    if (typeof caches !== 'undefined') {
      for (const name of await caches.keys()) await caches.delete(name);
    }
    const dbNames = new Set(['SisicMusicDB', ...existingDbs]);
    await Promise.all([...dbNames].map(name => new Promise((resolve, reject) => {
      const req = indexedDB.deleteDatabase(name);
      req.onsuccess = resolve;
      req.onerror = () => reject(new Error(`Failed to delete IndexedDB database ${name}`));
      req.onblocked = () => reject(new Error(`IndexedDB deletion blocked for ${name}`));
    })));
  }, { key: markerKey, value: markerValue, existingDbs: inspected.state.databaseNames, expectedOrigin: decision.origin });

  return decision;
}

/**
 * Generates an in-memory silent PCM WAV fixture of the requested duration.
 */
export function createSilentWav(durationSeconds = 30, sampleRate = 8000) {
  const samples = Math.max(1, Math.round(sampleRate * durationSeconds));
  const buffer = Buffer.alloc(44 + samples * 2);
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(buffer.length - 8, 4);
  buffer.write('WAVEfmt ', 8);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(samples * 2, 40);
  return buffer;
}

/**
 * Builds a 200 or 206 Range response descriptor for an in-memory audio buffer
 * so HTMLMediaElement seeking works reliably in Playwright route handlers.
 */
export function buildAudioRangeResponse(buffer, rangeHeader, contentType = 'audio/wav') {
  const total = buffer.length;
  if (typeof rangeHeader === 'string' && rangeHeader.trim()) {
    const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
    if (match && (match[1] !== '' || match[2] !== '')) {
      const hasStart = match[1] !== '';
      const start = hasStart ? Number(match[1]) : Math.max(0, total - Number(match[2]));
      const end = hasStart && match[2] !== '' ? Math.min(total - 1, Number(match[2])) : total - 1;
      if (Number.isInteger(start) && Number.isInteger(end) && start >= 0 && start <= end && start < total) {
        const body = buffer.subarray(start, end + 1);
        return {
          status: 206,
          headers: {
            'Content-Type': contentType,
            'Accept-Ranges': 'bytes',
            'Content-Range': `bytes ${start}-${end}/${total}`,
            'Content-Length': String(body.length),
          },
          body,
        };
      }
    }
  }
  return {
    status: 200,
    headers: {
      'Content-Type': contentType,
      'Accept-Ranges': 'bytes',
      'Content-Length': String(total),
    },
    body: buffer,
  };
}

/**
 * Given a directed Web Audio node graph (edges: Map<node, Set<node>> and
 * gains: Map<node, number>), finds the maximum effective gain along any path
 * from sourceNode to destinationNode. Returns null when disconnected.
 */
export function findAudibleGraphGain({ sourceNode, destinationNode, edges, gains = new Map() }) {
  if (!sourceNode || !destinationNode || !edges) return null;
  const visited = new Map();
  let bestGain = null;

  const visit = (node, currentGain) => {
    const nodeGain = gains.has(node) ? Number(gains.get(node)) : 1;
    const effective = currentGain * (Number.isFinite(nodeGain) ? Math.max(0, nodeGain) : 0);
    if (node === destinationNode) {
      if (bestGain === null || effective > bestGain) bestGain = effective;
      return;
    }
    const prevBest = visited.get(node);
    if (prevBest !== undefined && effective <= prevBest) return;
    visited.set(node, effective);
    const nextNodes = edges.get(node);
    if (!nextNodes) return;
    for (const next of nextNodes) {
      visit(next, effective);
    }
  };

  visit(sourceNode, 1);
  return bestGain;
}

/**
 * Asserts that at least one audio element is actively playing with audible output:
 * not muted, volume > 0, and if a Web Audio graph is attached to the element,
 * the AudioContext is running and a connected path to destination has gain > 0.
 */
export function assertAudibleOutput(elements, label = 'playback') {
  assert.ok(Array.isArray(elements), `${label}: expected audio element snapshots array`);
  const playing = elements.filter(el => el && !el.paused);
  assert.ok(playing.length > 0, `${label}: expected at least one playing audio element`);

  for (const el of playing) {
    assert.equal(el.muted, false, `${label}: playing element (${el.src || 'unknown'}) must not be muted`);
    assert.ok(Number.isFinite(el.volume) && el.volume > 0, `${label}: playing element (${el.src || 'unknown'}) must have volume > 0 (got ${el.volume})`);
    if (el.graph) {
      assert.equal(el.graph.state, 'running', `${label}: attached AudioContext must be running (got ${el.graph.state})`);
      assert.equal(el.graph.connectedToDestination, true, `${label}: attached Web Audio graph must be connected to destination`);
      assert.ok(
        Number.isFinite(el.graph.effectiveGain) && el.graph.effectiveGain > 0,
        `${label}: attached Web Audio graph must have gain > 0 (got ${el.graph.effectiveGain})`,
      );
    }
  }
}

/**
 * Asserts that a track transition happened via gapless handoff rather than
 * ordinary end-of-track fallback: the incoming deck pre-rolled silently
 * (playing with volume === 0 and not muted) before the outgoing track stopped,
 * then unmuted to audible playback without pausing and within maxGapMs.
 */
export function assertGaplessHandoff(transitions, { previousSrc, nextSrc, maxGapMs = 250 } = {}) {
  assert.ok(Array.isArray(transitions), 'gapless handoff: expected audio transitions array');
  assert.ok(previousSrc, 'gapless handoff: expected previousSrc');
  assert.ok(nextSrc, 'gapless handoff: expected nextSrc');

  const isOutgoingStop = event =>
    event?.src === previousSrc && (event.event === 'ended' || event.event === 'pause' || event.event === 'emptied');
  const outgoingStop = transitions.find(isOutgoingStop) || null;

  const preroll = transitions.find(event =>
    event?.src === nextSrc
    && event.paused === false
    && (event.muted === true || Number(event.volume) === 0)
    && (event.event === 'play' || event.event === 'playing' || event.event === 'volumechange'),
  );
  assert.ok(
    preroll,
    `gapless handoff: standby deck (${nextSrc}) never pre-rolled silently (paused=false, muted=true or volume=0); transitions=${JSON.stringify(transitions)}`,
  );

  if (outgoingStop) {
    assert.ok(
      preroll.at <= outgoingStop.at,
      `gapless handoff: standby pre-roll (${preroll.at.toFixed(1)}ms) started after outgoing stopped (${outgoingStop.at.toFixed(1)}ms)`,
    );
  }

  const audible = transitions.find(event =>
    event?.id === preroll.id
    && event.src === nextSrc
    && event.at >= preroll.at
    && event.paused === false
    && event.muted === false
    && Number.isFinite(event.volume)
    && event.volume > 0,
  );
  assert.ok(audible, `gapless handoff: pre-rolled standby deck (${nextSrc}) never unmuted into audible playback`);

  const pausedBetween = transitions.some(event =>
    event?.id === preroll.id
    && event.event === 'pause'
    && event.at >= preroll.at
    && event.at <= audible.at,
  );
  assert.equal(pausedBetween, false, 'gapless handoff: standby deck paused between silent pre-roll and audible handoff');

  const gapMs = outgoingStop ? audible.at - outgoingStop.at : 0;
  assert.ok(
    gapMs <= maxGapMs,
    `gapless handoff: audible handoff lag ${gapMs.toFixed(1)}ms exceeded ${maxGapMs}ms bound`,
  );

  return {
    prerollAt: preroll.at,
    audibleAt: audible.at,
    outgoingStopAt: outgoingStop ? outgoingStop.at : null,
    gapMs,
  };
}

/**
 * Browser init script injected via page.addInitScript to track HTMLAudioElements,
 * AudioContexts, MediaElementAudioSourceNodes, GainNodes, and node connections.
 */
export function installAudioTrackingInBrowser() {
  const audioElements = [];
  const audioContexts = [];
  const audioTransitions = [];
  const sourceByElement = new WeakMap();
  const edges = new Map();
  const gainNodes = new Set();
  let nextAudioId = 1;

  const attachTransitionListeners = audio => {
    if (!audio || audio.__sisicTrackedId) return;
    const id = nextAudioId++;
    audio.__sisicTrackedId = id;
    let lastSrc = audio.currentSrc || audio.src || '';
    const record = eventType => {
      const currentSrc = audio.currentSrc || audio.src || '';
      if (currentSrc) lastSrc = currentSrc;
      audioTransitions.push({
        id,
        event: eventType,
        at: performance.now(),
        src: currentSrc || lastSrc,
        paused: Boolean(audio.paused),
        muted: Boolean(audio.muted),
        volume: Number(audio.volume),
        currentTime: Number(audio.currentTime),
        ended: Boolean(audio.ended),
      });
    };
    for (const eventType of ['play', 'playing', 'pause', 'ended', 'volumechange', 'emptied']) {
      audio.addEventListener(eventType, () => record(eventType));
    }
  };

  window.testAudioElements = audioElements;
  window.testAudioContexts = audioContexts;
  window.getTestAudioTransitions = () => [...audioTransitions];
  window.clearTestAudioTransitions = () => { audioTransitions.length = 0; };

  window.Audio = new Proxy(window.Audio, {
    construct(target, args) {
      const audio = Reflect.construct(target, args);
      audioElements.push(audio);
      attachTransitionListeners(audio);
      return audio;
    },
  });

  const NodeProto = window.AudioNode?.prototype;
  if (NodeProto && !NodeProto.__sisicTestTracked) {
    NodeProto.__sisicTestTracked = true;
    const origConnect = NodeProto.connect;
    const origDisconnect = NodeProto.disconnect;

    NodeProto.connect = function connectTracked(destination, ...rest) {
      const result = origConnect.call(this, destination, ...rest);
      if (destination && typeof destination === 'object') {
        let targets = edges.get(this);
        if (!targets) {
          targets = new Set();
          edges.set(this, targets);
        }
        targets.add(destination);
      }
      return result;
    };

    NodeProto.disconnect = function disconnectTracked(...args) {
      const result = origDisconnect.apply(this, args);
      if (args.length === 0) {
        edges.delete(this);
      } else if (args[0] && typeof args[0] === 'object') {
        edges.get(this)?.delete(args[0]);
      }
      return result;
    };
  }

  const wrapAudioContext = Ctor => {
    if (!Ctor) return Ctor;
    return new Proxy(Ctor, {
      construct(target, args) {
        const ctx = Reflect.construct(target, args);
        audioContexts.push(ctx);

        const origCreateMediaElementSource = ctx.createMediaElementSource?.bind(ctx);
        if (origCreateMediaElementSource) {
          ctx.createMediaElementSource = element => {
            const source = origCreateMediaElementSource(element);
            sourceByElement.set(element, { source, context: ctx });
            return source;
          };
        }

        const origCreateGain = ctx.createGain?.bind(ctx);
        if (origCreateGain) {
          ctx.createGain = () => {
            const gain = origCreateGain();
            gainNodes.add(gain);
            return gain;
          };
        }

        return ctx;
      },
    });
  };

  if (window.AudioContext) window.AudioContext = wrapAudioContext(window.AudioContext);
  if (window.webkitAudioContext) window.webkitAudioContext = wrapAudioContext(window.webkitAudioContext);

  const computeEffectiveGain = (sourceNode, destinationNode) => {
    const visited = new Map();
    let bestGain = null;
    const visit = (node, currentGain) => {
      const isGainNode = gainNodes.has(node) || (typeof window.GainNode === 'function' && node instanceof window.GainNode);
      const nodeGain = isGainNode ? Number(node.gain?.value ?? 1) : 1;
      const effective = currentGain * (Number.isFinite(nodeGain) ? Math.max(0, nodeGain) : 0);
      if (node === destinationNode) {
        if (bestGain === null || effective > bestGain) bestGain = effective;
        return;
      }
      const prevBest = visited.get(node);
      if (prevBest !== undefined && effective <= prevBest) return;
      visited.set(node, effective);
      const nextNodes = edges.get(node);
      if (!nextNodes) return;
      for (const next of nextNodes) visit(next, effective);
    };
    visit(sourceNode, 1);
    return bestGain;
  };

  window.getTestAudioSnapshot = () => {
    const allElements = new Set([
      ...audioElements,
      ...document.querySelectorAll('audio, video'),
    ]);
    return [...allElements].map(el => {
      const attached = sourceByElement.get(el) || null;
      let graph = null;
      if (attached) {
        const effectiveGain = computeEffectiveGain(attached.source, attached.context.destination);
        graph = {
          state: attached.context.state,
          connectedToDestination: effectiveGain !== null,
          effectiveGain: effectiveGain ?? 0,
        };
      }
      return {
        src: el.currentSrc || el.src || '',
        paused: Boolean(el.paused),
        muted: Boolean(el.muted),
        volume: Number(el.volume),
        currentTime: Number(el.currentTime),
        duration: Number(el.duration),
        readyState: Number(el.readyState),
        graph,
      };
    });
  };

  window.pauseAllTestMedia = () => {
    const allElements = new Set([
      ...audioElements,
      ...document.querySelectorAll('audio, video'),
    ]);
    for (const el of allElements) {
      try {
        el.pause();
        el.muted = true;
        el.volume = 0;
      } catch {
        // Ignore elements that reject mutation during teardown.
      }
    }
    for (const ctx of audioContexts) {
      try {
        if (ctx.state === 'running') ctx.suspend?.().catch(() => {});
      } catch {
        // Ignore closed or invalid contexts.
      }
    }
  };
}

/**
 * Pauses all active media on a Playwright page before closing it.
 */
export async function pausePageMedia(page, timeoutMs = 1500) {
  if (!page || page.isClosed?.()) return;
  try {
    await Promise.race([
      page.evaluate(() => {
        if (typeof window.pauseAllTestMedia === 'function') {
          window.pauseAllTestMedia();
          return;
        }
        const elements = new Set([
          ...(window.testAudioElements || []),
          ...document.querySelectorAll('audio, video'),
        ]);
        for (const el of elements) {
          try { el.pause(); el.muted = true; el.volume = 0; } catch { /* ignore */ }
        }
        for (const ctx of window.testAudioContexts || []) {
          try { if (ctx.state === 'running') ctx.suspend?.().catch(() => {}); } catch { /* ignore */ }
        }
      }),
      delay(timeoutMs),
    ]);
  } catch {
    // Page may already be closed or navigated away.
  }
}

/**
 * Idempotently settles/cancels in-flight page creations, pauses media on every
 * tracked page, closes all tabs, and terminates the Vite dev server (SIGTERM then SIGKILL fallback).
 */
export function createSessionCleaner({ pages, pendingPages, server, pauseTimeoutMs = 1500, killTimeoutMs = 2000 }) {
  let cleanupPromise = null;
  let closing = false;
  const trackedPages = pages || [];
  const pending = pendingPages || new Set();

  const closeTrackedPage = async page => {
    await pausePageMedia(page, pauseTimeoutMs);
    if (!page?.isClosed?.()) {
      await Promise.race([page.close(), delay(pauseTimeoutMs)]).catch(() => {});
    }
  };

  async function openPage(context) {
    if (closing) {
      throw new Error('Session cleanup already in progress; page creation cancelled');
    }
    const creation = (async () => {
      if (closing) return null;
      const page = await context.newPage();
      if (closing) {
        await closeTrackedPage(page);
        return null;
      }
      if (!trackedPages.includes(page)) trackedPages.push(page);
      return page;
    })();
    const settled = creation.catch(() => null);
    pending.add(settled);
    try {
      const page = await creation;
      if (!page) {
        throw new Error('Session cleanup started while page creation was in flight');
      }
      return page;
    } finally {
      pending.delete(settled);
    }
  }

  function cleanup() {
    if (cleanupPromise) return cleanupPromise;
    closing = true;
    cleanupPromise = (async () => {
      while (pending.size > 0) {
        const snapshot = [...pending];
        const results = await Promise.allSettled(snapshot);
        for (const entry of results) {
          if (entry.status === 'fulfilled' && entry.value && !trackedPages.includes(entry.value)) {
            trackedPages.push(entry.value);
          }
        }
      }
      const openPages = [...trackedPages];
      await Promise.allSettled(openPages.map(closeTrackedPage));
      if (server && server.exitCode === null && server.signalCode === null) {
        const exited = new Promise(resolve => server.once('exit', resolve));
        try { server.kill('SIGTERM'); } catch { /* already exited */ }
        await Promise.race([exited, delay(killTimeoutMs)]);
        if (server.exitCode === null && server.signalCode === null) {
          try { server.kill('SIGKILL'); } catch { /* already exited */ }
          await Promise.race([exited, delay(500)]);
        }
      }
    })();
    return cleanupPromise;
  }

  cleanup.openPage = openPage;
  return cleanup;
}

/**
 * Installs SIGINT and SIGTERM handlers that run cleanup before exiting with the
 * standard signal exit code (130 for SIGINT, 143 for SIGTERM).
 * Returns an uninstall function.
 */
export function registerSignalCleanup(cleanup, { proc = process, exit = code => proc.exit(code) } = {}) {
  const signalCodes = { SIGINT: 130, SIGTERM: 143 };
  const handlers = new Map();

  for (const [signal, code] of Object.entries(signalCodes)) {
    const handler = () => {
      Promise.resolve()
        .then(() => cleanup())
        .catch(() => {})
        .finally(() => exit(code));
    };
    handlers.set(signal, handler);
    proc.on(signal, handler);
  }

  return () => {
    for (const [signal, handler] of handlers) {
      proc.off(signal, handler);
    }
  };
}
