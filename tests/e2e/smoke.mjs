import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { chromium } from '/Users/sidslaptop/dev/node_modules/playwright/index.mjs';
import {
  assertAudibleOutput,
  assertGaplessHandoff,
  buildAudioRangeResponse,
  createSessionCleaner,
  createSilentWav,
  installAudioTrackingInBrowser,
  registerSignalCleanup,
  resetE2eOriginStorage,
  resolveE2eOrigin,
  resolveE2ePort,
} from './helpers.mjs';

// Use a fresh, local-only test credential and an isolated origin from the user's app.
const token = randomBytes(32).toString('hex');
const port = resolveE2ePort();
const base = resolveE2eOrigin(process.env, port);
const server = spawn(process.execPath, ['node_modules/vite/bin/vite.js', '--port', String(port), '--strictPort'], {
  env: { ...process.env, VITE_AGENT_TEST_TOKEN: token, VITE_AGENT_TEST_TOKEN_SHA256: '' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
const pages = [];
const cleanup = createSessionCleaner({ pages, server });
const unregisterSignals = registerSignalCleanup(cleanup);
const silentWav = createSilentWav(30);

let passed = 0;
let failed = 0;
const check = async (name, fn) => {
  try { await fn(); passed++; console.log(`PASS ${name}`); }
  catch (error) { failed++; console.error(`FAIL ${name}: ${error.message.replaceAll(token, '[redacted]')}`); }
};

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
  const page = await cleanup.openPage(browser.contexts()[0]);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  await page.addInitScript(installAudioTrackingInBrowser);
  // The dev server also offers this Mac's real library copy; the made-up songs must stay the only ones.
  await page.route('**/@sisic-dev-cache/snapshot', route => route.fulfill({ json: {} }));
  await page.route('**/qa-audio/*.mp3', route => {
    const response = buildAudioRangeResponse(silentWav, route.request().headers().range);
    return route.fulfill(response);
  });
  // Verify the origin is a safe local test origin (empty or E2E-marked) before clearing prior state.
  await page.goto(`${base}/favicon.svg`, { waitUntil: 'domcontentloaded' });
  await resetE2eOriginStorage(page, { expectedPort: port });
  await page.goto(`${base}/?test-token=${token}`, { waitUntil: 'domcontentloaded' });

  await check('app and synthetic library', async () => {
    await page.getByText('Agent test session active', { exact: false }).waitFor();
    await page.getByRole('button', { name: /Play Pluto Projector/ }).first().waitFor();
    assert.deepEqual(errors, []);
  });

  await check('first-screen font preloads', async () => {
    const weights = await page.evaluate(() => {
      const counts = {};
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const node = walker.currentNode;
        if (!node.textContent.trim()) continue;
        const element = node.parentElement;
        const style = getComputedStyle(element);
        const rect = element.getBoundingClientRect();
        if (!style.fontFamily.toLowerCase().includes('inter') || style.visibility !== 'visible' || style.display === 'none'
          || rect.width === 0 || rect.height === 0 || rect.bottom <= 0 || rect.top >= innerHeight || rect.right <= 0 || rect.left >= innerWidth) continue;
        counts[style.fontWeight] = (counts[style.fontWeight] || 0) + node.textContent.trim().length;
      }
      return counts;
    });
    console.log(`First-screen Inter weights (visible text characters): ${JSON.stringify(weights)}`);
    for (const weight of ['400', '600']) assert.ok(weights[weight], `Preloaded weight ${weight} is absent from visible first-screen Inter text`);
  });

  await check('keyboard playback and progress', async () => {
    const track = page.getByRole('button', { name: /Play Pluto Projector/ }).first();
    await track.focus(); await page.keyboard.press('Enter');
    await page.waitForFunction(() => window.testAudioElements.some(audio => !audio.paused), null, { timeout: 30000, polling: 250 })
      .catch(async () => { throw new Error(`Audio did not start: ${JSON.stringify(await page.evaluate(() => window.getTestAudioSnapshot()))}`); });
    assertAudibleOutput(await page.evaluate(() => window.getTestAudioSnapshot()), 'keyboard playback');
    const { index, before } = await page.evaluate(() => {
      const index = window.testAudioElements.findIndex(audio => !audio.paused);
      return { index, before: window.testAudioElements[index].currentTime };
    });
    await page.waitForFunction(({ index, before }) => window.testAudioElements[index].currentTime > before + 0.25, { index, before }, { timeout: 30000, polling: 250 })
      .catch(() => { throw new Error('Audio did not advance'); });
    await page.keyboard.press('Tab');
    assert.notEqual(await page.evaluate(() => document.activeElement?.tagName), 'BODY');
    await page.locator('body').click({ position: { x: 3, y: 3 } });
    await page.keyboard.press('Space');
    await page.getByRole('button', { name: 'Play', exact: true }).first().waitFor();
  });

  await check('recommendations modal result list', async () => {
    await page.getByRole('button', { name: /(?:Play|Resume) Pluto Projector/ }).first().click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Similar songs' }).click();
    const dialog = page.getByRole('dialog', { name: 'Similar songs' });
    await dialog.locator('.recommendation-card').first().waitFor();
    assert.ok(await dialog.locator('.recommendation-card').count() > 0);
    await page.getByRole('button', { name: 'Close similar songs' }).click();
  });

  await check('recommendations loading and missing seed vector', async () => {
    const modalPage = await cleanup.openPage(page.context());
    await modalPage.addInitScript(installAudioTrackingInBrowser);
    await modalPage.route('**/src/services/gemmaVectors.js*', async route => {
      // Keep the real module's other exports; override only the two functions under test.
      const original = await (await route.fetch()).text();
      const body = original
        .replace(/export\s+async\s+function\s+loadPreferredSongVectors\b/, 'async function realLoadPreferredSongVectors')
        .replace(/export\s+function\s+gemmaNeighbors\b/, 'function realGemmaNeighbors')
        + `\nexport function loadPreferredSongVectors() { return new Promise(resolve => { window.resolveVectors = resolve; }); }
export function gemmaNeighbors() { return []; }\n`;
      assert.ok(body.includes('realLoadPreferredSongVectors') && body.includes('realGemmaNeighbors'), 'gemmaVectors stub did not apply');
      await route.fulfill({ contentType: 'text/javascript', body });
    });
    await modalPage.goto(`${base}/tests/e2e/recommendations.html`);
    const dialog = modalPage.getByRole('dialog', { name: 'Similar songs' });
    await dialog.getByRole('status').getByText('Finding similar songs…').waitFor();
    await modalPage.waitForFunction(() => typeof window.resolveVectors === 'function');
    await modalPage.evaluate(() => window.resolveVectors({ rows: [] }));
    await dialog.getByRole('heading', { name: 'Nothing similar yet' }).waitFor();
    await modalPage.waitForFunction(() => window.impressionCount === 1);
    await modalPage.evaluate(() => { window.resolveVectors = null; });
    await modalPage.getByRole('button', { name: 'Use full synthetic library' }).click({ force: true });
    await dialog.locator('.recommendation-card').first().waitFor();
    await modalPage.waitForFunction(() => typeof window.resolveVectors === 'function');
    await modalPage.evaluate(() => window.resolveVectors({ rows: [] }));
    await modalPage.waitForFunction(() => window.impressionCount === 2);
    assert.equal(await dialog.locator('.recommendation-card').count(), 7);
    await modalPage.close();
  });

  await check('mobile viewport', async () => {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 375, height: 812, deviceScaleFactor: 1, mobile: true });
    assert.equal(await page.evaluate(() => innerWidth), 375);
    await page.getByRole('button', { name: 'More navigation options' }).waitFor();
    await cdp.send('Emulation.clearDeviceMetricsOverride'); await cdp.detach();
  });

  await check('offline save and remove with synthetic library', async () => {
    const plutoDriveId = await page.evaluate(() => new Promise((resolve, reject) => {
      const openReq = indexedDB.open('SisicMusicDB');
      openReq.onerror = () => reject(openReq.error || new Error('Failed to open SisicMusicDB'));
      openReq.onsuccess = () => {
        const db = openReq.result;
        const tx = db.transaction('songs', 'readwrite');
        const store = tx.objectStore('songs');
        const getAllReq = store.getAll();
        let targetId = '';
        getAllReq.onsuccess = () => {
          for (const song of getAllReq.result || []) {
            if (!song?.isTestTrack) continue;
            const driveFileId = song.driveFileId || `qa-track-${String(song.id).padStart(2, '0')}`;
            if (song.track?.includes('Pluto Projector')) targetId = driveFileId;
            store.put({ ...song, driveFileId });
          }
        };
        tx.oncomplete = () => { db.close(); resolve(targetId); };
        tx.onerror = () => { db.close(); reject(tx.error || new Error('Failed to update synthetic songs')); };
      };
    }));
    assert.ok(plutoDriveId, 'Expected Pluto Projector synthetic song in SisicMusicDB');

    // A synthetic song has no Drive session; resolve its Drive download to the
    // same local fixture used by playback while exercising the real save path.
    await page.route('**/src/services/playbackSource.js*', async route => {
      const original = await (await route.fetch()).text();
      assert.ok(original.includes('export async function resolveDrivePlaybackUrl('), 'Drive fixture resolver did not apply');
      const body = original.replace('export async function resolveDrivePlaybackUrl(', 'async function realResolveDrivePlaybackUrl(')
        + `\nexport async function resolveDrivePlaybackUrl(song, signal) {
          if (song?.isTestTrack && song.testAudioUrl) return new URL(song.testAudioUrl, window.location.href).href;
          return realResolveDrivePlaybackUrl(song, signal);
        }\n`;
      await route.fulfill({ contentType: 'text/javascript', body });
    });
    await page.goto(`${base}/?test-token=${token}`, { waitUntil: 'domcontentloaded' });
    await page.getByText('Agent test session active', { exact: false }).waitFor();
    await page.getByRole('button', { name: /(?:Play|Resume) Pluto Projector/ }).first().waitFor();

    const plutoCard = page.getByRole('button', { name: /(?:Play|Resume) Pluto Projector/ }).first();
    const offlineCacheUrl = new URL(`offline-audio/${encodeURIComponent(plutoDriveId)}`, base).href;
    await plutoCard.focus();
    await page.keyboard.press('Shift+F10');
    const saveItem = page.getByRole('menuitem', { name: 'Save offline' });
    await saveItem.waitFor();
    await saveItem.click();

    const waitForCached = async expected => {
      for (let i = 0; i < 150; i++) {
        const cached = await page.evaluate(async url => Boolean(await (await caches.open('sisic-offline-audio-v1')).match(url)), offlineCacheUrl);
        if (cached === expected) return;
        await delay(100);
      }
      throw new Error(`Offline cache entry did not ${expected ? 'appear' : 'disappear'}`);
    };
    await waitForCached(true);

    await plutoCard.focus();
    await page.keyboard.press('Shift+F10');
    const removeItem = page.getByRole('menuitem', { name: 'Remove offline' });
    await removeItem.waitFor();
    await removeItem.click();

    await waitForCached(false);

    await plutoCard.focus();
    await page.keyboard.press('Shift+F10');
    await page.getByRole('menuitem', { name: 'Save offline' }).waitFor();
    await page.locator('.song-prototype-art').click();
    await page.locator('.song-prototype-portal').waitFor({ state: 'detached' });
  });

  await check('gapless auto-advance to next track', async () => {
    const titles = await page.locator('article.song-card .tile-face__title').evaluateAll(nodes => nodes.slice(0, 2).map(n => n.textContent?.trim() || ''));
    assert.equal(titles.length, 2, 'Expected at least two synthetic song cards');
    const [firstTitle, secondTitle] = titles;
    assert.notEqual(firstTitle, secondTitle, 'Expected distinct first and second track titles');

    const firstCardButton = page.locator('article.song-card .song-card__primary').first();
    await firstCardButton.focus();
    await page.keyboard.press('Enter');

    await page.waitForFunction(() => {
      const snap = window.getTestAudioSnapshot();
      return snap.some(el => !el.paused && el.duration > 1 && el.readyState >= 3);
    }, null, { timeout: 30000, polling: 200 }).catch(async () => {
      throw new Error(`Initial track did not start: ${JSON.stringify(await page.evaluate(() => window.getTestAudioSnapshot()))}`);
    });
    assertAudibleOutput(await page.evaluate(() => window.getTestAudioSnapshot()), 'gapless initial playback');

    const initialSrc = await page.evaluate(() => window.getTestAudioSnapshot().find(el => !el.paused)?.src || '');
    assert.ok(initialSrc, 'Expected initial playing audio src');

    await page.waitForFunction(src => {
      const snap = window.getTestAudioSnapshot();
      return snap.some(el => el.paused && el.readyState >= 3 && el.src && el.src !== src);
    }, initialSrc, { timeout: 15000, polling: 150 }).catch(async () => {
      throw new Error(`Standby deck did not preload next track: ${JSON.stringify(await page.evaluate(() => window.getTestAudioSnapshot()))}`);
    });

    const standbySrc = await page.evaluate(src => {
      const snap = window.getTestAudioSnapshot();
      return snap.find(el => el.paused && el.readyState >= 3 && el.src && el.src !== src)?.src || '';
    }, initialSrc);
    assert.ok(standbySrc, 'Expected preloaded standby deck src');
    await page.evaluate(() => window.clearTestAudioTransitions());

    await page.evaluate(() => {
      const el = window.testAudioElements.find(audio => !audio.paused && Number.isFinite(audio.duration) && audio.duration > 1);
      if (!el) throw new Error('No active playing audio element to seek');
      el.currentTime = Math.max(0, el.duration - 0.75);
    });

    await page.waitForFunction(({ expectedTitle, nextSrc }) => {
      const playerTitle = document.querySelector('.player-track')?.textContent?.trim() || '';
      const snap = window.getTestAudioSnapshot();
      const playing = snap.filter(el => !el.paused);
      return playerTitle === expectedTitle && playing.length === 1 && playing[0].src === nextSrc && playing[0].currentTime >= 0;
    }, { expectedTitle: secondTitle, nextSrc: standbySrc }, { timeout: 5000, polling: 50 }).catch(async () => {
      const state = await page.evaluate(() => ({
        playerTitle: document.querySelector('.player-track')?.textContent?.trim() || '',
        hidden: document.hidden,
        snap: window.getTestAudioSnapshot(),
        transitions: window.getTestAudioTransitions(),
      }));
      throw new Error(`Did not auto-advance to "${secondTitle}": ${JSON.stringify(state)}`);
    });

    assertAudibleOutput(await page.evaluate(() => window.getTestAudioSnapshot()), 'gapless auto-advance');
    assertGaplessHandoff(await page.evaluate(() => window.getTestAudioTransitions()), {
      previousSrc: initialSrc,
      nextSrc: standbySrc,
      maxGapMs: 250,
    });
    await page.getByRole('button', { name: 'Pause', exact: true }).first().click();
    await page.getByRole('button', { name: 'Play', exact: true }).first().waitFor();
  });

  await check('failed lazy module offers retry', async () => {
    await page.route('**/src/components/EqualizerModal.jsx*', route => route.abort());
    await page.getByRole('button', { name: 'Equalizer' }).click();
    await page.getByRole('button', { name: 'Try again', exact: true }).waitFor({ timeout: 10000 });
  });

  console.log(`${passed} passed, ${failed} failed`);
  if (failed) process.exitCode = 1;
} catch (error) {
  console.error(`FAIL: ${error.message.replaceAll(token, '[redacted]')}`);
  process.exitCode = 1;
} finally {
  await cleanup();
  unregisterSignals();
}
// Disconnect from CDP without closing the shared browser.
process.exit(process.exitCode || 0);
