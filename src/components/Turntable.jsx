import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { LoaderCircle, Pause, Play, Repeat, Repeat1, Shuffle, SkipBack, SkipForward } from 'lucide-react';
import { REPEAT_LABELS, SHUFFLE_LABELS } from './componentUtils.jsx';
import { RecordSurface } from './RecordSurface.jsx';
import { PitchFader } from './PitchFader.jsx';
import { DeckDisplay } from './DeckDisplay.jsx';
import { formatTime } from '../utils/format.js';
import { DISC, PLACES } from '../vinyl/disc.js';
import { alignedLength, angleForPlace, createArm, placeOfRadius, placeUnderNeedle, radiusOfPlace } from '../vinyl/arm.js';
import { PlatterVoice, TURN_SECONDS } from '../vinyl/PlatterVoice.js';
import { createHand } from '../vinyl/hand.js';
import { createRenderer } from '../vinyl/grooveRenderer.js';
import { changeRecord } from '../vinyl/recordChange.js';
import { gatherSpeed } from '../vinyl/gather.js';
import { fitsSong, forgetGroovePicture, newerGroovePicture, readGroovePicture } from '../services/groovePictures.js';
import { isIOSDevice } from '../services/iosAudio.js';
import { displayTrackTitle } from '../services/titleClean.js';

const DEG = 180 / Math.PI, TAU = Math.PI * 2;
const TAP_MS = 180;           // a still finger for longer than this holds the record
const LIFT_MS = 420;          // held this long without turning, the record comes off the platter
const SETTLE_MS = 260;        // a lifted record going back onto the platter
const PRESS_MS = 130;         // the start key held down
const OVER_MS = 300;          // the arm on its way from its rest to the first groove
const LANDING_MS = 150;       // the arm coming down
const REST_RADIUS = 1.16;     // the arm on its rest, beside the record

const clamp = (value, low, high) => Math.max(low, Math.min(high, value));
const idOf = song => song.songKey || song.id || '';

/**
 * The deck. The groove's place under the needle comes from the audio clock, and both the arm and the turn of the
 * record follow from it, so the note being heard is the one the needle stands on.
 *
 * `display` draws the phone's lit panel, which stands on the deck between the record and the keys. `before` and `after`
 * are the songs a lifted record makes room for; `sleeveRef` is the cover the record comes out of. `aimStore` is told where
 * the needle would land while the arm is held.
 */
