// Tiny drum-fill generator. Writes the notes for a 1-2 bar fill that joins two tempos; a Web
// Audio synth turns them into sound elsewhere. The weights were trained in torch on the Groove
// MIDI Dataset (tools/dj-fill/) and are shipped as int8 with one scale per tensor.
//
// Model: a decoder-only transformer (d_model 128, 4 heads, d_ff 384, ~0.91M params).
// Sequence: 4 condition tokens (style, tempo bucket, beat/fill, bars), the previous bar as 16
// pattern tokens, then the bar(s) to generate. A pattern token is a 9-bit hit mask over
// [kick, snare, hhClosed, hhOpen, tomLow, tomMid, tomHigh, crash, ride]; a separate head picks
// one of four velocity levels per class present in the step. Inference keeps a KV cache, so each
// 16th note costs one forward pass over a single position.

import weights from './djFillWeights.json' with { type: 'json' };

export const CLASSES = ['kick', 'snare', 'hhClosed', 'hhOpen', 'tomLow', 'tomMid', 'tomHigh', 'crash', 'ride'];
export const STEPS_PER_BAR = 16;
export const VELOCITY_LEVELS = 4;

const { config, tensors, defaultContext } = weights;
const D = config.dModel;
const LAYERS = config.nLayer;
const HEAD = config.nHead;
const HEAD_DIM = D / HEAD;
const FF = config.dFf;
const VOCAB = config.vocab;
const MAX_POS = config.maxPos;
const EPS = 1e-5;
const ATTENTION_SCALE = 1 / Math.sqrt(HEAD_DIM);
const MAX_HITS_PER_BAR = 40;
const MIN_HITS_PER_BAR = 2;
const TEMPO_EDGES = config.tempoEdges;
const STYLES = config.styles;

const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const BASE64_LOOKUP = new Uint8Array(128);
for (let i = 0; i < BASE64.length; i += 1) BASE64_LOOKUP[BASE64.charCodeAt(i)] = i;

function decodeBase64(text) {
  const pad = text.endsWith('==') ? 2 : text.endsWith('=') ? 1 : 0;
  const out = new Uint8Array(((text.length + 3) >> 2) * 3 - pad);
  let o = 0;
  for (let i = 0; i < text.length; i += 4) {
    const a = BASE64_LOOKUP[text.charCodeAt(i)];
    const b = BASE64_LOOKUP[text.charCodeAt(i + 1)];
    const c = BASE64_LOOKUP[text.charCodeAt(i + 2)];
    const d = BASE64_LOOKUP[text.charCodeAt(i + 3)];
    if (o < out.length) out[o++] = (a << 2) | (b >> 4);
    if (o < out.length) out[o++] = ((b & 15) << 4) | (c >> 2);
    if (o < out.length) out[o++] = ((c & 3) << 6) | d;
  }
  return out;
}

