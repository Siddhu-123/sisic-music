// Prototype: the song itself is the record's surface, and the needle reads it from there.
// ?quiet=1 sends the sound nowhere (used by the automatic checks).
import '../../../src/theme.css';
import '../../../src/player.css';
import { CUT_RATE, ENV_BINS, TURN_SAMPLES, TURN_SECONDS } from './cutter.js';
import { createRenderer, DISC } from './renderer.js';

const quiet = new URLSearchParams(location.search).has('quiet');
const RATE = 44100, TAU = Math.PI * 2, DEG = 180 / Math.PI;
const RIM_MM = 87.5; // a 7-inch single
const LAND_MS = 150; // how long the arm takes to come down
const $ = id => document.getElementById(id);
const deck = $('deck'), record = $('record'), label = $('label'), arm = $('arm');
const clock = seconds => `${Math.floor(Math.max(0, seconds) / 60)}:${String(Math.floor(Math.max(0, seconds) % 60)).padStart(2, '0')}`;
const ms = value => `${value < 10 ? value.toFixed(2) : Math.round(value)} ms`;

const renderer = createRenderer($('grooves'));
const loupe = $('loupe').getContext('2d');
const cutter = new Worker(new URL('./cutter.js', import.meta.url), { type: 'module' });

let groove = null, pcm = null;          // the record on the platter; its samples until the audio thread takes them
let audio = null, platter = null, starting = null;
let motorOn = false, ratio = 1;
let needle = 'rest';                    // rest | down | held (lifted by hand) | landing
let armTurn = 0;                        // the turn the arm stands over when it is not in the groove
let offset = 0;                         // disc angle on screen = platter angle + offset
let last = { time: 0, angle: 0, position: 0, speed: 0, down: false };
let geometry = null, frame = 0, landing = 0;
const costs = {}, jsTimes = [];

/* ---- Arm geometry, measured from the rendered deck ---- */
function measure() {
  if (needle === 'held') return;
  deck.style.removeProperty('--tonearm-width');
  const read = () => {
    const style = getComputedStyle(arm), origin = style.transformOrigin.split(' ').map(Number.parseFloat);
    const box = deck.getBoundingClientRect(), disc = record.parentElement.getBoundingClientRect();
    const pivot = { x: box.left + arm.offsetLeft + origin[0], y: box.top + arm.offsetTop + origin[1] };
    const centre = { x: disc.left + (disc.width / 2), y: disc.top + (disc.height / 2) };
    const matrix = new DOMMatrixReadOnly(style.transform), rendered = Math.atan2(-matrix.b, matrix.a);
    const tip = arm.querySelector('.turntable__stylus').getBoundingClientRect();
    const dx = pivot.x - (tip.left + (tip.width / 2)), dy = tip.top + (tip.height / 2) - pivot.y;
    const reach = { x: pivot.x - centre.x, y: centre.y - pivot.y };
    return { pivot, centre, radius: record.offsetWidth / 2, length: Math.hypot(dx, dy), distance: Math.hypot(reach.x, reach.y), toCentre: Math.atan2(reach.y, reach.x), tipLead: Math.atan2(dy, dx) - rendered };
  };
  arm.style.transition = 'none';
  let g = read();
  const short = (g.distance - (DISC.inner * g.radius)) - g.length;
  if (short > 0.5) { deck.style.setProperty('--tonearm-width', `${arm.offsetWidth * (1 + ((short + 2) / g.length))}px`); g = read(); }
  geometry = g;
  requestAnimationFrame(() => { arm.style.transition = ''; });
  const size = Math.round(g.radius * 2 * Math.min(2, devicePixelRatio || 1));
  const canvas = $('grooves');
  if (canvas.width !== size) { canvas.width = size; canvas.height = size; }
  wake();
}
const radiusOfTurn = turn => DISC.outer - ((DISC.outer - DISC.inner) * turn / (groove?.turns || 1));
const turnOfRadius = radius => (DISC.outer - radius) / (DISC.outer - DISC.inner) * (groove?.turns || 1);
// Bearing of the needle from the pivot when it stands at this radius.
const bearingOfRadius = radius => {
  const { distance: d, length: l, radius: size, toCentre } = geometry, r = radius * size;
  return toCentre + Math.acos(Math.max(-1, Math.min(1, ((d * d) + (l * l) - (r * r)) / (2 * d * l))));
};
const needleAt = radius => {
  const { pivot, centre, length, radius: size } = geometry, bearing = bearingOfRadius(radius);
  return [(pivot.x - (length * Math.cos(bearing)) - centre.x) / size, (pivot.y + (length * Math.sin(bearing)) - centre.y) / size];
};
// Where on the turning disc the needle touches, as a share of a turn.
const needleBearing = turn => { const [x, y] = needleAt(radiusOfTurn(turn)); return Math.atan2(y, x) / TAU; };
const REST_RADIUS = 1.24;

