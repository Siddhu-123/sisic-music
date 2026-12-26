import { AudioGraphManager } from './audioGraph.js';
import { isIOSDevice } from './iosAudio.js';

export const VINYL_PITCH_LIMITS = {
  narrow: 0.08,
  wide: 0.16,
};

const NATIVE_MIN_PLAYBACK_RATE = 0.0625;
const MOTOR_RATE_RAMP_MS = 240;
const SPIN_UP_MS = 700;

export function clampAudioRate(rate, minimum = -8, maximum = 8) {
  return Math.max(minimum, Math.min(maximum, Number(rate) || 0));
}

export function playbackRateFromAngularVelocity(angularVelocity, nominalAngularVelocity, pitchModifier = 1) {
  if (!Number.isFinite(angularVelocity) || !Number.isFinite(nominalAngularVelocity) || nominalAngularVelocity === 0) return 0;
  return clampAudioRate((angularVelocity / nominalAngularVelocity) * pitchModifier);
}

export function exponentialInertiaVelocity(initialVelocity, targetVelocity, elapsedMs, timeConstantMs = 190) {
  const elapsed = Math.max(0, Number(elapsedMs) || 0);
  const timeConstant = Math.max(1, Number(timeConstantMs) || 190);
  return targetVelocity + ((initialVelocity - targetVelocity) * Math.exp(-elapsed / timeConstant));
}

export function vinylBrakeRateAtTime(initialRate, elapsedMs, timeConstantMs = 150) {
  return Math.max(0, exponentialInertiaVelocity(Math.max(0, Number(initialRate) || 0), 0, elapsedMs, timeConstantMs));
}

