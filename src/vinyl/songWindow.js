// The few seconds of a song around the needle, decoded. Finds them inside the file without reading the rest:
// an .m4a lists every frame, and an .mp3 can be counted frame by frame or, failing that, estimated.
const PRE_ROLL = 10;            // frames decoded first and thrown away, so the decoder has settled
const HEAD_BYTES = 64 * 1024;

/** Reads exact bytes. `kept`: only what this device already holds, else throws. */
async function readBytes(song, from, to, { kept = false } = {}) {
  const out = new Uint8Array(Math.min(to, song.size ?? to) - from), url = new URL(song.url, globalThis.location?.href);
  if (url.protocol !== 'blob:') url.searchParams.set('part', kept ? 'kept' : ''); // read by public/stream-sw.js
  let at = 0;
  while (at < out.length) {
    const response = await fetch(url, { headers: { Range: `bytes=${from + at}-${from + out.length - 1}` }, signal: song.signal });
    if (response.status !== 206) { response.body?.cancel(); throw new Error(`The song could not be read (${response.status}).`); }
    song.size = Number(response.headers.get('Content-Range')?.split('/')[1]) || song.size;
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (!bytes.length) throw new Error('The song could not be read.');
    out.set(bytes.subarray(0, out.length - at), at);
    at += bytes.length;
    if (from + at >= song.size) return out.subarray(0, at);
  }
  return out;
}

/* ---- .m4a ---- */
const text = (bytes, at) => String.fromCharCode(bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]);

/** The song's frame list from the file's table of contents (`moov`, header included). */
export function readFrameTable(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const boxes = (from, to) => {
    const list = [];
    for (let at = from; at + 8 <= to;) {
      let size = view.getUint32(at), head = 8;
      if (size === 1) { size = Number(view.getBigUint64(at + 8)); head = 16; }
      if (size < head) break;
      list.push({ name: text(bytes, at + 4), from: at + head, to: at + size });
      at += size;
    }
    return list;
  };
  const inside = (box, ...path) => path.reduce((found, name) => found && boxes(found.from, found.to).find(item => item.name === name), box);
  const [moov] = boxes(0, bytes.length);
  const track = boxes(moov.from, moov.to).find(box => box.name === 'trak' && text(bytes, inside(box, 'mdia', 'hdlr').from + 8) === 'soun');
  if (!track) throw new Error('This file has no sound track.');
  const table = name => inside(track, 'mdia', 'minf', 'stbl', name);
  const media = inside(track, 'mdia', 'mdhd').from, rate = view.getUint32(media + (bytes[media] ? 20 : 12));

  // AudioSpecificConfig, inside esds: only plain AAC (LC) can be cut into frames that stand alone.
  const sound = table('stsd').from + 8;
  if (text(bytes, sound + 4) !== 'mp4a') throw new Error('Not an AAC file.');
  let at = sound;
  const end = sound + view.getUint32(sound);
  while (at < end && text(bytes, at) !== 'esds') at += 1;
  at += 8;
  const descriptor = tag => { while (at < end && bytes[at] !== tag) at += 1; at += 1; while (bytes[at] & 0x80) at += 1; at += 1; };
  descriptor(3); at += 3; descriptor(4); at += 13; descriptor(5);
  if (at >= end || bytes[at] >> 3 !== 2) throw new Error('Not a plain AAC file.');
  const rateIndex = ((bytes[at] & 7) << 1) | (bytes[at + 1] >> 7), channels = (bytes[at + 1] >> 3) & 15;
  if (rateIndex === 15 || channels < 1 || channels > 2) throw new Error('Not a plain AAC file.');

  const sizes = table('stsz').from, count = view.getUint32(sizes + 8), same = view.getUint32(sizes + 4);
  const runs = table('stsc').from, runCount = view.getUint32(runs + 4);
  const wide = table('co64'), chunks = (wide || table('stco')).from, chunkCount = view.getUint32(chunks + 4);
  const offset = new Float64Array(count), size = new Uint32Array(count);
  let frame = 0;
  for (let run = 0; run < runCount; run += 1) {
    const first = view.getUint32(runs + 8 + (run * 12)) - 1, each = view.getUint32(runs + 12 + (run * 12));
    const last = run + 1 < runCount ? view.getUint32(runs + 20 + (run * 12)) - 1 : chunkCount;
    for (let chunk = first; chunk < last; chunk += 1) {
      let place = wide ? Number(view.getBigUint64(chunks + 8 + (chunk * 8))) : view.getUint32(chunks + 8 + (chunk * 4));
      for (let i = 0; i < each && frame < count; i += 1, frame += 1) {
        offset[frame] = place;
        size[frame] = same || view.getUint32(sizes + 12 + (frame * 4));
        place += size[frame];
      }
    }
  }
  // The encoder's run-in, which players skip: the song starts this many samples into the first frame.
  const edits = inside(track, 'edts', 'elst');
  let lead = 0;
  if (edits) {
    const long = bytes[edits.from] === 1, entries = view.getUint32(edits.from + 4);
    for (let i = 0, entry = edits.from + 8; i < entries; i += 1, entry += long ? 20 : 12) {
      const start = long ? Number(view.getBigInt64(entry + 8)) : view.getInt32(entry + 4);
      if (start >= 0) { lead = start; break; }
    }
  }
  return { rate, rateIndex, channels, lead, offset, size, count, samples: 1024 };
}

