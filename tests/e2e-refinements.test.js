import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import {
  DEFAULT_E2E_PORT,
  E2E_ORIGIN_MARKER_KEY,
  E2E_ORIGIN_MARKER_VALUE,
  assertAudibleOutput,
  assertGaplessHandoff,
  buildAudioRangeResponse,
  createSessionCleaner,
  createSilentWav,
  findAudibleGraphGain,
  isAllowedTestOrigin,
  pausePageMedia,
  registerSignalCleanup,
  resolveE2eOrigin,
  resolveE2ePort,
  validateE2eStorageReset,
} from './e2e/helpers.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('resolveE2ePort defaults to 5191, honors E2E_PORT, and rejects invalid values', () => {
  assert.equal(DEFAULT_E2E_PORT, 5191);
  assert.equal(resolveE2ePort({}), 5191);
  assert.equal(resolveE2ePort({ E2E_PORT: '  ' }), 5191);
  assert.equal(resolveE2ePort({ E2E_PORT: '5197' }), 5197);
  for (const bad of ['0', '65536', '-5', 'abc', '51.5']) {
    assert.throws(() => resolveE2ePort({ E2E_PORT: bad }), RangeError);
  }
});

test('pausePageMedia and createSessionCleaner pause media before closing tabs and stop Vite', async () => {
  const events = [];
  const openPage = {
    isClosed: () => false,
    async evaluate() { events.push('pause'); },
    async close() { events.push('close'); },
  };
  const alreadyClosedPage = {
    isClosed: () => true,
    async evaluate() { events.push('should-not-pause-closed'); },
    async close() { events.push('should-not-close-closed'); },
  };
  await pausePageMedia(alreadyClosedPage, 50);

  const server = new EventEmitter();
  server.exitCode = null;
  server.signalCode = null;
  const killedSignals = [];
  server.kill = sig => {
    killedSignals.push(sig);
    if (sig === 'SIGKILL') {
      server.signalCode = 'SIGKILL';
      server.emit('exit', null, 'SIGKILL');
    }
  };

  const cleanup = createSessionCleaner({
    pages: [openPage, alreadyClosedPage],
    server,
    pauseTimeoutMs: 100,
    killTimeoutMs: 20,
  });

  // Idempotent: concurrent calls share one teardown pass.
  await Promise.all([cleanup(), cleanup()]);

  assert.deepEqual(events, ['pause', 'close']);
  assert.deepEqual(killedSignals, ['SIGTERM', 'SIGKILL']);
});

test('registerSignalCleanup handles SIGINT (130) and SIGTERM (143) and unregisters cleanly', async () => {
  const proc = new EventEmitter();
  proc.off = proc.removeListener.bind(proc);
  const calls = [];
  const exits = [];

  const unregister = registerSignalCleanup(
    async () => { calls.push('cleaned'); },
    { proc, exit: code => exits.push(code) },
  );

  proc.emit('SIGINT');
  await new Promise(resolve => setTimeout(resolve, 20));
  proc.emit('SIGTERM');
  await new Promise(resolve => setTimeout(resolve, 20));

  assert.deepEqual(calls, ['cleaned', 'cleaned']);
  assert.deepEqual(exits, [130, 143]);

  unregister();
  proc.emit('SIGINT');
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(calls.length, 2);
});

test('findAudibleGraphGain computes path gains and detects muted/disconnected graphs', () => {
  const src = { id: 'src' };
  const gainA = { id: 'gainA' };
  const gainB = { id: 'gainB' };
  const dst = { id: 'dst' };

  const edges = new Map([
    [src, new Set([gainA])],
    [gainA, new Set([gainB])],
    [gainB, new Set([dst])],
  ]);
  const gains = new Map([[gainA, 0.5], [gainB, 0.8]]);
  assert.ok(Math.abs(findAudibleGraphGain({ sourceNode: src, destinationNode: dst, edges, gains }) - 0.4) < 1e-9);

  gains.set(gainB, 0);
  assert.equal(findAudibleGraphGain({ sourceNode: src, destinationNode: dst, edges, gains }), 0);

  edges.get(gainB).delete(dst);
  assert.equal(findAudibleGraphGain({ sourceNode: src, destinationNode: dst, edges, gains }), null);
});