function nowMs() {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

function abortError() {
  return typeof DOMException === 'function'
    ? new DOMException('Audio source was replaced.', 'AbortError')
    : Object.assign(new Error('Audio source was replaced.'), { name: 'AbortError' });
}

export class VinylAudioEngine {
  constructor() {
    this.graph = new AudioGraphManager();
    this.pendingLoadCancel = null;
    this.playRequest = 0;
    this.playRequested = false;
    this.pendingSeek = null;
    this.element = typeof Audio === 'function' ? new Audio() : null;
    this.sourceRequest = 0;
    this.duration = 0;
    this.position = 0;
    this.currentRate = 0;
    this.rateRampFrame = null;
    this.rpm = 45;
    this.pitchModifier = 1;
    this.volume = 1;
    this.levelFactor = 1;
    this.handoffMuted = false;
    this.isPlaying = false;
    this.isStopping = false;
    this.isScratching = false;
    this.wasPlayingBeforeScratch = false;
    this.needleLifted = false;
    this.listeners = new Map();
    this.brakeFrame = null;
    this.timeUpdateTimer = null;
    this.scratchTimer = null;
    this.scratchLastAt = 0;
    this.scratchPosition = 0;
    this.nativePauseSuppressed = false;
    this.platter = null; // the sound near the needle (src/vinyl/PlatterVoice.js), while the player is open
    this.scratchHand = null;

    this.handleLoadedMetadata = this.handleLoadedMetadata.bind(this);
    this.handleDurationChange = this.handleDurationChange.bind(this);
    this.handleNativePlay = this.handleNativePlay.bind(this);
    this.handleNativePause = this.handleNativePause.bind(this);
    this.handleNativeTimeUpdate = this.handleNativeTimeUpdate.bind(this);
    this.handleNativeEnded = this.handleNativeEnded.bind(this);
    this.handleNativeError = this.handleNativeError.bind(this);

    this.nativeEventBindings = [];

    if (this.element) {
      this.element.preload = 'auto';
      this.element.crossOrigin = 'anonymous';
      this.element.preservesPitch = false;
      this.element.mozPreservesPitch = false;
      this.element.webkitPreservesPitch = false;
      const bind = (type, handler) => {
        this.element.addEventListener(type, handler);
        this.nativeEventBindings.push([type, handler]);
      };
      bind('loadedmetadata', this.handleLoadedMetadata);
      bind('durationchange', this.handleDurationChange);
      bind('play', this.handleNativePlay);
      bind('pause', this.handleNativePause);
      bind('timeupdate', this.handleNativeTimeUpdate);
      bind('ended', this.handleNativeEnded);
      bind('error', this.handleNativeError);
      for (const type of ['waiting', 'playing', 'seeking', 'seeked', 'progress', 'stalled']) {
        bind(type, () => this._emit(type));
      }
    }
  }

  addEventListener(type, callback) {
    if (typeof callback !== 'function') return;
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(callback);
  }

  removeEventListener(type, callback) {
    this.listeners.get(type)?.delete(callback);
  }

  _emit(type, detail = {}) {
    for (const callback of this.listeners.get(type) || []) {
      callback({ type, target: this, ...detail });
    }
  }

  get paused() {
    return !this.isPlaying || this.isStopping;
  }

  get currentTime() {
    return this.isScratching && this.currentRate < 0 ? this.position : this._nativeTime();
  }

  set currentTime(value) {
    this.seek(value);
  }

  get src() {
    return this.element?.currentSrc || this.element?.src || '';
  }

  get error() {
    return this.element?.error || null;
  }

  get currentGains() {
    return [...this.graph.currentGains];
  }

  getAttribute(attribute) {
    return this.element?.getAttribute?.(attribute) || '';
  }

  ensureContext() {
    if (!this.element) return null;
    // Keep ordinary playback on the native media path, including in the background.
    const context = this.graph.attachAudioElement(this.element);
    this._applyOutputVolume();
    if (context?.state === 'suspended') context.resume().catch(() => {});
    return context;
  }

  // Tells the stream worker how far this song has played, so it fetches only a little ahead (public/stream-sw.js).
  _tellNeedle() {
    const worker = globalThis.navigator?.serviceWorker?.controller, stream = /\/stream\/([^/?]+)$/.exec(this.element?.src || '');
    if (!worker || !stream) return;
    this.needleToldAt = nowMs();
    worker.postMessage({ type: 'SISIC_NEEDLE', fileId: decodeURIComponent(stream[1]), share: this.duration ? this.position / this.duration : 0 });
  }

  _applyOutputVolume() {
    if (!this.element) return;
    const volume = this.needleLifted || this.handoffMuted ? 0 : this.volume * this.levelFactor;
    this.element.muted = volume === 0 || Boolean(this.platter?.carries);
    this.platter?.setVolume(this.graph.isAttachedTo(this.element) && volume ? 1 : volume);
    if (this.graph.isAttachedTo(this.element)) {
      this.element.volume = 1;
      this.graph.setVolume(volume);
    } else {
      this.element.volume = volume;
    }
  }

  _nativeTime() {
    if (this.platter?.holds) return this.platter.seconds;
    const value = Number(this.element?.currentTime);
    return Number.isFinite(value) ? value : this.position;
  }

  _syncDuration() {
    const nextDuration = Number(this.element?.duration);
    this.duration = Number.isFinite(nextDuration) && nextDuration > 0 ? nextDuration : 0;
    this.position = this._nativeTime();
  }

  handleLoadedMetadata() {
    this._syncDuration();
    if (this.pendingSeek != null) { const position = this.pendingSeek; this.pendingSeek = null; this.seek(position); }
    this._emit('durationchange');
    this._emit('timeupdate');
  }

  handleDurationChange() {
    this._syncDuration();
    this._emit('durationchange');
  }

  handleNativePlay() {
    if (!this.playRequested && !this.isScratching) { this.element?.pause(); return; }
    if (this.isStopping) this._cancelBrake();
    if (this.isPlaying) return;
    this.isPlaying = true;
    this._startTicker();
    this._emit('play');
  }

  handleNativePause() {
    if (!this.element?.paused) return;
    if (this.nativePauseSuppressed || this.isStopping || this.isScratching || this.needleLifted || !this.isPlaying) return;
    if (this.platter?.holds) {
      if (this.element.ended) return; // the record is a moment behind and ends the song itself
      this.playRequested = false;
      this.platter.motor(0);
    }
    this.isPlaying = false;
    this.currentRate = 0;
    this._stopTicker();
    this._emit('pause');
  }

  handleNativeTimeUpdate() {
    if (!(this.isScratching && this.currentRate < 0)) {
      this.position = this._nativeTime();
    }
    if (nowMs() - (this.needleToldAt || 0) > 5000) this._tellNeedle();
    this._emit('timeupdate');
  }

  handleNativeEnded() {
    if (this.platter?.holds) return;
    this.playRequested = false;
    this._cancelRateRamp();
    this._cancelBrake();
    this._syncDuration();
    this.position = this.duration || this._nativeTime();
    this.isPlaying = false;
    this.isStopping = false;
    this.isScratching = false;
    this.wasPlayingBeforeScratch = false;
    this.currentRate = 0;
    this._stopScratchTicker();
    this._stopTicker();
    this._emit('timeupdate');
    this._emit('ended');
  }

  handleNativeError() {
    if (!this.element?.error) return;
    this.playRequested = false;
    this._cancelRateRamp();
    this._cancelBrake();
    this.isPlaying = false;
    this.isScratching = false;
    this.wasPlayingBeforeScratch = false;
    this.currentRate = 0;
    this.platter?.dispose();
    this._stopScratchTicker();
    this._stopTicker();
    const nativeError = this.element?.error;
    this._emit('error', {
      code: nativeError?.code || 0,
      message: nativeError?.message || '',
      sourceUrl: this.src,
    });
  }

  _releaseCurrentSource({ clearElement = true } = {}) {
    this.playRequest += 1;
    this.playRequested = false;
    this.pendingLoadCancel?.();
    this.pendingSeek = null;
    this.platter?.dispose();
    this.needleLifted = false;
    this.handoffMuted = false;
    this._applyOutputVolume();
    this.graph.setFade(1);
    this.graph.setSweep('off');
    this.graph.setEcho(0);
    this.graph.setBassCut(0);
    this._stopScratchTicker();
    this._stopTicker();
    this._cancelBrake();
    this._cancelRateRamp();
    this.isPlaying = false;
    this.isStopping = false;
    this.isScratching = false;
    this.wasPlayingBeforeScratch = false;
    this.currentRate = 0;

    if (this.element) {
      this.nativePauseSuppressed = true;
      this.element.pause();
      if (clearElement) {
        this.element.removeAttribute('src');
        this.element.load();
      }
      this.nativePauseSuppressed = false;
    }
    this.duration = 0;
    this.position = 0;
  }

  async _loadSource(url) {
    if (!this.element) throw new Error('Audio playback is unavailable in this environment.');
    const nextUrl = String(url || '').trim();
    if (!nextUrl) throw new Error('No audio source was provided.');

    const requestId = ++this.sourceRequest;
    this._releaseCurrentSource({ clearElement: false });
    this.element.src = nextUrl;
    this.jumped = false;
    this._tellNeedle();
    await new Promise((resolve, reject) => {
      let settled = false;
      const finish = (callback, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (this.pendingLoadCancel === cancel) this.pendingLoadCancel = null;
        this.element.removeEventListener('loadedmetadata', ready);
        this.element.removeEventListener('canplay', ready);
        this.element.removeEventListener('error', failed);
        callback(value);
      };
      const ready = () => {
        if (requestId !== this.sourceRequest) {
          finish(reject, abortError());
          return;
        }
        this._syncDuration();
        finish(resolve, this);
      };
      const cancel = () => finish(reject, abortError());
      this.pendingLoadCancel = cancel;
      const failed = () => finish(reject, new Error('The audio stream could not be loaded.'));
      const timeout = setTimeout(() => finish(reject, new Error('The audio stream timed out.')), 15000);
      this.element.addEventListener('loadedmetadata', ready);
      this.element.addEventListener('canplay', ready);
      this.element.addEventListener('error', failed);
      this.element.load();
      if (this.element.readyState >= 1) ready();
    }).catch(error => {
      if (requestId === this.sourceRequest) this._releaseCurrentSource();
      throw error;
    });

    return this;
  }

  loadUrl(url, { autoplay = false } = {}) {
    const loading = this._loadSource(url);
    if (!autoplay) return loading;
    // Ask for playback in the same tick, before metadata: a locked phone may suspend a silent page.
    const source = this.sourceRequest;
    const started = this.play();
    const denied = new Promise((_, reject) => {
      started.catch(error => { if (error?.name === 'NotAllowedError') reject(error); });
    });
    const finished = loading.then(() => started.catch(error => {
      // Paused while loading: the song stays loaded and the controller decides what to do.
      if (error?.name === 'AbortError' && source === this.sourceRequest) return;
      throw error;
    })).then(() => this);
    return Promise.race([finished, denied]);
  }

  _nativePlaybackRate(rate) {
    if (!this.element) return;
    const magnitude = Math.abs(Number(rate) || 0);
    if (magnitude < 0.002) return;
    try {
      this.element.playbackRate = Math.max(NATIVE_MIN_PLAYBACK_RATE, magnitude);
    } catch {
      // Browsers may reject a rate while a source is changing.
    }
  }

  _cancelRateRamp() {
    if (this.rateRampFrame == null) return;
    if (typeof window !== 'undefined' && typeof this.rateRampFrame === 'number') {
      window.cancelAnimationFrame(this.rateRampFrame);
    } else {
      clearTimeout(this.rateRampFrame);
    }
    this.rateRampFrame = null;
  }

  _rampPlaybackRate(targetRate, duration = MOTOR_RATE_RAMP_MS) {
    const target = clampAudioRate(targetRate);
    if (this.platter?.holds) {
      this.currentRate = target;
      if (this.playRequested) this.platter.motor(target);
      return;
    }
    if (!this.isPlaying || this.isScratching || !this.element) {
      this._setPlaybackRate(target);
      return;
    }

    this._cancelRateRamp();
    const start = Math.abs(Number(this.element.playbackRate) || Math.abs(this.currentRate) || 0);
    if (Math.abs(start - Math.abs(target)) < 0.001) {
      this.currentRate = target;
      this._nativePlaybackRate(target);
      return;
    }

    const startedAt = nowMs();
    const tick = now => {
      if (!this.isPlaying || this.isScratching || this.isStopping || !this.element) {
        this.rateRampFrame = null;
        return;
      }
      const progress = Math.min(1, Math.max(0, (now - startedAt) / duration));
      const eased = progress * progress * (3 - (2 * progress));
      const nextRate = start + ((Math.abs(target) - start) * eased);
      this.currentRate = target < 0 ? -nextRate : nextRate;
      this._nativePlaybackRate(nextRate);
      if (progress >= 1) {
        this.currentRate = target;
        this._nativePlaybackRate(target);
        this.rateRampFrame = null;
        return;
      }
      this.rateRampFrame = typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function'
        ? window.requestAnimationFrame(tick)
        : setTimeout(() => tick(nowMs()), 16);
    };

    this.rateRampFrame = typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function'
      ? window.requestAnimationFrame(tick)
      : setTimeout(() => tick(nowMs()), 16);
  }

  _setPlaybackRate(rate) {
    this.position = this._nativeTime();
    const nextRate = clampAudioRate(rate);
    this.currentRate = nextRate;
    if (this.isScratching || !this.isPlaying) return;
    if (Math.abs(nextRate) < 0.002) {
      this.nativePauseSuppressed = true;
      this.element?.pause();
      this.nativePauseSuppressed = false;
      return;
    }
    this._nativePlaybackRate(nextRate);
  }

  get targetMotorRate() {
    return (this.rpm / 45) * this.pitchModifier;
  }

  get nominalAngularVelocity() {
    return (this.rpm * 2 * Math.PI) / 60;
  }

  setRpm(rpm) {
    // The "33" setting is 33⅓ RPM; the exact ratio keeps audio and platter in sync.
    this.rpm = Number(rpm) < 40 ? 100 / 3 : 45;
    if (!this.isScratching) {
      if (this.isPlaying) this._rampPlaybackRate(this.targetMotorRate);
      else this._setPlaybackRate(this.targetMotorRate);
    }
  }

  setPitchModifier(modifier) {
    this.pitchModifier = Math.max(0.84, Math.min(1.16, Number(modifier) || 1));
    if (!this.isScratching) {
      if (this.isPlaying) this._rampPlaybackRate(this.targetMotorRate);
      else this._setPlaybackRate(this.targetMotorRate);
    }
  }

  beginScratch({ resume = this.isPlaying } = {}) {
    if (this.isStopping) this._cancelBrake();
    this._cancelRateRamp();
    this.position = this._nativeTime();
    this.scratchPosition = this.position;
    this.scratchHand = null;
    if (this.platter?.holds || this.platter?.readyAt(this.position)) {
      // The sound here is in memory: the hand is heard in both directions, playing or not.
      this.isScratching = true;
      this.wasPlayingBeforeScratch = Boolean(resume && this.isPlaying);
      if (!this.platter.holds) this.platter.take(this.position, this.isPlaying ? this.targetMotorRate : 0, { grabbed: true });
      this.platter.hold(this.position);
      return;
    }
    this.isScratching = true;
    this.wasPlayingBeforeScratch = Boolean(resume && this.isPlaying);
    this.currentRate = 0;
    if (this.wasPlayingBeforeScratch) {
      // Stop exactly at the hand position. setScratchAngularVelocity starts
      // the native decoder again as soon as the hand moves.
      this.nativePauseSuppressed = true;
      this.element?.pause();
      this.nativePauseSuppressed = false;
      this._startScratchTicker();
    }
  }

  /** The sound near the needle has just been decoded: a hand already on the record is heard from here on. */
  recordArrived() {
    const place = this.scratchHand?.seconds ?? this.position;
    if (!this.isScratching || this.platter.holds || !this.platter.readyAt(place)) return;
    this._stopScratchTicker();
    this.scratchHand = null;
    this.currentRate = 0;
    this.platter.take(place, 0, { grabbed: true });
    this.platter.hold(place);
  }

  setScratchAngularVelocity(angularVelocity) {
    if (!this.isScratching) return;
    // The hand controls the platter directly. The pitch modifier is already
    // reflected in the motor's physical target, so applying it here too
    // would make scratch audio run at pitch squared during release inertia.
    this.currentRate = playbackRateFromAngularVelocity(angularVelocity, this.nominalAngularVelocity);
    if (!this.wasPlayingBeforeScratch) return;
    const magnitude = Math.abs(this.currentRate);
    if (magnitude < 0.002) {
      this.nativePauseSuppressed = true;
      this.element?.pause();
      this.nativePauseSuppressed = false;
    } else {
      // Native media has no portable reverse-playback support. Forward
      // motion is audible at the hand speed; reverse motion is represented
      // by a low forward decoder rate plus a controlled backwards seek.
      this._nativePlaybackRate(this.currentRate < 0 ? NATIVE_MIN_PLAYBACK_RATE : magnitude);
      if (this.element?.paused) this.element.play().catch(() => {});
    }
    this._startScratchTicker();
  }

  /** Holds the record so that `seconds` is under the needle. Call it on every frame of a hand movement. */
  scratchTo(seconds) {
    if (!this.isScratching) return;
    if (this.platter?.holds) { this.platter.hold(seconds); return; }
    const now = nowMs(), last = this.scratchHand;
    this.scratchHand = { at: now, seconds };
    if (last && now > last.at) this.setScratchAngularVelocity((seconds - last.seconds) * 1000 / (now - last.at) * this.nominalAngularVelocity);
  }

  endScratch() {
    if (this.platter?.holds) {
      const resume = this.wasPlayingBeforeScratch;
      this.isScratching = false;
      this.wasPlayingBeforeScratch = false;
      this.platter.hold(null);
      this.platter.motor(resume ? this.targetMotorRate : 0);
      return;
    }
    const resume = this.wasPlayingBeforeScratch, { scratchHand } = this;
    this.scratchHand = null;
    if (scratchHand) this.seek(scratchHand.seconds);
    this.isScratching = false;
    this.wasPlayingBeforeScratch = false;
    this._stopScratchTicker();
    if (resume && this.isPlaying) {
      this.currentRate = this.targetMotorRate;
      this._nativePlaybackRate(this.currentRate);
      if (this.element?.paused) this.element.play().catch(() => {});
    } else {
      this.currentRate = 0;
    }
  }

  seek(seconds) {
    if (!this.element || !this.src) return;
    this._syncDuration();
    this.position = Math.max(0, Math.min(this.duration || Number.MAX_SAFE_INTEGER, Number(seconds) || 0));
    this.scratchPosition = this.position;
    this.jumped = true;
    this._tellNeedle();
    if (this.element.readyState < 1) { this.pendingSeek = this.position; return; }
    this.pendingSeek = null;
    if (this.platter?.readyAt(this.position) && !this.needleLifted && (this.platter.holds || (this.isPlaying && !this.isStopping))) {
      // From memory at once; the stream catches up behind it.
      this.platter.take(this.position, this.platter.holds ? this.platter.rate : this.targetMotorRate);
      this.platter.motor(this.playRequested ? this.targetMotorRate : 0);
    } else if (this.platter?.holds) {
      this.platter.giveBack();
      this._nativePlaybackRate(this.targetMotorRate);
    }
    try {
      this.element.currentTime = this.position;
    } catch {
      this.pendingSeek = this.position;
    }
    this._emit('timeupdate');
  }

  /** `spinUp`: gather speed from standstill, for a song that was stopped by hand. */
  async play({ spinUp = false } = {}) {
    if (!this.element || !this.src) throw new Error('Load a track before pressing play.');
    const request = ++this.playRequest;
    const source = this.sourceRequest;
    this.playRequested = true;
    const context = this.graph.audioContext;
    if (context && context.state !== 'running' && context.state !== 'closed' && this.graph.isAttachedTo(this.element)) {
      // Do not block element.play() on context.resume(): on iOS Lock Screen WebAudio
      // stays suspended/interrupted without a foreground gesture while native audio plays.
      context.resume().catch(() => {});
    }
    this._cancelRateRamp();
    this._syncDuration();
    if (this.duration && this.position >= this.duration - 0.01) this.seek(0);
    const wasStopping = this.isStopping;
    if (this.isStopping) this._cancelBrake();
    if (wasStopping) this.isPlaying = false;
    const fromRecord = Boolean(this.platter?.holds || (spinUp && this.platter?.readyAt(this.position, { exact: true })));
    const rampRate = spinUp && !fromRecord && !wasStopping && !this.isPlaying && !isIOSDevice();
    if (!this.isScratching) {
      this.currentRate = this.targetMotorRate;
      this._nativePlaybackRate(rampRate ? NATIVE_MIN_PLAYBACK_RATE * 4 : this.currentRate);
      if (fromRecord) {
        if (!this.platter.holds) this.platter.take(this.position, 0);
        this.platter.motor(this.currentRate);
      }
    }

    try {
      await this.element.play();
    } catch (error) {
      if (request === this.playRequest) {
        this.playRequested = false;
        this.isPlaying = false;
        this._stopTicker();
        if (this.platter?.holds) this.platter.motor(0);
      }
      throw error;
    }

    if (request !== this.playRequest || source !== this.sourceRequest) {
      if (!this.playRequested) this.element?.pause();
      throw abortError();
    }
    if (!this.isPlaying) {
      this.isPlaying = true;
      this._startTicker();
      this._emit('play');
    }
    if (rampRate) this._rampPlaybackRate(this.targetMotorRate, SPIN_UP_MS);
  }

  pause({ immediate = true } = {}) {
    this.playRequest += 1;
    this.playRequested = false;
    if (!this.isPlaying) { this.element?.pause(); return; }
    if (this.isStopping) {
      if (immediate) this._finishPause();
      return;
    }
    if (!immediate && !this.isScratching && !this.needleLifted && (this.platter?.holds || this.platter?.readyAt(this._nativeTime(), { exact: true }))) {
      // The platter runs down by itself; everything else can treat the song as paused already.
      if (!this.platter.holds) this.platter.take(this._nativeTime(), Math.abs(this.currentRate) || this.targetMotorRate);
      this.platter.motor(0);
      this._cancelRateRamp();
      this.isPlaying = false;
      this.currentRate = 0;
      this._stopTicker();
      if (this.platter.carries) this.element.pause();
      this._emit('pause');
      return;
    }
    if (immediate || this.isScratching || this.needleLifted || !this.element || isIOSDevice()) {
      this._finishPause();
      return;
    }

    const startRate = Math.max(0.05, Math.abs(this.currentRate || this.targetMotorRate));
    const startAt = nowMs();
    const brakeDurationMs = 640;
    this.isStopping = true;
    this._emit('spindownstart', { duration: brakeDurationMs });

    const tick = now => {
      if (!this.isStopping) return;
      const elapsed = now - startAt;
      const rate = vinylBrakeRateAtTime(startRate, elapsed);
      if (elapsed >= brakeDurationMs || rate <= 0.018) {
        this.currentRate = Math.max(0.018, rate);
        this._finishPause();
        return;
      }
      this._nativePlaybackRate(Math.max(0.018, rate));
      this.brakeFrame = typeof window !== 'undefined'
        ? window.requestAnimationFrame(tick)
        : setTimeout(() => tick(nowMs()), 16);
    };
    this.brakeFrame = typeof window !== 'undefined'
      ? window.requestAnimationFrame(tick)
      : setTimeout(() => tick(nowMs()), 16);
  }

  _finishPause() {
    if (this.platter?.holds) this.platter.giveBack({ align: true });
    if (!(this.isScratching && this.currentRate < 0)) this.position = this._nativeTime();
    this._cancelBrake();
    this._cancelRateRamp();
    this._stopScratchTicker();
    this.nativePauseSuppressed = true;
    this.element?.pause();
    this.nativePauseSuppressed = false;
    this.isPlaying = false;
    this.isScratching = false;
    this.wasPlayingBeforeScratch = false;
    this.currentRate = 0;
    this._stopTicker();
    this._emit('pause');
    this._emit('timeupdate');
  }

  clear() {
    this.sourceRequest += 1;
    this._releaseCurrentSource();
    this._emit('durationchange');
    this._emit('timeupdate');
  }

  _startTicker() {
    if (this.timeUpdateTimer) return;
    this.timeUpdateTimer = setInterval(() => {
      this.position = this._nativeTime();
      this._emit('timeupdate');
    }, 250);
  }

  _stopTicker() {
    if (!this.timeUpdateTimer) return;
    clearInterval(this.timeUpdateTimer);
    this.timeUpdateTimer = null;
  }

  _startScratchTicker() {
    if (this.scratchTimer) return;
    this.scratchLastAt = nowMs();
    this.scratchTimer = setInterval(() => {
      if (!this.isScratching || !this.wasPlayingBeforeScratch || !this.element) return;
      const now = nowMs();
      const elapsedSeconds = Math.min(0.1, Math.max(0, now - this.scratchLastAt) / 1000);
      this.scratchLastAt = now;
      if (this.currentRate < -0.002) {
        // HTMLAudioElement has no reliable reverse playback. Keep it at a
        // safe audible rate while the hand-driven seek moves the playhead
        // backwards; forward hand motion uses the native decoder directly.
        const nextPosition = this.scratchPosition + (this.currentRate * elapsedSeconds);
        const bounded = Math.max(0, Math.min(this.duration || Number.MAX_SAFE_INTEGER, nextPosition));
        this.scratchPosition = bounded;
        this.position = bounded;
        try {
          this.element.currentTime = bounded;
        } catch {
          // Ignore a seek that races metadata loading.
        }
      } else {
        this.position = this._nativeTime();
        this.scratchPosition = this.position;
      }
      this._emit('timeupdate');
      if (this.currentRate < 0 && this.position <= 0) {
        this.currentRate = 0;
        this.element.pause();
      } else if (this.currentRate > 0 && this.duration && this.position >= this.duration) {
        this.isPlaying = false;
        this.isScratching = false;
        this.wasPlayingBeforeScratch = false;
        this.currentRate = 0;
        this.nativePauseSuppressed = true;
        this.element.pause();
        this.nativePauseSuppressed = false;
        this._stopScratchTicker();
        this._stopTicker();
        this._emit('ended');
      }
    }, 50);
  }

  _stopScratchTicker() {
    if (!this.scratchTimer) return;
    clearInterval(this.scratchTimer);
    this.scratchTimer = null;
  }

  _cancelBrake() {
    if (this.brakeFrame == null) {
      this.isStopping = false;
      return;
    }
    if (typeof window !== 'undefined' && typeof this.brakeFrame === 'number') window.cancelAnimationFrame(this.brakeFrame);
    else clearTimeout(this.brakeFrame);
    this.brakeFrame = null;
    this.isStopping = false;
    this._emit('spindowncancel');
  }

  setVolume(volume) {
    this.volume = Math.max(0, Math.min(1, Number(volume) || 0));
    this._applyOutputVolume();
  }

  /** Per-song loudness levelling factor (0–1), applied on top of the user's volume. */
  setLevelFactor(factor) {
    const value = Number(factor);
    this.levelFactor = Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 1;
    this._applyOutputVolume();
  }

  setHandoffMuted(muted) {
    this.handoffMuted = Boolean(muted);
    this._applyOutputVolume();
  }

  setReverb(presetKey) {
    if (presetKey && presetKey !== 'off') this.ensureContext();
    this.graph.setReverb(presetKey);
  }

  applyPreset(presetKey) {
    if (presetKey !== 'flat') this.ensureContext();
    this.graph.applyPreset(presetKey);
  }

  setBandGain(index, gain) {
    if (this.graph.audioContext || Number(gain) !== 0) this.ensureContext();
    this.graph.setBandGain(index, gain);
  }

  // The web audio graph is only built when the EQ is doing something, so a flat EQ keeps
  // ordinary playback on the native media path.
  setEqGains(gains) {
    if (gains?.some(gain => Number(gain) !== 0)) this.ensureContext();
    this.graph.setGains(gains);
  }

  setEqEnabled(enabled) {
    if (enabled !== false && this.graph.currentGains.some(gain => gain !== 0)) this.ensureContext();
    this.graph.setEnabled(enabled);
  }

  getFrequencyData() {
    return this.graph.isAttachedTo(this.element) ? this.graph.getFrequencyData() : new Uint8Array(32);
  }

  getWaveformData() {
    return this.graph.isAttachedTo(this.element) ? this.graph.getWaveformData() : new Uint8Array(32);
  }

  /** A lifted needle stays over its groove: the song waits there until the needle is lowered. */
  setNeedleLifted(lifted) {
    const next = Boolean(lifted);
    if (next === this.needleLifted) return;
    if (next) this.platter?.giveBack({ align: true });
    this.needleLifted = next;
    this._applyOutputVolume();
    if (!this.isPlaying || !this.element) return;
    if (next) this.element.pause();
    else {
      this.element.play().catch(() => {});
      if (this.platter?.readyAt(this._nativeTime())) {
        this.platter.take(this._nativeTime(), this.targetMotorRate);
        this.platter.motor(this.targetMotorRate);
      }
    }
  }

  setFade(value, seconds = 0, options) {
    return this.graph.setFade(value, seconds, options);
  }

  setBassCut(db, seconds = 0) {
    return this.graph.setBassCut(db, seconds);
  }

  setDuck(db, seconds = 0) {
    return this.graph.setDuck(db, seconds);
  }

  setSweep(type, hz, seconds) {
    return this.graph.setSweep(type, hz, seconds);
  }

  setEcho(amount, delaySeconds, feedback) {
    return this.graph.setEcho(amount, delaySeconds, feedback);
  }

  handleVisibilityChange(hidden) {
    if (hidden) {
      if (this.isStopping) this._finishPause();
      if (this.isScratching) this.endScratch();
      this.platter?.giveBack({ align: true }); // the element alone keeps playing on a locked phone
      this._cancelRateRamp();
      if (this.isPlaying) this._nativePlaybackRate(this.targetMotorRate);
      this.setNeedleLifted(false);
    } else if (this.isPlaying && this.graph.isAttachedTo(this.element) && this.graph.audioContext && this.graph.audioContext.state !== 'running' && this.graph.audioContext.state !== 'closed') {
      this.graph.audioContext.resume().catch(() => {});
    }
  }

  dispose() {
    this.sourceRequest += 1;
    this._releaseCurrentSource();
    if (this.element && this.nativeEventBindings?.length) {
      for (const [type, handler] of this.nativeEventBindings) {
        this.element.removeEventListener(type, handler);
      }
      this.nativeEventBindings = [];
    }
    this.graph.dispose();
    this.listeners.clear();
    this.element = null;
  }
}
