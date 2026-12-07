import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from '/Users/sidslaptop/dev/node_modules/playwright/index.mjs';

// Use a fresh, local-only test credential and a separate origin from the user's app.
const token = randomBytes(32).toString('hex');
const port = 5191;
const base = `http://localhost:${port}`;
const cacheDir = await mkdtemp(join(tmpdir(), 'sisic-e2e-vite-'));
const server = spawn(process.execPath, ['node_modules/vite/bin/vite.js', '--configLoader', 'runner', '--port', String(port), '--strictPort'], {
  env: { ...process.env, SISIC_VITE_CACHE_DIR: cacheDir, VITE_AGENT_TEST_TOKEN: token, VITE_AGENT_TEST_TOKEN_SHA256: '' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
const pages = [];
let passed = 0;
let failed = 0;
const check = async (name, fn) => {
  try { await fn(); passed++; console.log(`PASS ${name}`); }
  catch (error) { failed++; console.error(`FAIL ${name}: ${error.message.replaceAll(token, '[redacted]')}`); }
};
const assertAudible = async page => {
  const output = await page.evaluate(() => window.testAudibleState());
  assert.ok(output.length, 'No audio element is playing');
  for (const state of output) {
    assert.equal(state.muted, false, `Playing audio is muted: ${JSON.stringify(state)}`);
    assert.ok(state.volume > 0, `Playing audio has zero volume: ${JSON.stringify(state)}`);
    if (state.context) {
      assert.equal(state.context, 'running', `Audio context is not running: ${JSON.stringify(state)}`);
      assert.ok(state.graphAudible, `Audio graph has no audible path: ${JSON.stringify(state)}`);
    }
  }
};

// The seed references optional MP3 files; serve a quiet 440 Hz PCM fixture.
function wav() {
  const rate = 8000, samples = rate * 600;
  const b = Buffer.alloc(44 + samples * 2);
  b.write('RIFF', 0); b.writeUInt32LE(b.length - 8, 4); b.write('WAVEfmt ', 8);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i++) b.writeInt16LE(Math.round(1000 * Math.sin(2 * Math.PI * 440 * i / rate)), 44 + i * 2);
  return b;
}

try {
  let ready = false;
  server.stdout.on('data', chunk => { if (String(chunk).includes('Local:')) ready = true; });
  server.stderr.resume();
  for (let i = 0; i < 100; i++) {
    if (server.exitCode !== null) throw new Error('Vite could not start on the test port');
    if (ready) break;
    if (i === 99) throw new Error('Vite startup timed out');
    await delay(100);
  }
  const browser = await chromium.connectOverCDP('http://127.0.0.1:9333');
  const page = await browser.contexts()[0].newPage(); pages.push(page);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  await page.addInitScript(() => {
    window.testAudioElements = [];
    window.testAudioGraphs = new Map();
    const connections = new WeakMap();
    const connect = AudioNode.prototype.connect;
    const disconnect = AudioNode.prototype.disconnect;
    AudioNode.prototype.connect = function(destination, ...args) {
      const result = connect.call(this, destination, ...args);
      if (destination instanceof AudioNode) {
        if (!connections.has(this)) connections.set(this, new Set());
        connections.get(this).add(destination);
      }
      return result;
    };
    AudioNode.prototype.disconnect = function(...args) {
      const result = disconnect.call(this, ...args);
      if (!args.length) connections.delete(this);
      else if (args[0] instanceof AudioNode) connections.get(this)?.delete(args[0]);
      return result;
    };
    const createSource = AudioContext.prototype.createMediaElementSource;
    AudioContext.prototype.createMediaElementSource = function(element) {
      const source = createSource.call(this, element);
      window.testAudioGraphs.set(element, {context: this, source});
      return source;
    };
    window.testAudibleState = () => window.testAudioElements.filter(audio => !audio.paused).map(audio => {
      const graph = window.testAudioGraphs.get(audio);
      const hasAudiblePath = (node, seen = new Set()) => {
        if (seen.has(node) || (node instanceof GainNode && node.gain.value <= 0)) return false;
        if (node === graph.context.destination) return true;
        seen.add(node);
        return [...(connections.get(node) || [])].some(next => hasAudiblePath(next, new Set(seen)));
      };
      return {muted: audio.muted, volume: audio.volume, context: graph?.context.state,
        graphAudible: graph ? hasAudiblePath(graph.source) : true};
    });
    window.Audio = new Proxy(window.Audio, { construct(target, args) {
      const audio = Reflect.construct(target, args);
      window.testAudioElements.push(audio);
      return audio;
    } });
  });
  await page.route('**/qa-audio/*.mp3', route => route.fulfill({ status: 200, contentType: 'audio/wav', body: wav() }));
  await page.goto(`${base}/?test-token=${token}`, { waitUntil: 'domcontentloaded' });
  await check('app and synthetic library', async () => {
    await page.getByText('Agent test session active', { exact: false }).waitFor();
    await page.getByRole('button', { name: /Play Pluto Projector/ }).first().waitFor();
    assert.deepEqual(errors, []);
  });
  await check('keyboard playback and progress', async () => {
    const track = page.getByRole('button', { name: /Play Pluto Projector/ }).first();
    await track.focus(); await page.keyboard.press('Enter');
    await page.waitForFunction(() => window.testAudioElements.some(audio => !audio.paused), null, {timeout: 30000, polling: 250}).catch(async () => { throw new Error(`Audio did not start: ${JSON.stringify(await page.evaluate(() => window.testAudioElements.map(a => ({paused: a.paused, time: a.currentTime, duration: a.duration, ready: a.readyState}))))}`); });
    const {index, before} = await page.evaluate(() => {
      const index = window.testAudioElements.findIndex(audio => !audio.paused);
      return {index, before: window.testAudioElements[index].currentTime};
    });
    await page.waitForFunction(({index, before}) => window.testAudioElements[index].currentTime > before + 0.25, {index, before}, {timeout: 30000, polling: 250}).catch(() => { throw new Error('Audio did not advance'); });
    await assertAudible(page);
    await page.keyboard.press('Tab');
    assert.notEqual(await page.evaluate(() => document.activeElement?.tagName), 'BODY');
    await page.locator('body').click({position: {x: 3, y: 3}});
    await page.keyboard.press('Space');
    await page.getByRole('button', {name: 'Play', exact: true}).first().waitFor();
  });
  await check('recommendations modal result list', async () => {
    await page.getByRole('button', {name: /(?:Play|Resume) Pluto Projector/}).first().click({button: 'right'});
    await page.getByRole('menuitem', {name: 'Similar songs'}).click();
    const dialog = page.getByRole('dialog', {name: 'More Like This'});
    await dialog.locator('.recommendation-card').first().waitFor();
    assert.ok(await dialog.locator('.recommendation-card').count() > 0);
    await page.getByRole('button', {name: 'Close recommendations'}).click();
  });
  await check('recommendations loading and missing seed vector', async () => {
    const modalPage = await page.context().newPage(); pages.push(modalPage);
    await modalPage.route('**/src/services/gemmaVectors.js*', async route => {
      // Keep the real module's other exports; override only the two functions under test.
      const original = await (await route.fetch()).text();
      const body = original
        .replace(/export\s+async\s+function\s+loadPreferredSongVectors\b/, 'async function realLoadPreferredSongVectors')
        .replace(/export\s+function\s+gemmaNeighbors\b/, 'function realGemmaNeighbors')
        + `\nexport function loadPreferredSongVectors() { return new Promise(resolve => { window.resolveVectors = resolve; }); }
export function gemmaNeighbors() { return []; }\n`;
      assert.ok(body.includes('realLoadPreferredSongVectors') && body.includes('realGemmaNeighbors'), 'gemmaVectors stub did not apply');
      await route.fulfill({contentType: 'text/javascript', body});
    });
    await modalPage.goto(`${base}/tests/e2e/recommendations.html`);
    const dialog = modalPage.getByRole('dialog', {name: 'More Like This'});
    await dialog.getByRole('status').getByText('Finding similar songs…').waitFor();
    await modalPage.waitForFunction(() => typeof window.resolveVectors === 'function');
    await modalPage.evaluate(() => window.resolveVectors({rows: []}));
    await dialog.getByText('No recommendations found in your library yet.').waitFor();
    await modalPage.waitForFunction(() => window.impressionCount === 1);
    await modalPage.evaluate(() => { window.resolveVectors = null; });
    await modalPage.getByRole('button', {name: 'Use full synthetic library'}).click({force: true});
    await dialog.locator('.recommendation-card').first().waitFor();
    await modalPage.waitForFunction(() => typeof window.resolveVectors === 'function');
    await modalPage.evaluate(() => window.resolveVectors({rows: []}));
    await modalPage.waitForFunction(() => window.impressionCount === 2);
    assert.equal(await dialog.locator('.recommendation-card').count(), 7);
    await modalPage.close();
  });
  await check('mobile viewport', async () => {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setDeviceMetricsOverride', {width: 375, height: 812, deviceScaleFactor: 1, mobile: true});
    assert.equal(await page.evaluate(() => innerWidth), 375);
    await page.getByRole('button', {name: 'More navigation options'}).waitFor();
    await cdp.send('Emulation.clearDeviceMetricsOverride'); await cdp.detach();
  });
  await check('failed lazy module offers retry', async () => {
    await page.route('**/src/components/EqualizerModal.jsx*', route => route.abort());
    await page.getByRole('button', {name: 'Open audio equalizer'}).click();
    await page.getByRole('button', {name: 'Retry', exact: true}).waitFor({timeout: 10000});
  });
  console.log(`${passed} passed, ${failed} failed`);
  if (failed) process.exitCode = 1;
} catch (error) {
  console.error(`FAIL: ${error.message.replaceAll(token, '[redacted]')}`);
  process.exitCode = 1;
} finally {
  await Promise.allSettled(pages.map(page => page.close()));
  if (server.exitCode === null && server.signalCode === null) {
    const exited = new Promise(resolve => server.once('exit', resolve));
    server.kill('SIGTERM');
    await Promise.race([exited, delay(2000)]);
    if (server.exitCode === null && server.signalCode === null) { server.kill('SIGKILL'); await exited; }
  }
  await rm(cacheDir, {recursive: true, force: true});
}
// Disconnect from CDP without closing the shared browser.
process.exit(process.exitCode || 0);