async function openMp4(song, head) {
  let at = 0, bytes = head;
  while (at < song.size) {
    if (bytes && at + 16 > bytes.length) bytes = null; // past the head: read box by box
    const top = bytes ? bytes.subarray(at, at + 16) : await readBytes(song, at, at + 16);
    const view = new DataView(top.buffer, top.byteOffset, top.length);
    let size = view.getUint32(0);
    if (size === 1) size = Number(view.getBigUint64(8));
    if (size < 8) break;
    if (text(top, 4) === 'moov') {
      const table = readFrameTable(bytes && at + size <= bytes.length ? bytes.slice(at, at + size) : await readBytes(song, at, at + size));
      return { ...table, exact: true, frames: async (from, to) => framesOfMp4(song, table, from, to) };
    }
    at += size;
  }
  throw new Error('This file has no table of contents.');
}

// Each frame gets the seven-byte header a bare AAC stream carries, so the browser can decode a loose handful.
async function framesOfMp4(song, { offset, size, rateIndex, channels }, from, to) {
  let low = Infinity, high = 0, total = 0;
  for (let i = from; i < to; i += 1) { low = Math.min(low, offset[i]); high = Math.max(high, offset[i] + size[i]); total += size[i] + 7; }
  const bytes = await readBytes(song, low, high), out = new Uint8Array(total);
  for (let i = from, at = 0; i < to; i += 1) {
    const length = size[i] + 7;
    out.set([0xff, 0xf1, 0x40 | (rateIndex << 2) | (channels >> 2), ((channels & 3) << 6) | (length >> 11), (length >> 3) & 255, ((length & 7) << 5) | 31, 0xfc], at);
    out.set(bytes.subarray(offset[i] - low, offset[i] - low + size[i]), at + 7);
    at += length;
  }
  return out;
}

/* ---- .mp3 ---- */
const RATES = [44100, 48000, 32000];
const KBPS = { 1: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320], 2: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160] };

export function readMp3Header(bytes, at) {
  if (at + 4 > bytes.length || bytes[at] !== 0xff || (bytes[at + 1] & 0xe0) !== 0xe0) return null;
  const version = (bytes[at + 1] >> 3) & 3, layer = (bytes[at + 1] >> 1) & 3, kbpsIndex = bytes[at + 2] >> 4, rateIndex = (bytes[at + 2] >> 2) & 3;
  if (version === 1 || layer !== 1 || kbpsIndex === 0 || kbpsIndex === 15 || rateIndex === 3) return null;
  const first = version === 3, rate = RATES[rateIndex] / (first ? 1 : version === 2 ? 2 : 4), kbps = KBPS[first ? 1 : 2][kbpsIndex];
  const samples = first ? 1152 : 576;
  return { rate, kbps, samples, mono: bytes[at + 3] >> 6 === 3, first, average: samples * kbps * 125 / rate, size: Math.floor(samples * kbps * 125 / rate) + ((bytes[at + 2] >> 1) & 1) };
}

// A frame start is only believed when another frame follows where it says it ends.
function syncMp3(bytes, at) {
  for (let i = at; i + 4 <= bytes.length; i += 1) {
    const header = readMp3Header(bytes, i);
    if (header && (i + header.size + 4 > bytes.length ? i > at + 4 : readMp3Header(bytes, i + header.size)?.rate === header.rate)) return i;
  }
  return -1;
}