/* ---- Making a record ---- */
let job = 0;
async function press(name, bytes) {
  const id = ++job, began = performance.now();
  stopAll();
  $('readout').textContent = 'Cutting the record…';
  const decoded = await new OfflineAudioContext(2, 1, RATE).decodeAudioData(bytes);
  const left = decoded.getChannelData(0).slice();
  const right = decoded.numberOfChannels > 1 ? decoded.getChannelData(1).slice() : left;
  costs.decode = performance.now() - began;
  const cutAt = performance.now();
  const cut = await new Promise((resolve, reject) => {
    cutter.onmessage = event => { if (event.data.id === id) resolve(event.data); };
    cutter.onerror = reject;
    cutter.postMessage({ id, left, right, rate: RATE }, left === right ? [left.buffer] : [left.buffer, right.buffer]);
  });
  if (id !== job) return;
  costs.cut = performance.now() - cutAt;
  const loadAt = performance.now();
  renderer.load(cut, { turnSamples: TURN_SAMPLES, bins: ENV_BINS });
  renderer.finish();
  costs.upload = performance.now() - loadAt;
  groove = cut; pcm = { left: cut.left, right: cut.right };
  const seconds = cut.samples / CUT_RATE;
  $('label-title').textContent = name; $('label-time').textContent = clock(seconds);
  const drawAt = performance.now();
  measure(); paint(0); renderer.finish();
  costs.first = performance.now() - drawAt;
  costs.total = performance.now() - began;
  if (platter) handOver();
  const pitch = (DISC.outer - DISC.inner) * RIM_MM / cut.turns;
  let metres = 0;
  for (let turn = 0; turn < cut.turns; turn += 1) metres += TAU * radiusOfTurn(turn) * RIM_MM / 1000 * Math.min(1, cut.turns - turn);
  list('facts', [['Song length', clock(seconds)], ['Turns at 45 rpm', cut.turns.toFixed(2)], ['One turn', `${TURN_SECONDS.toFixed(3)} s`], ['Space between turns', `${pitch.toFixed(3)} mm`], ['Groove, unrolled', `${metres.toFixed(1)} m`]]);
  showCosts();
  $('readout').textContent = 'Press Start, or put the needle on the record';
}
const list = (id, rows) => { $(id).innerHTML = rows.map(([name, value]) => `<dt>${name}</dt><dd>${value}</dd>`).join(''); };
function showCosts() {
  const gpu = renderer.readTimers(), mean = values => values.reduce((sum, value) => sum + value, 0) / (values.length || 1);
  list('costs', [['Decode the file', ms(costs.decode)], ['Cut the groove (off the page thread)', ms(costs.cut)], ['Hand it to the graphics chip', ms(costs.upload)], ['First drawing', ms(costs.first)], ['File to finished record', ms(costs.total)],
    ['Page thread, each frame', jsTimes.length ? ms(mean(jsTimes)) : '–'], ['Graphics chip, each frame', gpu.length ? ms(mean(gpu)) : 'not readable'],
    ['Memory for the texture', `${((groove.cut.length + groove.env.length) / 1e6).toFixed(1)} MB`]]);
}

/* ---- Sound ---- */
function handOver() {
  if (!pcm) return;
  const { left, right } = pcm; pcm = null;
  platter.port.postMessage({ type: 'record', left, right });
}
function ready() {
  starting ||= (async () => {
    audio = new AudioContext({ sampleRate: RATE, latencyHint: 'interactive' });
    const resumed = audio.resume(); // inside the click, or the browser keeps it silent
    await audio.audioWorklet.addModule(new URL('./platter-worklet.js', import.meta.url));
    await resumed;
    platter = new AudioWorkletNode(audio, 'platter', { numberOfInputs: 0, outputChannelCount: [2] });
    // Not `sinkId: none`: Brave runs that clock about six times too slow in a background tab.
    platter.connect(new GainNode(audio, { gain: quiet ? 0 : 1 })).connect(audio.destination);
    platter.port.onmessage = ({ data }) => {
      last = data;
      if (data.ended) { lift('rest'); motor(false); }
      wake();
    };
    feel(); handOver();
  })();
  return starting;
}
const tell = message => platter?.port.postMessage(message);
const feel = () => tell({ type: 'feel', stop: Number($('stop').value), start: 0.7 });
function motor(on) {
  motorOn = on; tell({ type: 'motor', on, ratio });
  $('start').classList.toggle('is-on', on);
  wake();
}
function stopAll() { clearTimeout(landing); if (platter) { tell({ type: 'lift' }); motor(false); } needle = 'rest'; }

