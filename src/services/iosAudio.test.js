import test from 'node:test';
import assert from 'node:assert/strict';
import { declarePlaybackAudioSession, isIOSDevice, isStandaloneApp } from './iosAudio.js';

test('detects iPhone, iPad (desktop-mode) and not Macs', () => {
  assert.equal(isIOSDevice({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X)' }), true);
  assert.equal(isIOSDevice({ userAgent: 'Mozilla/5.0 (Macintosh)', platform: 'MacIntel', maxTouchPoints: 5 }), true);
  assert.equal(isIOSDevice({ userAgent: 'Mozilla/5.0 (Macintosh)', platform: 'MacIntel', maxTouchPoints: 0 }), false);
});

test('standalone detection covers navigator.standalone and display-mode', () => {
  assert.equal(isStandaloneApp({ navigator: { standalone: true } }), true);
  assert.equal(isStandaloneApp({ navigator: {}, matchMedia: () => ({ matches: true }) }), true);
  assert.equal(isStandaloneApp({ navigator: {}, matchMedia: () => ({ matches: false }) }), false);
});

test('declares a playback audio session when the API exists', () => {
  const nav = { audioSession: { type: 'auto' } };
  assert.equal(declarePlaybackAudioSession(nav), true);
  assert.equal(nav.audioSession.type, 'playback');
  assert.equal(declarePlaybackAudioSession({}), false);
});