test('assertAudibleOutput validates unmuted volume>0 and running connected Web Audio graph gain>0', () => {
  assertAudibleOutput([{ src: 'a.mp3', paused: false, muted: false, volume: 0.75, graph: null }]);
  assertAudibleOutput([{
    src: 'a.mp3',
    paused: false,
    muted: false,
    volume: 1,
    graph: { state: 'running', connectedToDestination: true, effectiveGain: 0.5 },
  }]);

  assert.throws(() => assertAudibleOutput([{ paused: true, muted: false, volume: 1 }]), /at least one playing/);
  assert.throws(() => assertAudibleOutput([{ paused: false, muted: true, volume: 1 }]), /must not be muted/);
  assert.throws(() => assertAudibleOutput([{ paused: false, muted: false, volume: 0 }]), /volume > 0/);
  assert.throws(() => assertAudibleOutput([{
    paused: false,
    muted: false,
    volume: 1,
    graph: { state: 'suspended', connectedToDestination: true, effectiveGain: 1 },
  }]), /AudioContext must be running/);
  assert.throws(() => assertAudibleOutput([{
    paused: false,
    muted: false,
    volume: 1,
    graph: { state: 'running', connectedToDestination: false, effectiveGain: 0 },
  }]), /connected to destination/);
  assert.throws(() => assertAudibleOutput([{
    paused: false,
    muted: false,
    volume: 1,
    graph: { state: 'running', connectedToDestination: true, effectiveGain: 0 },
  }]), /gain > 0/);
});

test('buildAudioRangeResponse serves full 200 and byte-range 206 responses for WAV fixtures', () => {
  const wav = createSilentWav(1);
  const full = buildAudioRangeResponse(wav, undefined);
  assert.equal(full.status, 200);
  assert.equal(full.headers['Accept-Ranges'], 'bytes');
  assert.equal(full.body.length, wav.length);

  const partial = buildAudioRangeResponse(wav, 'bytes=10-29');
  assert.equal(partial.status, 206);
  assert.equal(partial.headers['Content-Range'], `bytes 10-29/${wav.length}`);
  assert.equal(partial.headers['Content-Length'], '20');
  assert.deepEqual(partial.body, wav.subarray(10, 30));

  const suffix = buildAudioRangeResponse(wav, 'bytes=-16');
  assert.equal(suffix.status, 206);
  assert.equal(suffix.body.length, 16);
  assert.deepEqual(suffix.body, wav.subarray(wav.length - 16));
});

