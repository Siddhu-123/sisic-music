import assert from 'node:assert/strict';
import test from 'node:test';
import { GEMMA2_MODEL, LEGACY_RECS_V4_MODEL, RECS_V3_MODEL, RECS_V4_MODEL } from '../services/gemmaVectors.js';
import { getDriveChipLabel, getPrecisionTracklist, getSearchShortcutLabel, getSoundMatchDisplay } from './studioDisplay.js';

test('sound match names the active audio model and keeps model and coverage details in the tooltip', () => {
  for (const [model, dimensions, label] of [
    [RECS_V4_MODEL, 256, 'Fusion 256D'],
    [LEGACY_RECS_V4_MODEL, 256, 'Fusion 256D'],
    [GEMMA2_MODEL, 256, 'Gemma 256D'],
    [RECS_V3_MODEL, 128, 'Classic audio 128D'],
    ['unknown-model', 192, 'Audio 192D'],
  ]) {
    const display = getSoundMatchDisplay({ model, dimensions, vectorCount: 20, readyCount: 50 });
    assert.equal(display.label, `Sound match: ${label}`);
    assert.ok(display.title.includes(model));
    assert.match(display.title, /20 of 50 ready tracks/);
  }
});

test('sound match shows the metadata fallback when there are no audio vectors', () => {
  const display = getSoundMatchDisplay({ model: RECS_V4_MODEL, dimensions: 64, vectorCount: 0, readyCount: 50 });
  assert.equal(display.label, 'Sound match: Basic (metadata)');
  assert.match(display.title, /64D vectors/);
});

test('sound match does not report coverage above the ready track count', () => {
  const display = getSoundMatchDisplay({ model: RECS_V4_MODEL, dimensions: 256, vectorCount: 50, readyCount: 20 });
  assert.match(display.title, /50 tracks analysed/);
});

test('search shortcut label adapts to Apple vs non-Apple platforms', () => {
  assert.equal(getSearchShortcutLabel({ platform: 'MacIntel' }), '⌘K');
  assert.equal(getSearchShortcutLabel({ userAgentData: { platform: 'macOS' } }), '⌘K');
  assert.equal(getSearchShortcutLabel({ platform: 'Win32' }), 'Ctrl+K');
  assert.equal(getSearchShortcutLabel({ platform: 'Linux x86_64' }), 'Ctrl+K');
});

test('the dev cache label appears only in development with local data and no active Drive connection', () => {
  const local = { isSyncing: false, isAuthenticated: false, hasLocalData: true, isDev: true };
  assert.equal(getDriveChipLabel(local), 'Dev cache');
  assert.equal(getDriveChipLabel({ ...local, isDev: false }), 'Drive disconnected');
  assert.equal(getDriveChipLabel({ ...local, hasLocalData: false }), 'Drive disconnected');
  assert.equal(getDriveChipLabel({ ...local, isAuthenticated: true }), 'Drive connected');
  assert.equal(getDriveChipLabel({ ...local, isSyncing: true, isAuthenticated: true }), 'Syncing Drive');
});

test('precision columns depend on displayed rows and treat blank or invalid metrics as missing', () => {
  const songs = [{}, { bpm: '' }, { bpm: -1, match: NaN }, { bpm: 'unknown' }, { bpm: 90, match: 80 }];
  const { rows, showBpm, showMatch } = getPrecisionTracklist(songs, song => song.match);
  assert.equal(rows.length, 4);
  assert.ok(rows.every(row => row.bpm === null && row.match === null));
  assert.equal(showBpm, false);
  assert.equal(showMatch, false);
});

test('precision shows BPM and match independently and keeps a zero match score', () => {
  const bpmOnly = getPrecisionTracklist([{ bpm: '119.6' }, {}], () => null);
  assert.equal(bpmOnly.rows[0].bpm, 120);
  assert.equal(bpmOnly.rows[1].bpm, null);
  assert.equal(bpmOnly.showBpm, true);
  assert.equal(bpmOnly.showMatch, false);

  const matchOnly = getPrecisionTracklist([{ match: 0 }, {}], song => song.match);
  assert.equal(matchOnly.rows[0].match, 0);
  assert.equal(matchOnly.showBpm, false);
  assert.equal(matchOnly.showMatch, true);
});
