import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

export const DEFAULT_E2E_PORT = 5191;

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
 * Browser init script injected via page.addInitScript to track HTMLAudioElements,
 * AudioContexts, MediaElementAudioSourceNodes, GainNodes, and node connections.
 */
export function installAudioTrackingInBrowser() {
  const audioElements = [];
  const audioContexts = [];
  const sourceByElement = new WeakMap();
  const edges = new Map();
  const gainNodes = new Set();

  window.testAudioElements = audioElements;
  window.testAudioContexts = audioContexts;

  window.Audio = new Proxy(window.Audio, {
    construct(target, args) {
      const audio = Reflect.construct(target, args);
      audioElements.push(audio);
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
 * Idempotently pauses media on every tracked page, closes all tabs, and terminates
 * the Vite dev server (SIGTERM then SIGKILL fallback).
 */
export function createSessionCleaner({ pages, server, pauseTimeoutMs = 1500, killTimeoutMs = 2000 }) {
  let cleanupPromise = null;

  return function cleanup() {
    if (cleanupPromise) return cleanupPromise;
    cleanupPromise = (async () => {
      const openPages = [...(pages || [])];
      await Promise.allSettled(
        openPages.map(async page => {
          await pausePageMedia(page, pauseTimeoutMs);
          if (!page?.isClosed?.()) {
            await Promise.race([page.close(), delay(pauseTimeoutMs)]).catch(() => {});
          }
        }),
      );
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
  };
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
