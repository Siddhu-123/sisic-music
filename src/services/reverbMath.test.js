import test from 'node:test';
import assert from 'node:assert/strict';
import { REVERB_PRESETS, createImpulseResponse, fillImpulseChannel, reverbPresetKey } from './reverbMath.js';

test('unknown presets fall back to off', () => {
  assert.equal(reverbPresetKey('hall'), 'hall');
  assert.equal(reverbPresetKey('nope'), 'off');
  assert.equal(reverbPresetKey(undefined), 'off');
});

test('impulse decays to about -60 dB by its length', () => {
  const sampleRate = 8000;
  const data = new Float32Array(sampleRate * 2);
  fillImpulseChannel(data, sampleRate, { seconds: 2, damping: 0 }, () => 1);
  assert.ok(Math.abs(data[0] - 1) < 1e-6);
  assert.ok(Math.abs(data[data.length - 1]) < 0.0012);
  assert.ok(data.every(value => Number.isFinite(value)));
});

test('builds a stereo buffer the preset length, none for off', () => {
  const context = {
    sampleRate: 1000,
    createBuffer: (channels, length) => ({ length, channels: Array.from({ length: channels }, () => new Float32Array(length)), getChannelData(i) { return this.channels[i]; } }),
  };
  const buffer = createImpulseResponse(context, 'room', () => 0.5);
  assert.equal(buffer.length, Math.floor(1000 * REVERB_PRESETS.room.seconds));
  assert.equal(buffer.channels.length, 2);
  assert.equal(createImpulseResponse(context, 'off'), null);
});