/** Builds an optional WebAssembly SIMD f32x4 gemv kernel sharing `memory`. */
function createWasmGemv(memory) {
  if (typeof WebAssembly !== 'object') return null;
  const leb = n => {
    const out = [];
    do {
      let b = n & 0x7f;
      n >>>= 7;
      if (n) b |= 0x80;
      out.push(b);
    } while (n);
    return out;
  };
  const sec = (id, body) => [id, ...leb(body.length), ...body];
  // gemv(wPtr, bPtr, xPtr, oPtr, rows, colsBytes, add): out[r] = (add ? out[r] : 0) + bias[r] + dot(W[r], x)
  const code = [
    4, 3, 0x7f, 1, 0x7b, 1, 0x7d, 1, 0x7f,
    0x41, 0, 0x21, 7,
    0x02, 0x40, 0x03, 0x40,
      0x20, 7, 0x20, 4, 0x4e, 0x0d, 1,
      0x20, 0, 0x20, 7, 0x20, 5, 0x6c, 0x6a, 0x21, 9,
      0xfd, 0x0c, ...new Array(16).fill(0), 0x21, 10,
      0x41, 0, 0x21, 8,
      0x02, 0x40, 0x03, 0x40,
        0x20, 8, 0x20, 5, 0x4e, 0x0d, 1,
        0x20, 10,
        0x20, 9, 0x20, 8, 0x6a, 0xfd, 0x00, 0x02, 0x00,
        0x20, 2, 0x20, 8, 0x6a, 0xfd, 0x00, 0x02, 0x00,
        0xfd, 0xe6, 0x01,
        0xfd, 0xe4, 0x01,
        0x21, 10,
        0x20, 8, 0x41, 16, 0x6a, 0x21, 8,
        0x0c, 0,
      0x0b, 0x0b,
      0x20, 10, 0xfd, 0x1f, 0,
      0x20, 10, 0xfd, 0x1f, 1, 0x92,
      0x20, 10, 0xfd, 0x1f, 2, 0x92,
      0x20, 10, 0xfd, 0x1f, 3, 0x92,
      0x20, 1, 0x20, 7, 0x41, 2, 0x74, 0x6a, 0x2a, 0x02, 0x00, 0x92,
      0x21, 11,
      0x20, 6, 0x04, 0x40,
        0x20, 11, 0x20, 3, 0x20, 7, 0x41, 2, 0x74, 0x6a, 0x2a, 0x02, 0x00, 0x92, 0x21, 11,
      0x0b,
      0x20, 3, 0x20, 7, 0x41, 2, 0x74, 0x6a, 0x20, 11, 0x38, 0x02, 0x00,
      0x20, 7, 0x41, 1, 0x6a, 0x21, 7,
      0x0c, 0,
    0x0b, 0x0b, 0x0b,
  ];
  const bytes = new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    ...sec(1, [1, 0x60, 7, 0x7f, 0x7f, 0x7f, 0x7f, 0x7f, 0x7f, 0x7f, 0]),
    ...sec(2, [1, 3, 0x65, 0x6e, 0x76, 3, 0x6d, 0x65, 0x6d, 0x02, 0x00, 0x40]),
    ...sec(3, [1, 0]),
    ...sec(7, [1, 4, 0x67, 0x65, 0x6d, 0x76, 0x00, 0]),
    ...sec(10, [1, ...leb(code.length), ...code]),
  ]);
  if (!WebAssembly.validate(bytes)) return null;
  return new WebAssembly.Instance(new WebAssembly.Module(bytes), { env: { mem: memory } }).exports.gemv;
}

/** Expands one int8 (per-tensor scale) or float32 tensor into a flat Float32Array. */
function loadTensor(tensor, alloc) {
  const bytes = decodeBase64(tensor.data);
  const aligned = bytes.byteOffset % 4 === 0 ? bytes : bytes.slice();
  const length = tensor.shape.reduce((a, b) => a * b, 1);
  const out = alloc(length);
  if (tensor.dtype === 'f32') {
    out.set(new Float32Array(aligned.buffer, aligned.byteOffset, length));
    return out;
  }
  const quantised = new Int8Array(aligned.buffer, aligned.byteOffset, aligned.length);
  const scale = tensor.scale;
  for (let i = 0; i < quantised.length; i += 1) out[i] = quantised[i] * scale;
  return out;
}

let cache = null;