/* ---- Where everything is, right now, as heard ---- */
function now() {
  const heard = audio ? audio.currentTime - (audio.outputLatency || audio.baseLatency || 0) : 0;
  const ahead = Math.max(-0.25, Math.min(0.1, heard - last.time)) * last.speed;
  const angle = last.angle + ahead, position = last.position + ahead;
  // In the groove, the music decides the disc's angle: the note being heard is the one under the needle.
  if (needle === 'down' && last.down) { armTurn = position; offset = position + needleBearing(position) - angle; }
  return { angle: angle + offset, raw: angle, speed: last.speed };
}

function lift(to) {
  now();
  clearTimeout(landing);
  tell({ type: 'lift' });
  needle = to;
  wake();
}
function drop() {
  needle = 'landing';
  wake();
  clearTimeout(landing);
  landing = setTimeout(() => {
    tell({ type: 'drop', turn: armTurn, offset, bearing: needleBearing(armTurn) });
    last = { ...last, down: false };
    needle = 'down';
    wake();
  }, LAND_MS);
}

/* ---- Drawing ---- */
function paint(speed) {
  const canvas = $('grooves'), size = canvas.width, state = now();
  const motion = speed / 60;
  const radius = needle === 'rest' ? REST_RADIUS : radiusOfTurn(armTurn);
  const lifted = needle !== 'down';
  renderer.timed(() => {
    // With the arm parked, the magnifier shows a spot a third of the way in.
    const zoom = Number($('zoom').value), side = Math.min(560, size);
    renderer.draw({ width: side, height: side, origin: needleAt(needle === 'rest' ? radiusOfTurn(groove.turns / 3) : radius), scale: 280 / side / (geometry.radius * zoom), angle: state.angle, motion });
    loupe.drawImage(canvas, 0, size - side, side, side, 0, 0, 560, 560);
    renderer.draw({ width: size, height: size, scale: 2 / size, angle: state.angle, motion });
  });
  label.style.transform = `rotate(${(state.angle % 1) * 360}deg)`;
  arm.style.setProperty('--tonearm-angle', `${(bearingOfRadius(radius) - geometry.tipLead) * DEG}deg`);
  arm.classList.toggle('turntable__tonearm--lifted', lifted && needle !== 'landing');
  arm.classList.toggle('turntable__tonearm--dragging', needle === 'held' || needle === 'down');
  $('tip').classList.toggle('is-up', lifted);
  $('tip').hidden = needle === 'rest';
}
let shown = 0;
function tick(at) {
  frame = 0;
  const began = performance.now();
  if (!groove || !geometry) return;
  paint(last.speed);
  jsTimes.push(performance.now() - began); if (jsTimes.length > 120) jsTimes.shift();
  if (at - shown > 250) {
    shown = at;
    const heard = clock(armTurn * TURN_SECONDS), rpm = Math.abs(last.speed * 60);
    $('readout').textContent = needle === 'held' ? `Needle up, over ${heard}` : needle === 'rest' ? (rpm > 0.2 ? `${rpm.toFixed(0)} rpm, needle up` : 'Press Start, or put the needle on the record')
      : rpm < 0.2 ? `Stopped at ${heard}, turn ${Math.floor(armTurn) + 1}` : `${heard} · turn ${Math.max(1, Math.floor(armTurn) + 1)} of ${Math.ceil(groove.turns)} · ${rpm.toFixed(0)} rpm`;
    if (needle === 'down') record.setAttribute('aria-valuenow', Math.round(armTurn / groove.turns * 100));
    showCosts();
  }
  if (motorOn || Math.abs(last.speed) > 0.0001 || needle === 'held' || needle === 'landing' || at < settleUntil) frame = requestAnimationFrame(tick);
}
let settleUntil = 0;
function wake() { settleUntil = performance.now() + 300; if (!frame) frame = requestAnimationFrame(tick); }

/* ---- Hands ---- */
$('start').onclick = async () => {
  await ready();
  if (motorOn) { motor(false); return; }
  if (needle === 'rest') { armTurn = -0.4; drop(); }
  motor(true);
};
for (const button of document.querySelectorAll('[data-rpm]')) button.onclick = () => {
  document.querySelectorAll('[data-rpm]').forEach(other => other.classList.toggle('is-active', other === button));
  ratio = button.dataset.rpm === '33' ? (100 / 3) / 45 : 1;
  if (motorOn) motor(true);
};
$('zoom').oninput = () => { $('zoom-out').textContent = `${$('zoom').value}×`; wake(); };
$('stop').oninput = () => { $('stop-out').textContent = `${Number($('stop').value).toFixed(1)} s`; feel(); };
$('zoom').oninput(); $('stop').oninput();