test('smoke.mjs wires signal cleanup, E2E_PORT, safe origin guard, audible assertion, offline save/remove, and gapless handoff', () => {
  const smoke = readFileSync(path.join(ROOT, 'tests/e2e/smoke.mjs'), 'utf8');
  assert.match(smoke, /resolveE2ePort\(/);
  assert.match(smoke, /resolveE2eOrigin\(/);
  assert.match(smoke, /resetE2eOriginStorage\(/);
  assert.doesNotMatch(smoke, /const port = 5191;/);
  assert.match(smoke, /registerSignalCleanup\(/);
  assert.match(smoke, /createSessionCleaner\(/);
  assert.match(smoke, /cleanup\.openPage\(/);
  assert.match(smoke, /assertAudibleOutput\(/);
  assert.match(smoke, /assertGaplessHandoff\(/);
  assert.match(smoke, /offline save and remove/);
  assert.match(smoke, /gapless auto-advance/);
});

test('resolveE2eOrigin and validateE2eStorageReset protect real/non-empty origins without the E2E marker', () => {
  assert.equal(resolveE2eOrigin({}, 5197), 'http://localhost:5197');
  assert.equal(resolveE2eOrigin({ E2E_ORIGIN: 'http://localhost:5197/' }, 5197), 'http://localhost:5197');
  assert.equal(resolveE2eOrigin({ E2E_ORIGIN: 'http://127.0.0.1:5197' }, 5197), 'http://127.0.0.1:5197');
  assert.throws(() => resolveE2eOrigin({ E2E_ORIGIN: 'https://sisic-music.pages.dev' }, 5197), /non-http|non-local/);
  assert.throws(() => resolveE2eOrigin({ E2E_ORIGIN: 'http://localhost:5173' }, 5197), /expected E2E port 5197/);

  assert.equal(isAllowedTestOrigin('http://localhost:5197', 5197).ok, true);
  assert.equal(isAllowedTestOrigin('http://sisic-e2e.localhost:5197', 5197).ok, false);
  assert.equal(isAllowedTestOrigin('http://127.0.0.1:5197', 5197).ok, true);
  assert.equal(isAllowedTestOrigin('https://localhost:5197', 5197).ok, false);
  assert.equal(isAllowedTestOrigin('http://example.com:5197', 5197).ok, false);

  // Empty test origin is safe to initialize.
  const emptyDecision = validateE2eStorageReset({
    origin: 'http://localhost:5197',
    expectedPort: 5197,
    state: { localStorageKeys: [], sessionStorageKeys: [], cacheNames: [], databaseNames: [] },
  });
  assert.equal(emptyDecision.ok, true);
  assert.equal(emptyDecision.empty, true);

  // Marked test origin is safe to clear and re-stamp.
  const markedDecision = validateE2eStorageReset({
    origin: 'http://localhost:5197',
    expectedPort: 5197,
    state: {
      localStorageKeys: [E2E_ORIGIN_MARKER_KEY, 'sisic:queue-state:v2'],
      markerValue: E2E_ORIGIN_MARKER_VALUE,
      sessionStorageKeys: [],
      cacheNames: ['sisic-offline-audio-v1'],
      databaseNames: ['SisicMusicDB'],
    },
  });
  assert.equal(markedDecision.ok, true);
  assert.equal(markedDecision.marked, true);

  // Non-empty origin without the E2E marker must abort instead of clearing.
  const unsafeDecision = validateE2eStorageReset({
    origin: 'http://localhost:5197',
    expectedPort: 5197,
    state: {
      localStorageKeys: ['sisic_drive_authorized'],
      markerValue: null,
      sessionStorageKeys: [],
      cacheNames: ['sisic-offline-audio-v1'],
      databaseNames: ['SisicMusicDB'],
    },
  });
  assert.equal(unsafeDecision.ok, false);
  assert.match(unsafeDecision.reason, /Refusing to clear non-empty origin/);
  assert.match(unsafeDecision.reason, /sisic-e2e-origin/);

  // Uninspectable IndexedDB without marker also aborts safely.
  const uninspectable = validateE2eStorageReset({
    origin: 'http://localhost:5197',
    expectedPort: 5197,
    state: {
      localStorageKeys: [],
      markerValue: null,
      sessionStorageKeys: [],
      cacheNames: [],
      databaseNames: [],
      canInspectDatabases: false,
    },
  });
  assert.equal(uninspectable.ok, false);
});

test('createSessionCleaner settles in-flight newPage() calls and closes late tabs on cleanup', async () => {
  const events = [];
  let resolveLatePage;
  const latePage = {
    isClosed: () => false,
    async evaluate() { events.push('pause-late'); },
    async close() { events.push('close-late'); },
  };
  const context = {
    newPage() {
      events.push('start-newPage');
      return new Promise(resolve => { resolveLatePage = () => resolve(latePage); });
    },
  };
  const pages = [];
  const cleanup = createSessionCleaner({ pages, pauseTimeoutMs: 10, killTimeoutMs: 50 });
  const proc = new EventEmitter();
  const exits = [];
  const unregister = registerSignalCleanup(cleanup, { proc, exit: code => exits.push(code) });

  const inFlight = cleanup.openPage(context);
  await new Promise(resolve => setTimeout(resolve, 10));

  proc.emit('SIGTERM');
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.deepEqual(exits, []);
  const cleanupTask = cleanup();
  // Starting another page after cleanup begins must be cancelled immediately.
  await assert.rejects(() => cleanup.openPage(context), /cancelled/i);

  resolveLatePage();
  await assert.rejects(() => inFlight, /Session cleanup started/);
  await cleanupTask;
  await new Promise(resolve => setImmediate(resolve));
  unregister();

  assert.deepEqual(events, ['start-newPage', 'pause-late', 'close-late']);
  assert.equal(pages.length, 0);
  assert.deepEqual(exits, [143]);
});

test('assertGaplessHandoff accepts silent pre-roll + timely unmute and rejects fallback playback', () => {
  const gaplessTransitions = [
    { id: 2, event: 'volumechange', at: 1000, src: 'track2.mp3', paused: true, muted: true, volume: 0 },
    { id: 2, event: 'play', at: 1002, src: 'track2.mp3', paused: false, muted: true, volume: 0 },
    { id: 1, event: 'ended', at: 1120, src: 'track1.mp3', paused: true, muted: false, volume: 1 },
    { id: 2, event: 'volumechange', at: 1121, src: 'track2.mp3', paused: false, muted: false, volume: 1 },
  ];
  const stats = assertGaplessHandoff(gaplessTransitions, { previousSrc: 'track1.mp3', nextSrc: 'track2.mp3', maxGapMs: 250 });
  assert.equal(stats.gapMs, 1);

  // Ordinary end-of-track fallback: track1 ends first, track2 starts directly at volume 1 without silent pre-roll.
  const fallbackTransitions = [
    { id: 1, event: 'ended', at: 1120, src: 'track1.mp3', paused: true, muted: false, volume: 1 },
    { id: 2, event: 'play', at: 1140, src: 'track2.mp3', paused: false, muted: false, volume: 1 },
  ];
  assert.throws(
    () => assertGaplessHandoff(fallbackTransitions, { previousSrc: 'track1.mp3', nextSrc: 'track2.mp3', maxGapMs: 250 }),
    /never pre-rolled silently/,
  );

  // Exceeding continuity bound also fails even with pre-roll.
  const slowHandoff = [
    { id: 2, event: 'play', at: 1000, src: 'track2.mp3', paused: false, muted: true, volume: 0 },
    { id: 1, event: 'ended', at: 1100, src: 'track1.mp3', paused: true, muted: false, volume: 1 },
    { id: 2, event: 'volumechange', at: 1400, src: 'track2.mp3', paused: false, muted: false, volume: 1 },
  ];
  assert.throws(
    () => assertGaplessHandoff(slowHandoff, { previousSrc: 'track1.mp3', nextSrc: 'track2.mp3', maxGapMs: 250 }),
    /exceeded 250ms/,
  );
});

test('fonts use font-display: swap, match used CSS weights, and preload only above-the-fold weights', () => {
  const css = readFileSync(path.join(ROOT, 'src/obsidian-studio.css'), 'utf8');
  const faceBlocks = [...css.matchAll(/@font-face\s*\{([^}]+)\}/g)].map(m => m[1]);
  assert.ok(faceBlocks.length >= 5, 'Expected @font-face declarations in src/obsidian-studio.css');

  const declaredWeights = new Set();
  const declaredFiles = new Set();
  for (const block of faceBlocks) {
    assert.match(block, /font-display:\s*swap\s*;/);
    const weight = block.match(/font-weight:\s*(\d+)\s*;/)?.[1];
    const url = block.match(/url\(["']?([^"')]+)["']?\)/)?.[1];
    assert.ok(weight, 'Expected font-weight in @font-face');
    assert.ok(url?.startsWith('/fonts/'), `Expected self-hosted /fonts/ URL, got ${url}`);
    const fileName = path.basename(url);
    assert.ok(existsSync(path.join(ROOT, 'public/fonts', fileName)), `Missing font file ${fileName}`);
    declaredWeights.add(weight);
    declaredFiles.add(fileName);
  }

  const diskWoff2 = readdirSync(path.join(ROOT, 'public/fonts')).filter(f => f.endsWith('.woff2'));
  assert.deepEqual([...diskWoff2].sort(), [...declaredFiles].sort(), 'Every .woff2 in public/fonts must match @font-face');

  // Verify every declared non-400 weight is actually referenced by CSS font-weight rules in src/.
  const srcCss = readdirSync(path.join(ROOT, 'src'))
    .filter(f => f.endsWith('.css'))
    .map(f => readFileSync(path.join(ROOT, 'src', f), 'utf8').replace(/@font-face\s*\{[^}]+\}/g, ''))
    .join('\n');
  for (const weight of declaredWeights) {
    if (weight === '400') continue;
    assert.match(srcCss, new RegExp(`font-weight:\\s*${weight}\\b`), `Weight ${weight} is declared in @font-face but unused in src/*.css`);
  }

  // Verify index.html preloads only the 1-2 dominant first-screen weights (400 and 600), with crossorigin, leaving 500/700/800/900 lazy.
  const html = readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const preloadTags = [...html.matchAll(/<link\b[^>]*rel=["']preload["'][^>]*>/gi)].map(m => m[0]);
  const fontPreloads = preloadTags.filter(tag => /\bas=["']font["']/i.test(tag));
  assert.ok(fontPreloads.length >= 1 && fontPreloads.length <= 2, `Expected 1-2 font preloads in index.html, got ${fontPreloads.length}`);

  const preloadedWeights = new Set();
  for (const tag of fontPreloads) {
    assert.match(tag, /\bcrossorigin\b/i, `Font preload missing crossorigin: ${tag}`);
    const href = tag.match(/\bhref=["']([^"']+)["']/i)?.[1] || '';
    const fileName = path.basename(href);
    assert.ok(declaredFiles.has(fileName), `Preloaded font ${fileName} has no matching @font-face`);
    const weightMatch = fileName.match(/-(\d{3})-/);
    assert.ok(weightMatch);
    preloadedWeights.add(weightMatch[1]);
  }
  assert.deepEqual([...preloadedWeights].sort(), ['400', '600']);
  for (const lazyWeight of ['500', '700', '800', '900']) {
    assert.equal(preloadedWeights.has(lazyWeight), false, `Weight ${lazyWeight} should stay lazy rather than preloaded`);
  }
});

test('tests/e2e/recommendations.jsx passes ESLint with zero errors and warnings', async () => {
  const eslint = new ESLint({ cwd: ROOT });
  const results = await eslint.lintFiles([path.join(ROOT, 'tests/e2e/recommendations.jsx')]);
  assert.equal(results.length, 1);
  assert.equal(results[0].errorCount, 0, JSON.stringify(results[0].messages));
  assert.equal(results[0].warningCount, 0, JSON.stringify(results[0].messages));
});