function model() {
  if (cache) return cache;
  const memory = typeof WebAssembly === 'object' ? new WebAssembly.Memory({ initial: 64 }) : null;
  const wasmGemv = memory ? createWasmGemv(memory) : null;
  let arenaBytes = 0;
  const alloc = wasmGemv
    ? length => {
      const offset = arenaBytes;
      arenaBytes = (arenaBytes + length * 4 + 15) & ~15;
      return new Float32Array(memory.buffer, offset, length);
    }
    : length => new Float32Array(length);
  const get = name => loadTensor(tensors[name], alloc);
  const layers = [];
  for (let l = 0; l < LAYERS; l += 1) {
    const p = `blocks/${l}/`;
    layers.push({
      ln1w: get(`${p}ln1/weight`), ln1b: get(`${p}ln1/bias`),
      qkvW: get(`${p}qkv/weight`), qkvB: get(`${p}qkv/bias`),
      projW: get(`${p}proj/weight`), projB: get(`${p}proj/bias`),
      ln2w: get(`${p}ln2/weight`), ln2b: get(`${p}ln2/bias`),
      mlp1W: get(`${p}mlp/0/weight`), mlp1b: get(`${p}mlp/0/bias`),
      mlp2W: get(`${p}mlp/2/weight`), mlp2b: get(`${p}mlp/2/bias`),
    });
  }
  const cond = config.condSizes.map((_, slot) => get(`cond_emb/${slot}/weight`));
  cache = {
    wasmGemv,
    tokEmb: get('tok_emb/weight'),
    posEmb: get('pos_emb/weight'),
    cond,
    layers,
    lnfw: get('ln_f/weight'),
    lnfb: get('ln_f/bias'),
    velW: get('vel_head/weight'),
    velB: get('vel_head/bias'),
    zeroVocab: alloc(VOCAB),
    buffers: {
      x: alloc(D),
      h: alloc(D),
      qkv: alloc(3 * D),
      attention: alloc(D),
      mid: alloc(FF),
      scratch: new Float32Array(MAX_POS),
      logits: alloc(VOCAB),
      velLogits: alloc(9 * VELOCITY_LEVELS),
      keys: Array.from({ length: LAYERS }, () => new Float32Array(MAX_POS * D)),
      values: Array.from({ length: LAYERS }, () => new Float32Array(MAX_POS * D)),
    },
  };
  return cache;
}

function jsGemv(w, bias, x, out, rows, cols, add) {
  let r = 0;
  for (; r + 3 < rows; r += 4) {
    const b0 = r * cols;
    const b1 = b0 + cols;
    const b2 = b1 + cols;
    const b3 = b2 + cols;
    let s0 = bias[r], s1 = bias[r + 1], s2 = bias[r + 2], s3 = bias[r + 3];
    if (add) {
      s0 += out[r]; s1 += out[r + 1]; s2 += out[r + 2]; s3 += out[r + 3];
    }
    let i = 0;
    for (; i + 3 < cols; i += 4) {
      const x0 = x[i], x1 = x[i + 1], x2 = x[i + 2], x3 = x[i + 3];
      s0 += w[b0 + i] * x0 + w[b0 + i + 1] * x1 + w[b0 + i + 2] * x2 + w[b0 + i + 3] * x3;
      s1 += w[b1 + i] * x0 + w[b1 + i + 1] * x1 + w[b1 + i + 2] * x2 + w[b1 + i + 3] * x3;
      s2 += w[b2 + i] * x0 + w[b2 + i + 1] * x1 + w[b2 + i + 2] * x2 + w[b2 + i + 3] * x3;
      s3 += w[b3 + i] * x0 + w[b3 + i + 1] * x1 + w[b3 + i + 2] * x2 + w[b3 + i + 3] * x3;
    }
    for (; i < cols; i += 1) {
      const x0 = x[i];
      s0 += w[b0 + i] * x0; s1 += w[b1 + i] * x0; s2 += w[b2 + i] * x0; s3 += w[b3 + i] * x0;
    }
    out[r] = s0; out[r + 1] = s1; out[r + 2] = s2; out[r + 3] = s3;
  }
  for (; r < rows; r += 1) {
    const base = r * cols;
    let s0 = bias[r] + (add ? out[r] : 0);
    for (let i = 0; i < cols; i += 1) s0 += w[base + i] * x[i];
    out[r] = s0;
  }
}

function gemv(w, bias, x, out, rows, cols, add) {
  if (cache.wasmGemv && (cols & 3) === 0) {
    cache.wasmGemv(w.byteOffset, bias.byteOffset, x.byteOffset, out.byteOffset, rows, cols << 2, add ? 1 : 0);
    return;
  }
  jsGemv(w, bias, x, out, rows, cols, add);
}