const pointerBearing = event => Math.atan2(event.clientY - geometry.pivot.y, geometry.pivot.x - event.clientX);
let grip = null;
arm.addEventListener('pointerdown', event => {
  if (!groove || event.button) return;
  event.preventDefault();
  arm.setPointerCapture(event.pointerId);
  measurePosition();
  ready();
  const radius = needle === 'rest' ? REST_RADIUS : radiusOfTurn(now() && armTurn);
  lift('held');
  armTurn = turnOfRadius(radius);
  grip = { id: event.pointerId, lead: bearingOfRadius(radius) - pointerBearing(event) };
});
arm.addEventListener('pointermove', event => {
  if (grip?.id !== event.pointerId) return;
  const { distance: d, length: l, radius: size, toCentre } = geometry;
  const bearing = Math.max(bearingOfRadius(DISC.inner), Math.min(bearingOfRadius(REST_RADIUS), pointerBearing(event) + grip.lead));
  armTurn = turnOfRadius(Math.sqrt((d * d) + (l * l) - (2 * d * l * Math.cos(bearing - toCentre))) / size);
});
const letGo = async event => {
  if (grip?.id !== event.pointerId) return;
  grip = null;
  await ready();
  const radius = radiusOfTurn(armTurn);
  if (radius > 1) { needle = 'rest'; motor(false); return; }
  if (radius > DISC.outer) armTurn = Math.max(armTurn, -0.6);
  drop();
  if (!motorOn) motor(true);
};
arm.addEventListener('pointerup', letGo); arm.addEventListener('pointercancel', letGo);

// The page may have scrolled since the deck was measured.
function measurePosition() {
  const disc = record.parentElement.getBoundingClientRect(), x = disc.left + (disc.width / 2), y = disc.top + (disc.height / 2);
  const dx = x - geometry.centre.x, dy = y - geometry.centre.y;
  geometry.centre = { x, y }; geometry.pivot = { x: geometry.pivot.x + dx, y: geometry.pivot.y + dy };
}
let hand = null;
const discBearing = event => Math.atan2(event.clientY - geometry.centre.y, event.clientX - geometry.centre.x) / TAU;
record.addEventListener('pointerdown', async event => {
  if (!groove || event.button) return;
  event.preventDefault();
  record.setPointerCapture(event.pointerId);
  measurePosition();
  hand = { id: event.pointerId, bearing: discBearing(event), angle: null };
  const mine = hand;
  await ready();
  if (hand !== mine) return;
  hand.angle = now().raw;
  tell({ type: 'hand', angle: hand.angle });
  wake();
});
record.addEventListener('pointermove', event => {
  if (hand?.id !== event.pointerId || hand.angle == null) return;
  const bearing = discBearing(event); let moved = bearing - hand.bearing;
  moved -= Math.round(moved);
  hand.bearing = bearing; hand.angle += moved;
  tell({ type: 'hand', angle: hand.angle });
});
const release = event => { if (hand?.id !== event.pointerId) return; hand = null; tell({ type: 'hand', angle: null }); wake(); };
record.addEventListener('pointerup', release); record.addEventListener('pointercancel', release);

/* ---- Songs ---- */
const songs = [['Sweet Sun', 'sweet-sun'], ['Street of Love', 'street-of-love'], ['No Cadillac', 'no-cadillac']];
const mark = chosen => [...$('songs').children].forEach(item => item.classList.toggle('is-active', item === chosen));
const failed = error => { console.error(error); $('readout').textContent = `Could not read that file: ${error.message}`; };
for (const [name, file] of songs) {
  const button = Object.assign(document.createElement('button'), { type: 'button', textContent: name });
  button.onclick = async () => { mark(button); try { await press(name, await (await fetch(`/tests/browser/audio/${file}.mp3`)).arrayBuffer()); } catch (error) { failed(error); } };
  $('songs').append(button);
}
const own = document.createElement('label');
own.innerHTML = 'Open a song<input type="file" accept="audio/*,.m4a,.mp3">';
own.firstElementChild.onchange = async event => { const [file] = event.target.files; if (!file) return; mark(own); try { await press(file.name.replace(/\.\w+$/, '').replace(/\s*\[[^\]]*\]$/, ''), await file.arrayBuffer()); } catch (error) { failed(error); } };
$('songs').append(own);

await document.fonts?.ready;
measure();
new ResizeObserver(measure).observe(deck);
window.__lab = { renderer, get groove() { return groove; }, get last() { return last; }, get state() { return { needle, armTurn, offset, motorOn, geometry, costs, now: now() }; }, needleAt, radiusOfTurn, needleBearing };
$('songs').firstElementChild.click();
