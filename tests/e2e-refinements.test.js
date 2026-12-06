import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import {
  DEFAULT_E2E_PORT,
  assertAudibleOutput,
  buildAudioRangeResponse,
  createSessionCleaner,
  createSilentWav,
  findAudibleGraphGain,
  pausePageMedia,
  registerSignalCleanup,
  resolveE2ePort,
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

test('smoke.mjs wires signal cleanup, E2E_PORT, audible assertion, offline save/remove, and gapless auto-advance', () => {
  const smoke = readFileSync(path.join(ROOT, 'tests/e2e/smoke.mjs'), 'utf8');
  assert.match(smoke, /resolveE2ePort\(/);
  assert.doesNotMatch(smoke, /const port = 5191;/);
  assert.match(smoke, /registerSignalCleanup\(/);
  assert.match(smoke, /createSessionCleaner\(/);
  assert.match(smoke, /assertAudibleOutput\(/);
  assert.match(smoke, /offline save and remove/);
  assert.match(smoke, /gapless auto-advance/);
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

  // Verify index.html preloads only the weights used above the fold (400..800), with crossorigin, and not 900.
  const html = readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const preloadTags = [...html.matchAll(/<link\b[^>]*rel=["']preload["'][^>]*>/gi)].map(m => m[0]);
  const fontPreloads = preloadTags.filter(tag => /\bas=["']font["']/i.test(tag));
  assert.ok(fontPreloads.length > 0, 'Expected font preload links in index.html');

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
  assert.deepEqual([...preloadedWeights].sort(), ['400', '500', '600', '700', '800']);
  assert.equal(preloadedWeights.has('900'), false, 'Weight 900 is not used above the fold and must not be preloaded');
});

test('tests/e2e/recommendations.jsx passes ESLint with zero errors and warnings', async () => {
  const eslint = new ESLint({ cwd: ROOT });
  const results = await eslint.lintFiles([path.join(ROOT, 'tests/e2e/recommendations.jsx')]);
  assert.equal(results.length, 1);
  assert.equal(results[0].errorCount, 0, JSON.stringify(results[0].messages));
  assert.equal(results[0].warningCount, 0, JSON.stringify(results[0].messages));
});
