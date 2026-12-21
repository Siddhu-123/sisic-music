// Reverb presets made from a generated impulse response (decaying stereo noise), no audio files needed.
export const REVERB_PRESETS = {
  off: { label: 'Off' },
  room: { label: 'Room', seconds: 0.7, damping: 0.55, mix: 0.18 },
  plate: { label: 'Plate', seconds: 1.5, damping: 0.25, mix: 0.2 },
  hall: { label: 'Hall', seconds: 2.4, damping: 0.45, mix: 0.24 },
  cathedral: { label: 'Cathedral', seconds: 4.5, damping: 0.6, mix: 0.28 },
};

export const reverbPresetKey = key => (REVERB_PRESETS[key] ? key : 'off');

/**
 * Fills one channel of an impulse response: white noise under an exponential decay to -60 dB at `seconds`,
 * passed through a one-pole low-pass whose cutoff falls over time (`damping` 0–1: how fast highs die).
 */
export function fillImpulseChannel(data, sampleRate, { seconds, damping }, random = Math.random) {
  const length = data.length;
  let smoothed = 0;
  for (let i = 0; i < length; i++) {
    const t = i / sampleRate;
    const envelope = Math.exp((-6.9078 * t) / seconds); // e^-6.9 = 0.001 = -60 dB
    const coefficient = Math.min(0.97, damping * (t / seconds) * 1.2);
    smoothed = (1 - coefficient) * ((random() * 2) - 1) + coefficient * smoothed;
    data[i] = smoothed * envelope;
  }
  return data;
}

export function createImpulseResponse(context, presetKey, random = Math.random) {
  const preset = REVERB_PRESETS[presetKey];
  if (!preset?.seconds) return null;
  const length = Math.max(1, Math.floor(context.sampleRate * preset.seconds));
  const buffer = context.createBuffer(2, length, context.sampleRate);
  for (let channel = 0; channel < 2; channel++) fillImpulseChannel(buffer.getChannelData(channel), context.sampleRate, preset, random);
  return buffer;
}