function layerNorm(out, input, gain, bias) {
  let mean = 0;
  for (let i = 0; i < D; i += 1) mean += input[i];
  mean /= D;
  let variance = 0;
  for (let i = 0; i < D; i += 1) {
    const delta = input[i] - mean;
    variance += delta * delta;
  }
  const inv = 1 / Math.sqrt(variance / D + EPS);
  for (let i = 0; i < D; i += 1) out[i] = (input[i] - mean) * inv * gain[i] + bias[i];
}

function gelu(values) {
  // nn.GELU(approximate='tanh'), the same approximation the export used.
  const c = Math.sqrt(2 / Math.PI);
  for (let i = 0; i < values.length; i += 1) {
    const v = values[i];
    values[i] = 0.5 * v * (1 + Math.tanh(c * (v + 0.044715 * v * v * v)));
  }
}

/** Runs one position through the net and optionally computes the 512 pattern logits. */
function forward(net, buffers, position, needLogits) {
  const { x, h, qkv, attention, mid, scratch, logits, keys, values } = buffers;
  for (let l = 0; l < LAYERS; l += 1) {
    const layer = net.layers[l];
    const kCache = keys[l];
    const vCache = values[l];
    const base = position * D;
    layerNorm(h, x, layer.ln1w, layer.ln1b);
    gemv(layer.qkvW, layer.qkvB, h, qkv, 3 * D, D, false);
    for (let i = 0; i < D; i += 1) {
      kCache[base + i] = qkv[D + i];
      vCache[base + i] = qkv[2 * D + i];
    }
    attention.fill(0);
    for (let head = 0; head < HEAD; head += 1) {
      const qBase = head * HEAD_DIM;
      let maxScore = -Infinity;
      for (let slot = 0; slot <= position; slot += 1) {
        let score = 0;
        const kBase = slot * D + qBase;
        for (let i = 0; i < HEAD_DIM; i += 1) score += qkv[qBase + i] * kCache[kBase + i];
        score *= ATTENTION_SCALE;
        scratch[slot] = score;
        if (score > maxScore) maxScore = score;
      }
      let total = 0;
      for (let slot = 0; slot <= position; slot += 1) {
        const e = Math.exp(scratch[slot] - maxScore);
        scratch[slot] = e;
        total += e;
      }
      for (let slot = 0; slot <= position; slot += 1) {
        const weight = scratch[slot] / total;
        const vBase = slot * D + qBase;
        for (let i = 0; i < HEAD_DIM; i += 1) attention[qBase + i] += weight * vCache[vBase + i];
      }
    }
    gemv(layer.projW, layer.projB, attention, x, D, D, true);
    layerNorm(h, x, layer.ln2w, layer.ln2b);
    gemv(layer.mlp1W, layer.mlp1b, h, mid, FF, D, false);
    gelu(mid);
    gemv(layer.mlp2W, layer.mlp2b, mid, x, D, FF, true);
  }
  if (needLogits) {
    layerNorm(h, x, net.lnfw, net.lnfb);
    gemv(net.tokEmb, net.zeroVocab, h, logits, VOCAB, D, false);
  }
  return logits;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SNARE_TOM_MASK = (1 << 1) | (1 << 4) | (1 << 5) | (1 << 6);
const TOM_MASK = (1 << 4) | (1 << 5) | (1 << 6);
const CYMBAL_GROOVE_MASK = (1 << 2) | (1 << 3) | (1 << 8);
const TOP_K = 24;
const TOP_P = 0.92;
const topIdx = new Int32Array(VOCAB);

function shapeFillLogits(logits, step, steps, silentStreak) {
  const progress = steps > 1 ? step / (steps - 1) : 1;
  const late = step >= steps - 8;
  const restPenalty = 0.2 + 0.55 * silentStreak + (late ? 0.75 : 0);
  const snareTomBoost = 0.35 + 1.0 * progress + (late ? 0.55 : 0);
  const tomExtra = late ? 0.6 : 0.2;
  const pureHatPenalty = 1.2 + 1.0 * progress;
  const cymbalPenalty = 0.55 + 0.35 * progress;

  logits[0] -= restPenalty;
  for (let tok = 1; tok < logits.length; tok += 1) {
    if (tok & SNARE_TOM_MASK) {
      logits[tok] += snareTomBoost + ((tok & TOM_MASK) ? tomExtra : 0);
      if (tok & CYMBAL_GROOVE_MASK) logits[tok] -= cymbalPenalty;
    } else if (tok & CYMBAL_GROOVE_MASK) {
      logits[tok] -= pureHatPenalty;
    }
  }
}

function sample(logits, temperature, random, step, steps, silentStreak) {
  if (!(temperature > 0)) {
    let best = 0;
    for (let i = 1; i < logits.length; i += 1) if (logits[i] > logits[best]) best = i;
    return best;
  }
  shapeFillLogits(logits, step, steps, silentStreak);
  let max = -Infinity;
  for (let i = 0; i < logits.length; i += 1) if (logits[i] > max) max = logits[i];
  let total = 0;
  for (let i = 0; i < logits.length; i += 1) {
    const weight = Math.exp((logits[i] - max) / temperature);
    logits[i] = weight;
    total += weight;
  }
  // Keep top-K candidates in descending order and truncate at cumulative TOP_P.
  const k = Math.min(TOP_K, logits.length);
  for (let i = 0; i < k; i += 1) topIdx[i] = i;
  for (let i = 0; i < k; i += 1) {
    let best = i;
    for (let j = i + 1; j < k; j += 1) {
      if (logits[topIdx[j]] > logits[topIdx[best]]) best = j;
    }
    if (best !== i) {
      const tmp = topIdx[i];
      topIdx[i] = topIdx[best];
      topIdx[best] = tmp;
    }
  }
  let minTop = logits[topIdx[k - 1]];
  for (let i = k; i < logits.length; i += 1) {
    const w = logits[i];
    if (w <= minTop) continue;
    let pos = k - 1;
    while (pos > 0 && logits[topIdx[pos - 1]] < w) {
      topIdx[pos] = topIdx[pos - 1];
      pos -= 1;
    }
    topIdx[pos] = i;
    minTop = logits[topIdx[k - 1]];
  }
  const cutoff = total * TOP_P;
  let keptTotal = 0;
  let count = 0;
  while (count < k && (count === 0 || keptTotal < cutoff)) {
    keptTotal += logits[topIdx[count]];
    count += 1;
  }
  let target = random() * keptTotal;
  for (let i = 0; i < count; i += 1) {
    const idx = topIdx[i];
    target -= logits[idx];
    if (target <= 0) return idx;
  }
  return topIdx[count - 1];
}

function tempoBucket(bpm) {
  for (let i = 0; i < TEMPO_EDGES.length; i += 1) if (bpm < TEMPO_EDGES[i]) return i;
  return TEMPO_EDGES.length;
}

function contextMasks(context) {
  if (context === undefined || context === null) return defaultContext.slice();
  if (!Array.isArray(context)) throw new TypeError('context must be an array or null');
  const masks = new Array(STEPS_PER_BAR).fill(0);
  for (const event of context) {
    const step = event && event.step;
    const cls = event && CLASSES.indexOf(event.cls);
    if (Number.isInteger(step) && step >= 0 && step < STEPS_PER_BAR && cls >= 0) masks[step] |= 1 << cls;
  }
  return masks;
}

/**
 * Generates a drum fill. Deterministic for a given seed and ledger.
 * @param {{bars?: number, style?: string, bpmFrom?: number, bpmTo: number,
 *   context?: Array<{step:number, cls:string}>|null, seed?: number, temperature?: number}} options
 * @returns {{bars:number, stepsPerBar:number, events:Array<{step:number, cls:string, vel:number}>}}
 */
export function generateFill({ bars = 1, style = 'rock', bpmFrom, bpmTo, context = null, seed = 1, temperature = 0.9 } = {}) {
  const width = Math.round(bars);
  if (width !== 1 && width !== 2) throw new RangeError('bars must be 1 or 2');
  if (!Number.isFinite(bpmTo) || bpmTo <= 0) throw new TypeError('bpmTo must be a positive number');
  const from = Number.isFinite(bpmFrom) ? bpmFrom : bpmTo;

  const net = model();
  const buffers = net.buffers;
  const random = mulberry32(seed);

  const condIds = [
    STYLES.indexOf(style) + 1,
    tempoBucket(bpmTo),
    1, // beat-or-fill: this generator writes fills
    width - 1,
  ];
  const prompt = contextMasks(context);
  const steps = width * STEPS_PER_BAR;

  // Condition tokens (0..3) and the previous bar (4..19) are fixed; run them once.
  let position = 0;
  for (let slot = 0; slot < 4; slot += 1) {
    const table = net.cond[slot];
    const row = Math.max(0, Math.min(config.condSizes[slot] - 1, condIds[slot]));
    for (let i = 0; i < D; i += 1) buffers.x[i] = table[row * D + i] + net.posEmb[position * D + i];
    forward(net, buffers, position, false);
    position += 1;
  }
  for (let step = 0; step < STEPS_PER_BAR; step += 1) {
    const token = prompt[step];
    for (let i = 0; i < D; i += 1) buffers.x[i] = net.tokEmb[token * D + i] + net.posEmb[position * D + i];
    forward(net, buffers, position, step === STEPS_PER_BAR - 1);
    position += 1;
  }

  const events = [];
  const velLogits = buffers.velLogits;
  let silentStreak = 0;
  for (let step = 0; step < steps; step += 1) {
    const logits = buffers.logits;
    const token = sample(logits, temperature, random, step, steps, silentStreak);
    silentStreak = token === 0 ? silentStreak + 1 : 0;
    gemv(net.velW, net.velB, buffers.h, velLogits, 9 * VELOCITY_LEVELS, D, false);
    for (let cls = 0; cls < 9; cls += 1) {
      if (!(token & (1 << cls))) continue;
      let best = 0;
      for (let level = 1; level < VELOCITY_LEVELS; level += 1) {
        if (velLogits[cls * VELOCITY_LEVELS + level] > velLogits[cls * VELOCITY_LEVELS + best]) best = level;
      }
      events.push({ step, cls: CLASSES[cls], vel: (best + 1) / VELOCITY_LEVELS });
    }
    if (step + 1 < steps) {
      for (let i = 0; i < D; i += 1) buffers.x[i] = net.tokEmb[token * D + i] + net.posEmb[position * D + i];
      forward(net, buffers, position, true);
      position += 1;
    }
  }
  enforceDensity(events, width);
  events.sort((a, b) => a.step - b.step || CLASSES.indexOf(a.cls) - CLASSES.indexOf(b.cls));
  // The fill hands over to song B on the next downbeat.
  events.push({ step: steps, cls: 'crash', vel: 1 });
  return { bars: width, stepsPerBar: STEPS_PER_BAR, events };
}

// Decode weights and compile the WASM kernel on load so the first call stays within budget.
model();

function enforceDensity(events, bars) {
  for (let bar = 0; bar < bars; bar += 1) {
    const start = bar * STEPS_PER_BAR;
    const end = start + STEPS_PER_BAR;
    let inBar = events.filter(event => event.step >= start && event.step < end);
    if (inBar.length > MAX_HITS_PER_BAR) {
      const drop = new Set(inBar.slice().sort((a, b) => a.vel - b.vel).slice(0, inBar.length - MAX_HITS_PER_BAR));
      for (const event of drop) events.splice(events.indexOf(event), 1);
      inBar = events.filter(event => event.step >= start && event.step < end);
    }
    if (inBar.length < MIN_HITS_PER_BAR) {
      if (!inBar.some(event => event.cls === 'kick')) events.push({ step: start, cls: 'kick', vel: 0.5 });
      if (!inBar.some(event => event.cls === 'snare')) events.push({ step: start + 8, cls: 'snare', vel: 0.5 });
    }
  }
}