export function Turntable({ player, song, artwork, lyrics, lyricsOpen, onToggleLyrics, display, before, after, sleeveRef, aimStore }) {
  const { audioRef, progressStore, isPlaying, isBuffering, isPlayRequested, rpm, pitchModifier, pitchRange, shuffleMode, repeatMode } = player;
  const songId = idOf(song);
  const deckRef = useRef(null);
  const vinylRef = useRef(null);
  const carryRef = useRef(null);
  const armRef = useRef(null);
  const leavingRef = useRef(null);
  const [grooveReady, setGrooveReady] = useState(false);
  const [grooveShown, setGrooveShown] = useState(0); // counts the pictures, so a newer one is fitted to the song too
  const [canvasRound, setCanvasRound] = useState(0);
  const seconds = useSyncExternalStore(progressStore.subscribe, () => progressStore.getSnapshot().duration || 0);
  const hasLength = seconds > 0;
  const [mode, setMode] = useState(null); // null | record | arm | swap
  const [note, setNote] = useState('');   // what the hand is doing, for the display
  // A new song is a new record. `stage`: null | change | press (the start key) | over (the arm on its way).
  const [records, setRecords] = useState({ on: song, leaving: null, stage: null });
  if (idOf(records.on) !== songId) setRecords({ on: song, leaving: records.on, stage: 'change' });
  const { leaving, stage } = records;
  const playerRef = useRef(player);
  useEffect(() => { playerRef.current = player; }, [player]);

  // Everything that moves lives here and is drawn once a frame, outside React.
  const moving = useRef({
    arm: null, armLead: 0, renderer: null, cut: false, grooves: null,
    place: 0, angle: 0, spin: 0, bearing: null,
    hand: null, grip: null, needle: 'down', landing: 0,
    change: null, drawn: '', label: '', cover: null, reading: false, onDeck: '', landed: null, thrown: null, start: null,
    frame: 0, lastAt: 0, spokenAt: 0, still: false,
  });

  const lengthInTurns = useCallback(() => (audioRef.current?.duration || 0) / TURN_SECONDS, [audioRef]);

  const paint = useCallback(speed => {
    const deck = moving.current;
    const { arm, renderer, cut, grooves } = deck;
    const share = deck.angle - Math.floor(deck.angle);
    vinylRef.current?.style.setProperty('--record-rotation', `${share * 360}deg`);
    armRef.current?.style.setProperty('--tonearm-angle', `${(deck.bearing - deck.armLead) * DEG}deg`);
    if (!renderer || !cut || !arm) return;
    const motion = speed / 60, size = grooves.width, picture = `${share} ${motion}`;
    if (picture === deck.drawn) return;
    deck.drawn = picture;
    renderer.draw({ width: size, height: size, scale: 2 / size, angle: deck.angle, motion });
  }, []);

  /** Puts the record where the hand has it at `now` and makes that heard. Gives its speed. */
  const turnByHand = useCallback(now => {
    const deck = moving.current;
    const { place, speed, rides } = deck.hand.motion.read(now, audioRef.current.targetMotorRate / TURN_SECONDS);
    deck.place = place;
    playerRef.current.scratchTo(place * TURN_SECONDS, { rate: speed * TURN_SECONDS, rides });
    if (deck.hand.turned) {
      const { platter } = audioRef.current;
      setNote(`Moving to ${formatTime(place * TURN_SECONDS)}${platter?.holds ? '' : !platter || platter.failed ? ' · no sound' : ' · loading sound'}`);
    }
    return speed;
  }, [audioRef]);

  const wake = useCallback(() => {
    const deck = moving.current;
    if (deck.frame) return;
    deck.lastAt = performance.now();
    const tick = now => {
      deck.frame = 0;
      const engine = audioRef.current, { arm } = deck;
      if (!engine || !arm) return;
      const dt = Math.min(0.1, Math.max(0, (now - deck.lastAt) / 1000));
      deck.lastAt = now;
      const turns = lengthInTurns(), { platter, element } = engine;
      const sounds = element && !element.paused && element.readyState > 2;
      const rate = platter?.holds ? platter.rate : sounds && element.currentTime > 0 ? element.playbackRate : 0; // it says it plays a little before it does
      let speed = rate / TURN_SECONDS, busy = sounds || Boolean(platter?.holds);

      if (deck.hand?.holding) {
        busy = true;
        speed = turnByHand(now);
        deck.angle = angleForPlace(arm, deck.place, turns);
        deck.start = null;
      } else if (deck.change) {
        busy = true; speed = 0;
        deck.angle = deck.change.angle;
      } else if (deck.needle !== 'down') {
        // Needle up: the platter turns on by itself while the song waits.
        const wanted = engine.isPlaying ? engine.targetMotorRate / TURN_SECONDS : 0;
        deck.spin += clamp(wanted - deck.spin, -dt, dt);
        speed = deck.spin; busy = true;
        if (!deck.still && deck.needle !== 'off') deck.angle += speed * dt;
      } else {
        const actual = engine.currentTime / TURN_SECONDS, guess = deck.place + (speed * dt), off = actual - guess;
        // The clock of an <audio> element ticks unevenly, so it steers the record rather than moving it.
        deck.place = Math.abs(off) > 0.12 ? actual : guess + (off * Math.min(1, dt * (platter?.holds ? 30 : 8)));
        if (Math.abs(off) > 1e-4) busy = true;
        deck.spin = speed;
        const exact = angleForPlace(arm, deck.place, turns);
        const lead = deck.start && !deck.still ? gatherSpeed(deck.start, exact, speed, now) : 0;
        if (!lead && speed) deck.start = null;
        if (!deck.still) deck.angle = exact + lead;
      }

      // In the groove the arm stands exactly at the note; it swings over only after a jump.
      const resting = deck.change ? !deck.change.over : deck.needle === 'off' || !(turns || deck.start);
      const wanted = deck.grip ? deck.grip.bearing : arm.bearingAt(resting ? REST_RADIUS : radiusOfPlace(deck.place, turns));
      const gap = wanted - (deck.bearing ?? wanted);
      const jump = Math.abs(gap) > 0.004 && !deck.grip && !deck.hand?.holding;
      deck.bearing = jump ? deck.bearing + (gap * (1 - Math.exp(-dt * 11))) : wanted;
      armRef.current?.classList.toggle('turntable__tonearm--lifted', Boolean(deck.change) || deck.needle === 'held' || deck.needle === 'off' || !turns || (jump && Math.abs(gap) > 0.02));
      busy ||= jump;
      // With reduced motion a playing record stands still, and each report of the time moves the arm.
      if (deck.still && deck.needle === 'down' && !deck.hand && !deck.change && !jump) busy = false;

      paint(speed);
      if (now - deck.spokenAt > 500 && turns) {
        deck.spokenAt = now;
        const seconds = deck.place * TURN_SECONDS;
        for (const slider of [vinylRef.current, armRef.current]) {
          slider?.setAttribute('aria-valuenow', Math.round(deck.place / turns * 100));
          slider?.setAttribute('aria-valuetext', formatTime(seconds));
        }
      }
      if (busy) deck.frame = requestAnimationFrame(tick);
    };
    deck.frame = requestAnimationFrame(tick);
  }, [audioRef, lengthInTurns, paint, turnByHand]);

  // Anything that can move the record starts the drawing; it stops by itself when all is still.
  useEffect(() => {
    moving.current.reading = Boolean(deckRef.current.parentElement.querySelector('.deck-panel.is-reading'));
    wake();
  });
  useEffect(() => progressStore.subscribe(wake), [progressStore, wake]);
  useEffect(() => {
    const query = window.matchMedia('(prefers-reduced-motion: reduce)');
    const read = () => { moving.current.still = query.matches; wake(); };
    read();
    query.addEventListener('change', read);
    return () => query.removeEventListener('change', read);
  }, [wake]);

  // Read the deck as drawn, so the stylesheet can change its proportions without touching the needle.
  useEffect(() => {
    const deck = moving.current, plinth = deckRef.current;
    const measure = () => {
      if (deck.grip || deck.hand) return;
      const read = () => {
        const arm = armRef.current, box = plinth.getBoundingClientRect(), disc = vinylRef.current.getBoundingClientRect();
        const style = getComputedStyle(arm), origin = style.transformOrigin.split(' ').map(Number.parseFloat);
        const pivot = { x: arm.offsetLeft + origin[0], y: arm.offsetTop + origin[1] };
        const matrix = new DOMMatrixReadOnly(style.transform);
        const tip = arm.querySelector('.turntable__stylus').getBoundingClientRect();
        // The page slides in as it opens, so everything is taken from the plinth's own corner.
        const across = pivot.x - (tip.left + (tip.width / 2) - box.left), down = tip.top + (tip.height / 2) - box.top - pivot.y;
        deck.armLead = Math.atan2(down, across) - Math.atan2(-matrix.b, matrix.a);
        return createArm({ pivot, centre: { x: disc.left + (disc.width / 2) - box.left, y: disc.top + (disc.height / 2) - box.top }, length: Math.hypot(across, down), radius: vinylRef.current.offsetWidth / 2 });
      };
      plinth.style.removeProperty('--tonearm-width');
      let arm = read();
      // Cut the arm to the length at which the needle follows the groove, wherever the stylesheet puts the pivot.
      const reach = alignedLength(Math.hypot(arm.pivot.x - arm.centre.x, arm.pivot.y - arm.centre.y), arm.radius);
      if (Math.abs(reach - arm.length) > 0.5) { plinth.style.setProperty('--tonearm-width', `${armRef.current.offsetWidth * reach / arm.length}px`); arm = read(); }
      plinth.style.setProperty('--rest-angle', `${(arm.bearingAt(REST_RADIUS) - deck.armLead) * DEG}deg`);
      deck.arm = arm; deck.bearing = null;
      const size = Math.round(arm.radius * 2 * Math.min(2, window.devicePixelRatio || 1));
      if (deck.grooves && deck.grooves.width !== size) { deck.grooves.width = size; deck.grooves.height = size; deck.drawn = ''; }
      wake();
    };
    const canvas = document.createElement('canvas');
    canvas.className = 'turntable__grooves turntable__grooves--cut';
    vinylRef.current.querySelector('.turntable__vinyl-surface').insertBefore(canvas, vinylRef.current.querySelector('.turntable__label'));
    deck.grooves = canvas; deck.drawn = '';
    try { deck.renderer = createRenderer(canvas); } catch { deck.renderer = null; } // without WebGL 2 the plain record stays
    const redraw = () => setCanvasRound(round => round + 1); // a phone takes the drawing away from apps in the background
    canvas.addEventListener('webglcontextlost', redraw);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(plinth);
    return () => {
      observer.disconnect();
      canvas.removeEventListener('webglcontextlost', redraw);
      cancelAnimationFrame(deck.frame); deck.frame = 0;
      deck.renderer?.dispose(); deck.renderer = null; deck.grooves = null;
      canvas.remove();
    };
  }, [canvasRound, wake]);

  // Lets a hand on the deck be heard. Nothing is read or decoded until one comes down.
  useEffect(() => {
    const engine = audioRef.current;
    if (!hasLength || !engine?.src) return undefined;
    const voice = new PlatterVoice(engine);
    engine.platter = voice;
    return () => voice.dispose({ align: true });
  }, [audioRef, hasLength, songId]);

  // The change of a record. The song waits for the needle (see setStartGate), unless it is already playing over a fade.
  useLayoutEffect(() => {
    const deck = moving.current, old = leavingRef.current, record = vinylRef.current.querySelector('.turntable__vinyl-surface');
    const { thrown } = deck;
    deck.thrown = null;
    const cover = sleeveRef.current?.closest('.sleeve'), lastCover = deck.cover;
    deck.cover = cover;
    if (!old) { deck.onDeck = songId; return undefined; }
    deck.place = 0;
    let moves = null, timer = 0;
    const later = (step, ms) => { timer = setTimeout(step, ms); };
    const showStage = next => setRecords(now => ({ ...now, stage: next }));
    const finish = () => {
      clearTimeout(timer);
      deck.start = { angle: deck.change?.angle ?? deck.angle };
      deck.change = null;
      deck.onDeck = songId;
      setRecords(now => ({ ...now, leaving: null, stage: null }));
      deck.landed?.();
      wake();
    };
    // Nobody is looking: the record simply lies there when they do.
    if (document.hidden || deck.still || !deck.arm) { deck.bearing = null; finish(); deck.start = null; return undefined; }
    // The old record and its cover are kept as pictures of the moment it was lifted.
    if (deck.cut && deck.renderer) {
      deck.drawn = ''; // only a picture drawn just now can be copied
      paint(0);
      const groove = document.createElement('canvas');
      groove.width = deck.grooves.width; groove.height = deck.grooves.height;
      groove.getContext('2d').drawImage(deck.grooves, 0, 0);
      old.prepend(groove);
    }
    if (deck.label) { const label = new Image(); label.decoding = 'sync'; label.src = deck.label; old.lastElementChild.append(label); }
    old.style.setProperty('--record-rotation', vinylRef.current.style.getPropertyValue('--record-rotation'));
    // An iPhone starts a song at full speed, so there the record gathers it by itself and needs a little way to do so.
    deck.change = { angle: deck.arm.directionAt(DISC.outer) + (isIOSDevice() ? 0.27 : 0), over: false, finish: () => { moves.cancel(); deck.bearing = null; finish(); } };
    moves = changeRecord({ record, leaving: old, cover, lastCover: lastCover?.cloneNode(true), deck: deckRef.current, stacked: Boolean(display), covered: deck.reading, thrown: thrown || undefined });
    later(() => {
      const plays = playerRef.current.isPlayRequested;
      if (plays) showStage('press');
      later(() => { deck.change.over = true; if (plays) showStage('over'); later(finish, OVER_MS); }, plays ? PRESS_MS : 0);
    }, moves.landed);
    wake();
    return () => { clearTimeout(timer); moves.cancel(); deck.change = null; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per song, with the page as it stands then
  }, [songId]);
  const { setStartGate } = player;
  useEffect(() => {
    const deck = moving.current;
    setStartGate((songKey, signal) => (deck.onDeck === songKey ? Promise.resolve() : new Promise(resolve => {
      deck.landed = resolve;
      signal.addEventListener('abort', resolve, { once: true });
      setTimeout(resolve, 2500); // never keep a song waiting for a picture
    })));
    return () => { setStartGate(null); deck.landed?.(); };
  }, [setStartGate]);

  // The song's own groove, about 2 KB. Without one the plain record stays.
  const driveFileId = song.driveFileId || '';
  useEffect(() => {
    const deck = moving.current;
    if (!deck.renderer) return undefined;
    let current = true;
    const show = picture => {
      if (!current || !picture || !deck.renderer) return;
      deck.renderer.load(picture, picture.length / PLACES);
      deck.cut = true; deck.picture = picture; deck.drawn = '';
      setGrooveShown(count => count + 1);
      setGrooveReady(true);
      wake();
    };
    const unread = error => console.warn('The groove picture could not be read:', error);
    const onReturn = () => { if (!document.hidden) newerGroovePicture(driveFileId, deck.cut ? deck.picture : null).then(show).catch(unread); };
    readGroovePicture(driveFileId).then(show).catch(unread);
    document.addEventListener('visibilitychange', onReturn);
    return () => { current = false; document.removeEventListener('visibilitychange', onReturn); deck.renderer?.clear(); deck.cut = false; setGrooveReady(false); };
  }, [canvasRound, driveFileId, wake]);
  // The picture is there before the sound is; the song's length, once known, fits the one to the other.
  useEffect(() => {
    const deck = moving.current;
    if (!grooveReady || !hasLength || isBuffering || !deck.renderer) return;
    if (fitsSong(deck.picture, seconds)) { deck.renderer.setTurns(seconds / TURN_SECONDS); deck.drawn = ''; }
    else { deck.renderer.clear(); deck.cut = false; setGrooveReady(false); forgetGroovePicture(driveFileId).catch(() => {}); }
    wake();
  }, [driveFileId, grooveReady, grooveShown, hasLength, isBuffering, seconds, wake]);

  const letGo = useCallback(() => {
    const deck = moving.current, now = playerRef.current;
    if (deck.hand) { clearTimeout(deck.hand.timer); clearTimeout(deck.hand.lift); if (deck.hand.holding) now.endScratch(); deck.hand = null; }
    clearTimeout(deck.swap);
    carryRef.current?.style.removeProperty('--carry-x');
    carryRef.current?.style.removeProperty('--carry-y');
    carryRef.current?.classList.remove('is-settling');
    if (deck.needle !== 'down') { clearTimeout(deck.landing); deck.needle = 'down'; now.setNeedleLifted(false); }
    deck.grip = null;
    aimStore.update({ aim: null });
    setMode(null); setNote('');
  }, [aimStore]);
  // The needle meets whichever groove is passing under it.
  const landNeedle = useCallback(() => {
    const deck = moving.current, now = playerRef.current, turns = lengthInTurns();
    clearTimeout(deck.landing);
    deck.place = placeUnderNeedle(deck.arm, deck.place, turns, deck.angle);
    deck.needle = 'down';
    now.seek(clamp(deck.place / turns * 100, 0, 100));
    aimStore.update({ aim: null });
    now.setNeedleLifted(false);
    wake();
  }, [aimStore, lengthInTurns, wake]);
  useEffect(() => {
    const onVisibility = () => {
      if (document.hidden) { if (moving.current.needle === 'landing') landNeedle(); letGo(); moving.current.change?.finish(); return; }
      moving.current.bearing = null; // the arm stands where the song has got to meanwhile
      wake();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => { document.removeEventListener('visibilitychange', onVisibility); letGo(); };
  }, [landNeedle, letGo, songId, wake]);

  // Without this iOS answers a hold on the deck with its text loupe, selects the page and never reports the finger lifting.
  useEffect(() => {
    const plinth = deckRef.current;
    const keepHold = event => { if (event.cancelable && event.target.closest('.turntable__vinyl, .turntable__tonearm')) event.preventDefault(); };
    plinth.addEventListener('touchstart', keepHold, { passive: false });
    return () => plinth.removeEventListener('touchstart', keepHold);
  }, []);

  /* ---- Hands ---- */
  // The pointer from the plinth's corner, which is what the measurements use.
  const at = event => { const box = deckRef.current.getBoundingClientRect(); return { x: event.clientX - box.left, y: event.clientY - box.top }; };
  const aroundRecord = event => { const p = at(event); return Math.atan2(p.y - moving.current.arm.centre.y, p.x - moving.current.arm.centre.x) / TAU; };
  const aroundPivot = event => { const p = at(event); return Math.atan2(p.y - moving.current.arm.pivot.y, moving.current.arm.pivot.x - p.x); };
  const seekToPlace = place => player.seek(clamp(place / lengthInTurns() * 100, 0, 100));

  const grabRecord = event => {
    const deck = moving.current;
    if (event.button || !lengthInTurns() || deck.grip || deck.hand || deck.change || deck.needle !== 'down') return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    // A tap must not catch the record, or it would stop dead instead of running down.
    const hand = { id: event.pointerId, around: aroundRecord(event), x: event.clientX, y: event.clientY, motion: null, turn: 0, turned: false, holding: false };
    hand.timer = setTimeout(() => holdRecord(hand), TAP_MS);
    hand.lift = setTimeout(() => liftRecord(hand), LIFT_MS);
    deck.hand = hand;
  };
  const holdRecord = hand => {
    const deck = moving.current, now = playerRef.current;
    if (hand.holding || deck.hand !== hand) return;
    clearTimeout(hand.timer);
    hand.holding = true;
    hand.motion = createHand(deck.place, performance.now(), lengthInTurns());
    now.beginScratch(now.isPlaying);
    wake();
  };
  // Held still, the record comes off the platter and follows the finger. The needle goes to its rest and the song waits.
  const liftRecord = hand => {
    const deck = moving.current, now = playerRef.current;
    if (deck.hand !== hand) return;
    if (hand.holding) { now.endScratch(); hand.holding = false; }
    hand.lifted = true;
    deck.needle = 'off';
    now.setNeedleLifted(true);
    navigator.vibrate?.(14);
    setMode('swap');
    setNote('Drag aside to change the record');
    wake();
  };
  const carryRecord = (hand, event) => {
    const across = event.clientX - hand.x, wide = moving.current.arm.radius, wanted = across < 0 ? after : before;
    hand.to = wanted && Math.abs(across) > wide * 0.5 ? Math.sign(across) : 0;
    // With nothing to come from that side the record only gives a little.
    hand.at = { x: wanted ? across : across * 0.25, y: clamp((event.clientY - hand.y) * 0.3, -wide * 0.3, wide * 0.3) };
    carryRef.current.style.setProperty('--carry-x', `${hand.at.x}px`);
    carryRef.current.style.setProperty('--carry-y', `${hand.at.y}px`);
    setNote(!wanted ? (across < 0 ? 'Nothing comes after this one' : 'Nothing came before this one') : hand.to ? `${across < 0 ? 'Next' : 'Back to'}: ${displayTrackTitle(wanted.song.track)}` : 'Drag aside to change the record');
  };
  const putRecordDown = (hand, cancelled) => {
    const deck = moving.current, to = cancelled ? 0 : hand.to || 0, carry = carryRef.current;
    deck.hand = null;
    if (to) {
      letGo(); // also so the song on the old record is not kept muted: the player may use that voice again
      deck.thrown = hand.at; // it goes on from where the hand let go
      if (to < 0) player.playNext({ reason: 'user-next', index: after.position }); else player.playPrev({ restart: false });
      return;
    }
    carry.classList.add('is-settling');
    carry.style.setProperty('--carry-x', '0px');
    carry.style.setProperty('--carry-y', '0px');
    deck.swap = setTimeout(() => { letGo(); wake(); }, SETTLE_MS);
  };
  const turnRecord = event => {
    const deck = moving.current;
    const { hand } = deck;
    if (hand?.id !== event.pointerId) return;
    if (hand.lifted) { carryRecord(hand, event); return; }
    const way = Math.hypot(event.clientX - hand.x, event.clientY - hand.y);
    const around = aroundRecord(event);
    let moved = around - hand.around;
    moved -= Math.round(moved);
    hand.around = around;
    hand.turn += moved;
    // A finger is never quite still. Once it has turned the record it goes on doing that, and no longer lifts it.
    if (way > 3 && Math.abs(hand.turn) > 0.004) { holdRecord(hand); hand.turned = true; if (mode !== 'record') setMode('record'); }
    if (way > 9 || hand.turned) clearTimeout(hand.lift);
    if (!hand.holding) return;
    hand.motion.move(moved, event.timeStamp);
    turnByHand(Math.max(event.timeStamp, performance.now()));
  };
  const releaseRecord = event => {
    const deck = moving.current;
    const { hand } = deck;
    if (hand?.id !== event.pointerId) return;
    if (hand.lifted) { putRecordDown(hand, event.type !== 'pointerup'); return; }
    const tap = event.type === 'pointerup' && !hand.holding;
    letGo();
    if (tap) player.togglePlay();
    wake();
  };

  const liftArm = event => {
    const deck = moving.current;
    if (event.button || !lengthInTurns() || deck.grip || deck.hand || deck.change || deck.needle === 'off') return;
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);
    clearTimeout(deck.landing);
    const bearing = deck.arm.bearingAt(radiusOfPlace(deck.place, lengthInTurns()));
    deck.grip = { id: event.pointerId, bearing, lead: bearing - aroundPivot(event), from: deck.place };
    deck.needle = 'held';
    player.setNeedleLifted(true);
    setMode('arm');
    setNote(`Needle up at ${formatTime(deck.place * TURN_SECONDS)}`);
    wake();
  };
  const swingArm = event => {
    const deck = moving.current;
    const { grip, arm } = deck;
    if (grip?.id !== event.pointerId) return;
    grip.bearing = clamp(aroundPivot(event) + grip.lead, arm.bearingAt(DISC.inner), arm.bearingAt(DISC.outer));
    deck.place = clamp(placeOfRadius(arm.radiusAt(grip.bearing), lengthInTurns()), 0, lengthInTurns());
    setNote(`Needle over ${formatTime(deck.place * TURN_SECONDS)}`);
    aimStore.update({ aim: deck.place / lengthInTurns() * 100 });
  };
  const lowerArm = event => {
    const deck = moving.current;
    if (deck.grip?.id !== event.pointerId) return;
    // A finger the system took away has chosen nothing: the needle goes back to where it was.
    if (event.type !== 'pointerup') { deck.place = deck.grip.from; letGo(); wake(); return; }
    deck.grip = null;
    deck.needle = 'landing';
    setMode(null); setNote('');
    deck.landing = setTimeout(landNeedle, LANDING_MS);
    wake();
  };

  const stepWithKeys = (event, seconds) => {
    const direction = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1 }[event.key];
    const target = event.key === 'Home' ? 0 : event.key === 'End' ? lengthInTurns() : direction ? moving.current.place + (direction * seconds / TURN_SECONDS) : null;
    if (target == null || !lengthInTurns()) return;
    event.preventDefault();
    event.stopPropagation();
    seekToPlace(target);
  };

  const waiting = isBuffering && isPlayRequested;
  const running = isPlaying || waiting;
  const stopped = stage === 'change'; // as the start key looks: its press belongs to the change of the record
  const pitch = Math.round((pitchModifier - 1) * 1000) / 10;
  const status = note || (stage ? 'Changing record' : waiting ? 'Loading' : isPlaying ? `${rpm === 33 ? '33⅓' : rpm} rpm${pitch ? ` · pitch ${pitch > 0 ? '+' : '−'}${Math.abs(pitch).toFixed(1)}%` : ''}` : 'Stopped');

  return (
    <div className="turntable-shell" onPointerDownCapture={event => { if (event.target.closest('.turntable__vinyl, .turntable__tonearm, .turntable__start')) audioRef.current?.platter?.prepare(); }}>
      <div ref={carryRef} className={`turntable${mode ? ` turntable--${mode}` : ''}${stage ? ' turntable--change' : ''}${grooveReady ? ' turntable--cut' : ''}`}>
        <div className="turntable__top" ref={deckRef}>
          <div className="turntable__platter-bed" style={{ '--label-size': `${DISC.label * 100}%` }}>
            <div
              ref={vinylRef}
              className="turntable__vinyl"
              role="slider"
              tabIndex={0}
              aria-label="Song position on the record. Arrow keys move 2 seconds, Home and End go to the start and the end"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={0}
              onPointerDown={grabRecord}
              onPointerMove={turnRecord}
              onPointerUp={releaseRecord}
              onPointerCancel={releaseRecord}
              onLostPointerCapture={releaseRecord}
              onKeyDown={event => stepWithKeys(event, 2)}
            >
              <div className="turntable__vinyl-surface" aria-hidden="true">
                <RecordSurface labelRatio={DISC.label} />
                <div className="turntable__label" onLoad={event => { moving.current.label = event.target.src; }}>{artwork}</div>
              </div>
              {leaving && <span key={idOf(leaving)} ref={leavingRef} className="disc turntable__leaving" aria-hidden="true"><span className="disc__label" /></span>}
            </div>
            {/* The lamp stays put while the record turns under it. */}
            <span className="turntable__light" aria-hidden="true" />
            <span className="turntable__spindle" aria-hidden="true" />
          </div>
          <span className="turntable__armbase" aria-hidden="true" />
          <span className="turntable__armrest" aria-hidden="true" />

          <button
            type="button"
            ref={armRef}
            className="turntable__tonearm"
            role="slider"
            aria-label="Song position at the needle. Arrow keys move 10 seconds, Home and End go to the start and the end"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={0}
            onPointerDown={liftArm}
            onPointerMove={swingArm}
            onPointerUp={lowerArm}
            onPointerCancel={lowerArm}
            onLostPointerCapture={lowerArm}
            onKeyDown={event => stepWithKeys(event, 10)}
          >
            {/* Needle at 48,60 and pivot at 470,60. The headshell is set at 24.3 degrees to the line between them, see arm.js. */}
            <svg viewBox="0 0 560 120" aria-hidden="true" focusable="false">
              <path className="turntable__arm-grab" d="M470 60H335C262 60 240 106 184 106C160 106 142 102 118 92L48 60" />
              <path className="turntable__arm-tube" d="M470 60H335C262 60 240 106 184 106C160 106 142 102 118 91.6" />
              <path className="turntable__arm-shine" d="M470 57.5H335C260 57.5 238 103.5 184 103.5C161 103.5 143 99.5 119 89.2" />
              <g transform="translate(117.3 91.3) rotate(24.3)">
                <rect className="turntable__arm-collar" x="-10" y="-8.5" width="17" height="17" rx="3" />
                <path className="turntable__headshell" d="M-9 -9L-28 -13H-74C-82 -13 -87 -8 -87 0S-82 13 -74 13H-28L-9 9Z" />
                <path className="turntable__headshell-slots" d="M-30 -5H-48M-30 5H-48" />
                <rect className="turntable__cartridge" x="-84" y="-9" width="26" height="18" rx="2.5" />
                <circle className="turntable__stylus" cx="-76" cy="0" r="3.2" />
              </g>
              <path className="turntable__arm-tube" d="M470 60H506" />
              <rect className="turntable__counterweight" x="498" y="37" width="42" height="46" rx="6" />
              <path className="turntable__counterweight-line" d="M508 38.5V81.500M514 38.5V81.5" />
              <circle className="turntable__gimbal" cx="470" cy="60" r="25" />
              <circle className="turntable__gimbal-cap" cx="470" cy="60" r="11" />
            </svg>
          </button>

        </div>

        {display?.(note)}

        <div className="turntable__front" role="group" aria-label="Turntable controls">
          <button type="button" className={`turntable__start${running && !stopped ? ' is-on' : ''}${stage === 'press' ? ' is-pressed' : ''}`} onClick={player.togglePlay} aria-label={running ? 'Pause' : 'Play'} title={running ? 'Pause' : 'Play'}>
            {waiting && !stage ? <LoaderCircle className="is-spinning" /> : running && !stopped ? <Pause fill="currentColor" /> : <Play fill="currentColor" />}
          </button>
          <div className="turntable__keys turntable__keys--skip">
            <button type="button" onClick={() => player.playPrev({ reason: 'user-prev' })} aria-label="Previous" title="Previous"><SkipBack fill="currentColor" /></button>
            <button type="button" onClick={() => player.playNext({ reason: 'user-next' })} aria-label="Next" title="Next"><SkipForward fill="currentColor" /></button>
          </div>
          {!display && <DeckDisplay player={player} status={status} lyrics={lyrics} open={lyricsOpen} onToggle={onToggleLyrics} />}
          <div className="turntable__keys turntable__keys--order">
            <button type="button" className={shuffleMode !== 'off' ? 'is-active' : ''} onClick={player.toggleShuffle} aria-label={SHUFFLE_LABELS[shuffleMode]} title={SHUFFLE_LABELS[shuffleMode]}><Shuffle /></button>
            <button type="button" className={repeatMode !== 'off' ? 'is-active' : ''} onClick={player.toggleRepeat} aria-label={REPEAT_LABELS[repeatMode]} title={REPEAT_LABELS[repeatMode]}>{repeatMode === 'one' ? <Repeat1 /> : <Repeat />}</button>
          </div>
          <div className="turntable__keys turntable__keys--rpm" role="group" aria-label="Turntable speed">
            <button type="button" className={rpm === 33 ? 'is-active' : ''} aria-pressed={rpm === 33} aria-label="33⅓ rpm" onClick={() => player.setRpm(33)}>33</button>
            <button type="button" className={rpm === 45 ? 'is-active' : ''} aria-pressed={rpm === 45} aria-label="45 rpm" onClick={() => player.setRpm(45)}>45</button>
          </div>
          {/* The phone's deck has room for one speed key; it switches over. */}
          <button type="button" className="turntable__speed" onClick={() => player.setRpm(rpm === 33 ? 45 : 33)} aria-label={`${rpm === 33 ? '33⅓' : rpm} rpm. Change the speed`}>{rpm}</button>
          <PitchFader value={pitchModifier} range={pitchRange} onChange={player.setPitchModifier} onRangeChange={player.setPitchRange} onNote={setNote} />
        </div>
      </div>
    </div>
  );
}