async function openMp3(song, head) {
  const tag = text(head, 0).startsWith('ID3') ? 10 + ((head[6] << 21) | (head[7] << 14) | (head[8] << 7) | head[9]) : 0;
  const bytes = tag + 8192 <= head.length ? head.subarray(tag) : await readBytes(song, tag, tag + 8192);
  const found = syncMp3(bytes, 0);
  if (found < 0) throw new Error('Not an MP3 file.');
  const header = readMp3Header(bytes, found);
  let first = tag + found, lead = 0, kind = '', count = 0, contents = null;
  const info = found + 4 + (header.first ? (header.mono ? 17 : 32) : (header.mono ? 9 : 17));
  if (['Xing', 'Info'].includes(text(bytes, info))) {
    kind = text(bytes, info);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length), flags = view.getUint32(info + 4);
    let at = info + 8;
    if (flags & 1) { count = view.getUint32(at); at += 4; }
    if (flags & 2) at += 4;
    if (flags & 4) { contents = bytes.slice(at, at + 100); at += 100; }
    if (flags & 8) at += 4;
    const delay = (bytes[at + 21] << 4) | (bytes[at + 22] >> 4);
    if (text(bytes, at).trim()) lead = delay + 529;
    first += header.size;
  }
  const steady = kind === 'Info', length = song.size - first; // that tag promises one bitrate throughout
  const average = !steady && count ? length / count : header.average;
  count ||= steady ? Math.floor(length / average) : Infinity; // an untagged file does not say
  const marks = [first]; // where each counted frame starts
  // Counting needs every byte up to there. Done only with bytes this device already has.
  const countTo = async frame => {
    while (marks.length <= frame) {
      const from = marks[marks.length - 1];
      if (from >= song.size) return;
      const block = await readBytes(song, from, from + (256 * 1024), { kept: true });
      let at = 0;
      for (;;) {
        const next = readMp3Header(block, at);
        if (!next || at + next.size > block.length) break;
        at += next.size;
        marks.push(from + at);
      }
      if (at) continue;
      if (song.size - from > 64 * 1024) throw new Error('The song could not be counted.');
      return; // the end: what is left is a tag, not sound
    }
  };
  const table = { counted: !steady, rate: header.rate, channels: header.mono ? 1 : 2, lead, samples: header.samples, count, exact: steady };
  table.frames = async (from, to) => {
    if (!steady) {
      try { await countTo(Math.min(to, count)); table.exact = true; } catch { song.signal?.throwIfAborted(); if (marks.length <= to) table.exact = false; }
      if (table.exact) return readBytes(song, marks[Math.min(from, marks.length - 1)], marks[Math.min(to, marks.length - 1)]);
    }
    const guess = frame => {
      if (steady || !contents || count === Infinity) return first + (frame * average);
      const part = Math.min(99.999, frame / count * 100), i = Math.floor(part), a = contents[i], b = i < 99 ? contents[i + 1] : 256;
      return first + ((a + ((b - a) * (part - i))) / 256 * length);
    };
    const start = Math.max(first, Math.floor(guess(from)) - (steady ? 2 : 0));
    const part = await readBytes(song, start, Math.min(song.size, Math.ceil(guess(to)) + 4));
    const at = start === first ? 0 : syncMp3(part, 0);
    if (at < 0) throw new Error('The place was not found in the song.');
    return part.subarray(at);
  };
  return table;
}

/** Reads what is needed to find any place in the song later. */
export async function openSong(url, signal) {
  const song = { url, signal, size: null };
  const head = await readBytes(song, 0, HEAD_BYTES);
  return text(head, 4) === 'ftyp' ? openMp4(song, head) : openMp3(song, head);
}

const to16 = samples => {
  const out = new Int16Array(samples.length);
  for (let i = 0; i < out.length; i += 1) out[i] = Math.max(-32768, Math.min(32767, Math.round(samples[i] * 32768)));
  return out;
};

/** Sound from `from` to `to` seconds: { left, right, rate, start } with `start` in samples of the song. */
export async function decodeWindow(song, from, to) {
  const { rate, samples, lead, count } = song;
  const first = Math.max(0, Math.floor(((Math.max(0, from) * rate) + lead) / samples)), last = Math.min(count, Math.ceil(((to * rate) + lead) / samples) + 1);
  const rolled = Math.max(0, first - PRE_ROLL);
  if (last <= first) throw new Error('That place is past the end of the song.');
  const bytes = await song.frames(rolled, last);
  const decoded = await new OfflineAudioContext(song.channels, 1, rate).decodeAudioData(bytes.buffer.byteLength === bytes.length ? bytes.buffer : bytes.slice().buffer);
  const drop = (first - rolled) * samples;
  const left = to16(decoded.getChannelData(0).subarray(drop));
  return { left, right: song.channels > 1 ? to16(decoded.getChannelData(1).subarray(drop)) : left, rate, start: (first * samples) - lead, exact: song.exact };
}
