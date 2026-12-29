import { quotedSong } from '../utils/format.js';
import { createPlaybackProgressStore } from './playbackProgressStore.js';
import { VinylAudioEngine } from './VinylAudioEngine.js';
import { EQ_PRESETS } from './audioGraph.js';
import { levelFactor } from './loudnessLevel.js';
import { beatFollower, beatSeconds, decodeBeatList, followerStep, hasBeatGrid, incomingStartPosition, phaseErrorSeconds } from './djBeatMath.js';
import { createFollowLoop } from './followLoop.js';
import { rememberDjTransition } from './djModeService.js';
import { dedupeQueue, insertAfter, insertAtEnd, queueItemKey, reorderQueue, restoreQueueState, serializeQueueState } from '../queueManager.js';
import { createDjVoice } from './djVoice.js';
import { isIOSDevice, isStandaloneApp } from './iosAudio.js';
import { broadcastTabMessage } from './tabSync.js';
import { REAL_LISTEN_FRACTION, REAL_LISTEN_SECONDS } from './listeningMemory.js';

export const QUEUE_STORAGE_KEY = 'sisic:queue-state:v2';
const PLACE_STORAGE_KEY = 'sisic:queue-place:v1';
export const readStoredQueue = storage => restoreQueueState(storage?.getItem(QUEUE_STORAGE_KEY), storage?.getItem(PLACE_STORAGE_KEY));
const LEGACY_QUEUE_STORAGE_KEY = 'sisic:queue-state:v1';
const keyOf = queueItemKey;
const PROGRESS_FIELDS = new Set(['progress', 'duration', 'buffered', 'playedSeconds', 'listenInstanceId']);
const PERSIST_FIELDS = ['queueIndex', 'queueId', 'sourceType', 'sourceId', 'sessionId',
  'lastEventAt', 'lastPlaybackAt', 'skipsInQueue', 'playedInQueue', 'shuffleMode', 'repeatMode', 'volume', 'muted',
  'crossfadeSeconds', 'sleepTimer', 'djModeEnabled', 'djVoiceEnabled', 'djHistory', 'eqPreset', 'eqGains', 'eqEnabled', 'loudnessLevelling', 'reverbPreset'];
const QUEUE_PLACE = ['queueIndex', 'queueId', 'sourceType', 'sourceId', 'sessionId', 'positionSeconds']; // belongs to the queue, not to the tab
const transportSnapshot = state => Object.fromEntries(Object.entries(state).filter(([key]) => !PROGRESS_FIELDS.has(key)));
const sameSource = (a, b) => Boolean(a && b && keyOf(a) === keyOf(b) && a.driveFileId === b.driveFileId);
const bounded = (value, max, fallback = 0) => Number.isFinite(Number(value)) ? Math.max(0, Math.min(max, Number(value))) : fallback;
const playable = song => Boolean(song?.driveFileId);
const newId = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
const SESSION_TIMEOUT_MS = 20 * 60 * 1000;
const REPLAY_WINDOW_MS = 10 * 60 * 1000;
const IMPRESSION_WINDOW_MS = 60 * 1000;
const GAPLESS_SEEK_READY_MAX_SECONDS = 0.002;
const GAPLESS_SEEK_TIMEOUT_MS = 150;
const SOURCE_TYPES = new Set(['mix', 'playlist', 'search', 'autoplay', 'library', 'queue', 'dj', 'radio', '']);
const PICKERS = new Set(['user', 'context', 'autoplay', 'dj', 'radio']);
// The events that say how much of a song was heard, at its end.
const PLAY_ENDS = new Set(['playback-stop', 'playback-complete', 'playback-short-ended', 'user-skip', 'user-prev', 'playback-stream-error', 'dj-transition']);
const withPicker = (song, pickedBy) => ({ ...song, _pickedBy: pickedBy });
const syncManualQueueOrder = (queue = [], queueIndex = 0, manualQueue = []) => {
  if (!Array.isArray(manualQueue) || !manualQueue.length) return manualQueue || [];
  const currentKey = keyOf(queue[queueIndex]);
  const byKey = new Map(manualQueue.map(item => [keyOf(item), item]));
  const ordered = [];
  const seen = new Set();
  for (let i = Math.max(0, queueIndex + 1); i < queue.length; i++) {
    const key = keyOf(queue[i]);
    if (key && key !== currentKey && byKey.has(key) && !seen.has(key)) {
      seen.add(key);
      ordered.push(queue[i]._pickedBy ? queue[i] : byKey.get(key));
    }
  }
  for (const item of manualQueue) {
    const key = keyOf(item);
    if (key && key !== currentKey && !seen.has(key)) {
      seen.add(key);
      ordered.push(item);
    }
  }
  return ordered;
};
const cleanSong = song => {
  const result = { ...song };
  for (const key of ['localFile', 'blob', 'isDownloaded', 'isCached', 'hasBlob', 'cacheSizeBytes', 'cachedAt']) delete result[key];
  return result;
};
const shuffle = songs => {
  const result = [...songs];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
};

const pageHidden = () => typeof document !== 'undefined' && Boolean(document.hidden);

// One synchronous owner for transport intent, async requests and queue identity.
// React observes snapshots; no queue mutation waits for an effect to update a ref.
// True when a DJ transition cuts the song early, rather than fading at its natural end.
export function isEarlyDjCut({ remaining, duration, currentTime, crossfadeSeconds = 0 }) {
  if (!(duration > 0)) return true;
  return remaining > crossfadeSeconds + 1 && currentTime < duration * 0.9;
}

export class PlaybackController {
  constructor({ resolveUrl, warmStart = () => {}, prepareRecord = () => {}, createAudio = () => new VinylAudioEngine(), storage, now = Date.now, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), getRecommendations, getRadioExtension, followTimers, createVoice = createDjVoice } = {}) {
    this.sleep = sleep;
    this.followTimers = followTimers;
    this.resolveUrl = resolveUrl;
    this.prepareRecord = prepareRecord; // fetches what a song's record looks like
    this.startGate = null; // the open player: a new record is on the platter before it sounds
    this.recordChanged = false;
    this.hasSounded = false;
    this.warmStart = warmStart; // fetches the first seconds of a song ahead of time
    this.createAudio = createAudio;
    this.storage = storage;
    this.now = now;
    this.getRecommendations = getRecommendations || null;
    this.getRadioExtension = getRadioExtension || null;
    this.recommendationSequence = 0;
    this.recommendationAbort = null;
    this.voice = createVoice({ duck: (db, s) => this.setDuck(db, s) });
    let saved;
    this.queueLoadFailed = false;
    try {
      const raw = storage?.getItem(QUEUE_STORAGE_KEY);
      const source = raw == null ? storage?.getItem(LEGACY_QUEUE_STORAGE_KEY) : raw;
      saved = raw == null ? restoreQueueState(source) : readStoredQueue(storage);
      this.queueLoadFailed = source != null && (!saved || (!saved.queue.length && JSON.parse(source)?.queue?.length > 0));
    } catch { this.queueLoadFailed = true; }
    this.state = {
      currentSong: null, currentSongKey: null, queue: saved?.queue || [], queueIndex: saved?.queueIndex || 0,
      manualQueue: saved?.manualQueue || [],
      queueId: saved?.queueId || newId(), sourceType: saved?.sourceType || '', sourceId: saved?.sourceId || '',
      sessionId: saved?.sessionId || newId(), lastEventAt: saved?.lastEventAt || 0,
      lastPlaybackAt: saved?.lastPlaybackAt || 0,
      skipsInQueue: saved?.skipsInQueue || 0, playedInQueue: Boolean(saved?.playedInQueue),
      queueRevision: 0, isPlayRequested: false, isPlaying: false, isSpinningDown: false, isBuffering: false,
      progress: 0, duration: 0, buffered: 0, playedSeconds: 0, listenInstanceId: 0, error: '', playbackEvent: null, playbackEventQueue: [],
      shuffleMode: saved?.shuffleMode || 'off', repeatMode: saved?.repeatMode || 'off',
      resumeOnRestore: Boolean(saved?.isPlaying), resumePosition: saved?.positionSeconds || 0,
      volume: saved?.volume ?? 1, muted: saved?.muted || false, crossfadeSeconds: saved?.crossfadeSeconds || 0,
      sleepTimer: saved?.sleepTimer || null, sleepRemaining: 0,
      djModeEnabled: Boolean(saved?.djModeEnabled), djVoiceEnabled: Boolean(saved?.djVoiceEnabled), djPrediction: null, djPlan: null,
      djHistory: saved?.djHistory || { candidateKeys: [], timingBuckets: [], styles: [] },
      eqPreset: saved?.eqPreset || 'flat', eqGains: saved?.eqGains || [...EQ_PRESETS.flat.gains], eqEnabled: saved?.eqEnabled !== false,
      loudnessLevelling: saved?.loudnessLevelling !== false,
      reverbPreset: saved?.reverbPreset || 'off',
      rpm: 45, pitchModifier: 1, pitchRange: 0.08,
    };
    this.progressStore = createPlaybackProgressStore({ progress: 0, duration: 0, buffered: 0, playedSeconds: 0, listenInstanceId: 0 });
    this.snapshot = transportSnapshot(this.state);
    this.persistTimer = null;
    this.persistedQueue = this.state.queue;
    this.persistedManualQueue = this.state.manualQueue;
    this.pickedHere = false; // a song chosen by hand since the last save
    this.queueStamp = saved?.queueStamp || '';
    this.lastWriteAt = -Infinity;
    this.lastPersistInput = null;
    this.originalQueue = saved?.originalQueue || [];
    this.listeners = new Set();
    this.failed = new Set();
    this.failRun = null; // the first of several songs that failed one after another
    this.played = new Set();
    this.trail = []; // the songs played before this one: smart shuffle does not follow the queue's order
    this.replayCandidates = new Map();
    this.impressions = new Map();
    this.sequence = 0;
    this.preloadSequence = 0;
    this.desiredPlaying = this.state.resumeOnRestore;
    this.audioRef = { current: null };
    this.audio = null;
    this.standby = null;
    this.retiring = null;
    this.loadAbort = null;
    this.preloadAbort = null;
    this.preloaded = null;
    this.preloadPending = null;
    this.nextSource = null; // resolved URL of the next song, so a locked phone can start it at once
    this.gapless = null;
    this.pendingGaplessUnmute = null;
    this.lastTimeupdateAt = null;
    this.timeupdateInterval = 0.25;
    this.smartNextKey = null;
    this.djPlan = null;
    this.fadeTimer = null;
    this.bassTimer = null;
    this.filterTimer = null;
    this.beatMixPitchShifted = false;
    this.bassCutApplied = false;
    this.filterSweepApplied = false;
    this.echoApplied = false;
    this.pitchGlide = null;
    this.followLoop = null;
    this.loading = false;
    this.transitioning = false;
    this.lastObservedTime = null;
    this.heard = 0;
    this.isSeeking = false;
    this.suppressTimeupdateInterval = false;
    this.realListenCounted = false;
    this.onRealListen = null;
    this.lastPersisted = 0;
    this.active = false;
    this.enabled = false;
    this.resolveSong = async song => song;
  }

  getSnapshot = () => this.snapshot;
  subscribe = listener => { this.listeners.add(listener); return () => this.listeners.delete(listener); };
  update(patch) {
    const next = { ...patch, isPlayRequested: this.desiredPlaying };
    const changed = Object.keys(next).some(key => !PROGRESS_FIELDS.has(key) && !Object.is(this.state[key], next[key]));
    this.state = { ...this.state, ...next };
    if (changed) this.snapshot = transportSnapshot(this.state);
    this.progressStore.update({
      progress: this.state.progress,
      duration: this.state.duration,
      buffered: this.state.buffered,
      playedSeconds: this.state.playedSeconds,
      listenInstanceId: this.state.listenInstanceId,
    });
    if (changed) this.listeners.forEach(listener => listener());
  }
  resetListenInstance(startAt = 0) {
    const nextId = (this.state.listenInstanceId || 0) + 1;
    this.lastObservedTime = Number.isFinite(Number(startAt)) ? Math.max(0, Number(startAt)) : 0;
    this.isSeeking = false;
    this.realListenCounted = false;
    this.heard = 0;
    this.update({ playedSeconds: 0, listenInstanceId: nextId });
    return nextId;
  }
  activate = () => {
    this.active = true;
    if (!this.audio) this.audio = this.makeAudio();
    this.audioRef.current = this.audio;
    this.checkSleep();
  };
  configurePlayback = ({ enabled, resolveSong, getRecommendations, getRadioExtension, isBlockedForAppPick, onRealListen }) => {
    this.resolveSong = resolveSong || this.resolveSong;
    if (isBlockedForAppPick !== undefined) this.isBlockedForAppPick = isBlockedForAppPick;
    if (getRecommendations !== undefined) this.getRecommendations = getRecommendations;
    if (getRadioExtension !== undefined) this.getRadioExtension = getRadioExtension;
    if (onRealListen !== undefined) this.onRealListen = onRealListen;
    const shouldRestore = enabled && !this.enabled;
    if (enabled === this.enabled) return;
    this.enabled = enabled;
    if (!enabled) {
      this.clearDjPlan({ persist: false });
      const resumePosition = this.loading ? this.state.resumePosition : this.audio?.currentTime || 0;
      const wasLoading = this.loading;
      this.desiredPlaying = false;
      this.cancelLoad(); this.cancelPreload(); this.finishFade(); this.releaseStandby();
      if (wasLoading) this.audio?.clear();
      else this.audio?.pause({ immediate: true });
      this.update({ isPlaying: false, isBuffering: false, resumePosition, resumeOnRestore: false });
      this.persist();
    } else if (shouldRestore && this.state.queue.length) {
      this.prepareSelection();
    }
  };
  async prepareSelection() {
    if (!this.enabled || !this.active) return;
    const song = this.state.queue[this.state.queueIndex];
    if (!song) return;
    const request = this.sequence;
    this.loading = true;
    this.update({ isBuffering: true });
    try {
      const resolved = await this.resolveSong(song, { queueIfMissing: true, showToast: false });
      if (!this.active || request !== this.sequence) return;
      if (!resolved || resolved.downloadBlocked) throw new Error(resolved?.downloadPolicyMessage || `${quotedSong(song)} is not in Drive yet. Your Mac has the request.`);
      await this.loadAndPlay(resolved, { autoplay: this.desiredPlaying, startAt: this.state.resumePosition });
    } catch (error) {
      if (this.active && request === this.sequence) { this.loading = false; this.handleFailure(error, song); }
    }
  }
  makeAudio() {
    const audio = this.createAudio();
    for (const type of ['play', 'pause', 'ended', 'error', 'timeupdate', 'durationchange', 'waiting', 'playing', 'seeking', 'seeked', 'progress']) {
      audio.addEventListener(type, event => {
        if (!this.active) return;
        if (this.pendingGaplessUnmute?.audio === audio) {
          if (type === 'error') this.clearGaplessUnmute({ unmute: true });
          else if ((type === 'seeked' && !audio.element?.seeking)
            || (type === 'timeupdate' && this.isGaplessSeekReady(audio, this.pendingGaplessUnmute.threshold))) {
            this.completeGaplessUnmute(audio);
          }
        }
        if (this.audio === audio) this.handleAudioEvent(type, event);
        else if (this.standby === audio && type === 'error') this.handleStandbyError(audio);
      });
    }
    return audio;
  }
  applyLevel(audio, song) { audio?.setLevelFactor?.(this.state.loudnessLevelling ? levelFactor(song?.loudnessLufs) : 1); }
  applySettings(audio) {
    audio.setVolume(this.state.muted ? 0 : this.state.volume);
    audio.setRpm(this.state.rpm);
    audio.setPitchModifier(this.state.pitchModifier);
    audio.setEqEnabled?.(this.state.eqEnabled);
    audio.setReverb?.(this.state.reverbPreset);
    if (this.state.eqPreset === 'custom') {
      if (typeof audio.setEqGains === 'function') audio.setEqGains(this.state.eqGains);
      else this.state.eqGains.forEach((gain, i) => audio.setBandGain(i, gain));
    } else audio.applyPreset(this.state.eqPreset);
  }
  // Leading write plus one trailing write coalesces queue/telemetry bursts. Lifecycle callers flush.
  persist = ({ broadcast = true, flush = false } = {}) => {
    this.persistBroadcast = this.persistBroadcast || broadcast;
    const delay = 250;
    const structural = this.state.queue !== this.persistedQueue || this.state.manualQueue !== this.persistedManualQueue;
    if (structural) flush = true;
    if (!flush) {
      if (!this.persistTimer) {
        this.persistTimer = setTimeout(() => { this.persistTimer = null; this.persist({ broadcast: false, flush: true }); }, delay);
        this.persistTimer.unref?.();
      }
      return;
    }
    clearTimeout(this.persistTimer);
    this.persistTimer = null;
    const place = Object.fromEntries(PERSIST_FIELDS.map(key => [key, this.state[key]]));
    place.positionSeconds = this.loading ? this.state.resumePosition : this.audio?.currentTime || this.state.resumePosition;
    place.isPlaying = this.desiredPlaying;
    let songs = { queue: this.state.queue, manualQueue: this.state.manualQueue, originalQueue: this.originalQueue };
    if (this.queueLoadFailed && !songs.queue.length) return;
    if (!structural) {
      try {
        const kept = JSON.parse(this.storage?.getItem(PLACE_STORAGE_KEY) || 'null');
        // Another tab changed the queue since: it stays, and the place in it, until the listener picks a song here.
        const theirs = kept?.queueStamp !== this.queueStamp;
        if (kept?.queueStamp && !(theirs && this.pickedHere)) {
          songs = null;
          place.queueStamp = kept.queueStamp;
          if (theirs) for (const key of QUEUE_PLACE) place[key] = kept[key];
        } else if (!kept?.queueStamp) {
          const remote = readStoredQueue(this.storage);
          if (remote) { songs = { queue: remote.queue, manualQueue: remote.manualQueue, originalQueue: remote.originalQueue }; for (const key of QUEUE_PLACE) place[key] = remote[key]; }
        }
      } catch { return; }
    }
    if (songs) place.queueStamp = newId();
    const shouldBroadcast = this.persistBroadcast;
    this.persistBroadcast = false;
    if (!songs && this.lastPersistInput && Object.keys(place).every(key => Object.is(place[key], this.lastPersistInput[key]))) return;
    try {
      if (songs) this.storage?.setItem(QUEUE_STORAGE_KEY, serializeQueueState({ ...place, ...songs }));
      this.storage?.setItem(PLACE_STORAGE_KEY, JSON.stringify(place));
      this.lastPersistInput = place;
      this.persistedQueue = this.state.queue;
      this.persistedManualQueue = this.state.manualQueue;
      this.pickedHere = false;
      if (songs?.queue === this.state.queue) this.queueStamp = place.queueStamp;
      this.queueLoadFailed = false;
      this.lastWriteAt = this.now();
      if (shouldBroadcast) broadcastTabMessage('queue-state-updated', { queueRevision: this.state.queueRevision });
    } catch { /* full or disabled storage must never interrupt playback */ }
  };
  syncFromStorage = () => {
    if (this.state.queue !== this.persistedQueue || this.state.manualQueue !== this.persistedManualQueue) {
      this.persist({ flush: true });
      if (this.state.queue !== this.persistedQueue || this.state.manualQueue !== this.persistedManualQueue) return false;
    }
    clearTimeout(this.persistTimer); this.persistTimer = null;
    let saved;
    try { saved = readStoredQueue(this.storage); } catch { return false; }
    if (!saved) return false;
    if (!this.desiredPlaying && !this.state.isPlaying && !this.loading && !this.transitioning) {
      const queue = saved.queue || [];
      const queueIndex = Math.max(0, Math.min(queue.length - 1, saved.queueIndex || 0));
      const nextKey = keyOf(queue[queueIndex]) || null;
      const staleSource = Boolean(this.loadedSong) && keyOf(this.loadedSong) !== nextKey;
      if (staleSource) {
        // The loaded audio belongs to a track this tab no longer shows; drop it so Play loads the synced track.
        this.invalidateSelection(); this.cancelPreload(); this.loadedSong = null;
      }
      this.originalQueue = saved.originalQueue || [];
      this.update({
        ...(staleSource ? { progress: 0, duration: 0, buffered: 0, resumePosition: 0, error: '' } : {}),
        queue,
        manualQueue: saved.manualQueue || [],
        queueIndex,
        shuffleMode: saved.shuffleMode || 'off',
        repeatMode: saved.repeatMode || 'off',
        eqPreset: saved.eqPreset || 'flat',
        eqGains: saved.eqGains || [...EQ_PRESETS.flat.gains],
        eqEnabled: saved.eqEnabled !== false,
        loudnessLevelling: saved.loudnessLevelling !== false,
        reverbPreset: saved.reverbPreset || 'off',
        crossfadeSeconds: saved.crossfadeSeconds || 0,
        djModeEnabled: Boolean(saved.djModeEnabled),
        djVoiceEnabled: Boolean(saved.djVoiceEnabled),
        volume: saved.volume ?? 1,
        muted: Boolean(saved.muted),
        currentSong: queue[queueIndex] || null,
        currentSongKey: nextKey,
        queueRevision: this.state.queueRevision + 1,
      });
      this.persistedQueue = this.state.queue; this.persistedManualQueue = this.state.manualQueue;
      this.pickedHere = false; this.queueStamp = saved.queueStamp;
      if (this.audio) this.applySettings(this.audio);
      return true;
    }
    this.update({
      manualQueue: saved.manualQueue || [],
      eqPreset: saved.eqPreset || this.state.eqPreset,
      eqGains: saved.eqGains || this.state.eqGains,
      eqEnabled: saved.eqEnabled !== false,
    });
    this.persistedManualQueue = this.state.manualQueue;
    if (this.audio) this.applySettings(this.audio);
    return true;
  };
  getQueueSnapshot = () => ({
    queue: this.state.queue.map(cleanSong),
    originalQueue: this.originalQueue.map(cleanSong),
    manualQueue: (this.state.manualQueue || []).map(cleanSong),
    queueIndex: this.state.queueIndex,
    sourceType: this.state.sourceType,
    sourceId: this.state.sourceId,
    desiredPlaying: this.desiredPlaying,
  });
  restoreQueueSnapshot = snapshot => {
    if (!snapshot || !Array.isArray(snapshot.queue) || !snapshot.queue.length) return false;
    const queue = snapshot.queue.map(cleanSong);
    const originalQueue = Array.isArray(snapshot.originalQueue) ? snapshot.originalQueue.map(cleanSong) : [];
    const manualQueue = Array.isArray(snapshot.manualQueue) ? snapshot.manualQueue.map(cleanSong) : [];
    const index = Math.max(0, Math.min(queue.length - 1, Number(snapshot.queueIndex) || 0));
    const currentKey = keyOf(this.state.currentSong);
    const targetKey = keyOf(queue[index]);
    this.originalQueue = originalQueue;
    this.update({
      queue,
      manualQueue,
      queueIndex: index,
      sourceType: snapshot.sourceType || '',
      sourceId: snapshot.sourceId || '',
      queueRevision: this.state.queueRevision + 1,
    });
    if (currentKey !== targetKey || !this.loadedSong) {
      this.select(index, { autoplay: Boolean(snapshot.desiredPlaying), startedBy: 'restore' });
    } else {
      this.preloadNext();
      this.persist();
    }
    return true;
  };
  /** How long this song has sounded, by the clock: skipped parts do not count and a faster record takes less time. */
  heardSeconds() {
    if (this.loading || this.lastObservedTime == null) return this.heard;
    const passed = (Number(this.audio?.currentTime) || 0) - this.lastObservedTime;
    return this.heard + (Math.max(0, passed) / Math.max(0.0625, this.audio?.targetMotorRate || 1));
  }
  event = (eventType, song = this.state.currentSong, detail = {}) => {
    const now = this.now();
    const sessionId = now - this.state.lastEventAt > SESSION_TIMEOUT_MS || !this.state.sessionId ? newId() : this.state.sessionId;
    const songKey = keyOf(song) || detail.songKey || '';
    // Only impressions may be songless; every other event keeps the old "no song, no event" rule.
    if (!songKey && eventType !== 'recommendation-shown') return null;
    for (const [key, timestamp] of this.replayCandidates) if (now - timestamp > REPLAY_WINDOW_MS) this.replayCandidates.delete(key);
    if (eventType === 'recommendation-shown') {
      const signature = `${detail.surface || ''}\u0000${JSON.stringify(detail.songKeys || [])}`;
      const previous = this.impressions.get(signature);
      if (previous != null && now - previous < IMPRESSION_WINDOW_MS) return null;
      this.impressions.set(signature, now);
      for (const [key, shownAt] of this.impressions) if (now - shownAt >= IMPRESSION_WINDOW_MS) this.impressions.delete(key);
    }
    if (eventType === 'playback-start' && songKey) {
      const qualifiedAt = this.replayCandidates.get(songKey);
      if (qualifiedAt && now - qualifiedAt <= REPLAY_WINDOW_MS) {
        this.replayCandidates.delete(songKey);
        this.event('playback-replay', song, { replayOf: songKey });
      }
    }
    if (['playback-start', 'playback-resume'].includes(eventType)) this.openPlay = songKey;
    else if (PLAY_ENDS.has(eventType)) this.openPlay = null;
    if (['playback-complete', 'playback-short-ended'].includes(eventType) && songKey) this.replayCandidates.set(songKey, now);
    const playbackEvent = {
      id: `${now}-${Math.random().toString(36).slice(2)}`, createdAt: new Date(now).toISOString(),
      eventType, songKey, artist: song?.artist || '', track: song?.track || '', driveFileId: song?.driveFileId || '',
      positionSeconds: this.audio?.currentTime || 0, durationSeconds: this.audio?.duration || 0,
      heardSeconds: this.loading ? 0 : Math.round(this.heardSeconds() * 100) / 100, // while a song loads, the clock is still the one before's
      userInitiated: false, expectedFullPlay: false,
      sourceType: SOURCE_TYPES.has(song?._playbackSourceType) ? song._playbackSourceType : ['dj', 'autoplay', 'radio'].includes(song?._pickedBy) ? song._pickedBy : song?._pickedBy === 'user' && SOURCE_TYPES.has(this.state.sourceType) ? this.state.sourceType : '',
      sourceId: song?._playbackSourceId || this.state.sourceId || '', queueId: this.state.queueId, sessionId,
      pickedBy: PICKERS.has(song?._pickedBy) ? song._pickedBy : 'context',
      ...(eventType === 'playback-start' ? { startedBy: this.startedBy || 'user-pick' } : {}),
      ...detail,
    };
    this.update({ playbackEvent, playbackEventQueue: [...(this.state.playbackEventQueue || []), playbackEvent].slice(-100),
      sessionId, lastEventAt: now, lastPlaybackAt: ['playback-start', 'playback-complete', 'playback-pause', 'user-prev'].includes(eventType) ? now : this.state.lastPlaybackAt,
      playedInQueue: eventType === 'playback-start' ? true : this.state.playedInQueue });
    if (['user-skip', 'playback-complete'].includes(eventType)
      && playbackEvent.sourceId === 'infinite-radio') {
      this.getRadioExtension?.()?.observe?.({
        songKey, eventType, positionSeconds: playbackEvent.positionSeconds, durationSeconds: playbackEvent.durationSeconds,
      });
    }
    this.persist();
    return playbackEvent;
  };
  releaseStandby() {
    if (!this.standby) return;
    this.standby.dispose();
    this.standby = null;
  }
  setStandby(engine) {
    if (this.standby && this.standby !== engine) this.standby.dispose();
    this.standby = engine;
  }
  // An iPhone lets only an element that a tap has started make sound, and shows one element on the lock screen and in
  // the Dynamic Island: a second one could stop the music between two songs, or be the one shown. So there every song
  // plays on the same element and the next one starts from nextSource, as it does elsewhere on a page hidden from the start.
  get oneElement() { return isIOSDevice() || (pageHidden() && !this.standby); }
  handleStandbyError(audio) {
    if (this.gapless?.incoming === audio) this.cancelGapless();
    this.cancelPreload();
  }
  cancelLoad() {
    this.cancelGapless();
    this.clearGaplessUnmute({ unmute: true });
    this.sequence += 1;
    this.loadAbort?.abort();
    this.loadAbort = null;
    this.finishFade();
    if (this.pendingAudio && this.pendingAudio !== this.audio) {
      this.pendingAudio.clear();
      this.setStandby(this.pendingAudio);
    }
    this.pendingAudio = null;
    this.loading = false;
    this.transitioning = false;
  }
  cancelPreload() {
    this.cancelGapless();
    this.preloadSequence += 1;
    this.preloadAbort?.abort();
    this.preloadAbort = null;
    this.preloadPending = null;
    this.nextSource = null;
    this.preloaded = null;
    this.preloadSong = null;
    this.standby?.clear();
  }
  cancelGapless() {
    const pending = this.gapless;
    if (!pending) return;
    this.gapless = null;
    clearTimeout(pending.timer);
    pending.incoming.pause({ immediate: true });
    pending.incoming.seek(0);
    pending.incoming.setHandoffMuted(false);
  }
  // The seek has landed once the playhead is back well below where the muted pre-roll had reached.
  // Comparing with the pre-roll position (not a fixed 2 ms) still works after playback moves on from 0.
  gaplessSeekThreshold(preRollTime) {
    const from = Number(preRollTime) || 0;
    return from > 0 ? Math.max(GAPLESS_SEEK_READY_MAX_SECONDS, Math.min(from / 2, 0.25)) : GAPLESS_SEEK_READY_MAX_SECONDS;
  }
  isGaplessSeekReady(audio, threshold = GAPLESS_SEEK_READY_MAX_SECONDS) {
    return !audio?.element?.seeking && (Number(audio?.currentTime) || 0) < threshold;
  }
  clearGaplessUnmute({ unmute = false } = {}) {
    const pending = this.pendingGaplessUnmute;
    if (!pending) return;
    this.pendingGaplessUnmute = null;
    clearTimeout(pending.timer);
    clearInterval(pending.interval);
    if (unmute && this.gapless?.incoming !== pending.audio) pending.audio.setHandoffMuted?.(false);
  }
  completeGaplessUnmute(audio) {
    if (this.pendingGaplessUnmute?.audio !== audio) return;
    const isCurrent = this.audio === audio || this.pendingAudio === audio;
    this.clearGaplessUnmute({ unmute: isCurrent });
  }
  // Keep the handed-off deck muted until its seek to 0 settles so buffered pre-roll frames or
  // mid-seek stalls are never heard at the boundary, with a short fallback if seeked never fires.
  waitGaplessSeekUnmute(audio, preRollTime = 0) {
    this.clearGaplessUnmute({ unmute: true });
    if (!this.active || !audio || (this.audio !== audio && this.pendingAudio !== audio)) return;
    const threshold = this.gaplessSeekThreshold(preRollTime);
    if (this.isGaplessSeekReady(audio, threshold)) {
      audio.setHandoffMuted?.(false);
      return;
    }
    this.isSeeking = Boolean(audio.element?.seeking);
    this.lastObservedTime = 0;
    const pending = {
      audio,
      threshold,
      interval: setInterval(() => {
        if (this.pendingGaplessUnmute === pending && this.isGaplessSeekReady(audio, threshold)) this.completeGaplessUnmute(audio);
      }, 10),
      timer: setTimeout(() => {
        if (this.pendingGaplessUnmute === pending) this.completeGaplessUnmute(audio);
      }, GAPLESS_SEEK_TIMEOUT_MS),
    };
    this.pendingGaplessUnmute = pending;
  }
  gaplessIndex(pending) {
    const hidden = typeof document !== 'undefined' && document.hidden;
    if (hidden || !this.desiredPlaying || this.audio !== pending.outgoing || this.loading || this.transitioning
      || pending.incoming?.error
      || (this.startGate && keyOf(pending.song) !== this.state.currentSongKey) // the records are changed first
      || this.audio.isScratching || this.audio.needleLifted || this.audio.element?.seeking
      || this.state.sleepTimer?.mode === 'track'
      || (this.state.crossfadeSeconds > 0 && !isIOSDevice()) || this.djPlan) return -1;
    const index = this.state.repeatMode === 'one' ? this.state.queueIndex : this.nextIndex();
    return index >= 0 && sameSource(this.state.queue[index], pending.song) ? index : -1;
  }
  startGapless(song, index, remaining) {
    const incoming = this.standby;
    if (this.gapless || !incoming?.setHandoffMuted || incoming.error) return;
    const pending = { incoming, outgoing: this.audio, song, index, ready: false, timer: null };
    this.gapless = pending;
    incoming.setHandoffMuted(true);
    this.applySettings(incoming);
    const check = () => {
      if (this.gapless !== pending) return;
      if (this.checkSleep() || !(this.audio?.duration > 0) || this.gaplessIndex(pending) < 0
        || (this.audio.paused && this.audio.currentTime < this.audio.duration)) {
        this.cancelGapless(); return;
      }
      const left = (this.audio.duration - this.audio.currentTime) / Math.max(0.0625, this.audio.targetMotorRate || 1);
      if (left <= 0 && pending.ready) this.finishGapless(pending);
      else if (left > 0) pending.timer = setTimeout(check, Math.max(1, left * 1000));
    };
    pending.timer = setTimeout(check, Math.max(1, remaining * 1000));
    incoming.play().then(() => {
      if (this.gapless !== pending) return;
      pending.ready = true;
      if (pending.outgoing.duration > 0 && pending.outgoing.currentTime >= pending.outgoing.duration) {
        this.finishGapless(pending);
      }
    }).catch(() => { if (this.gapless === pending) this.cancelGapless(); });
  }
  finishGapless(pending) {
    if (this.gapless !== pending || !pending.ready) return false;
    if (this.checkSleep()) { this.cancelGapless(); return true; }
    const index = this.gaplessIndex(pending);
    if (index < 0) { this.cancelGapless(); return false; }
    this.gapless = null;
    clearTimeout(pending.timer);
    this.event('playback-complete', this.state.currentSong, { expectedFullPlay: true, message: 'Audio ended normally.' });
    const latestIndex = this.state.repeatMode === 'one' ? this.state.queueIndex : this.nextIndex();
    const nextSong = latestIndex >= 0 ? this.state.queue[latestIndex] : null;
    if (!this.desiredPlaying || !sameSource(nextSong, pending.song)) {
      pending.incoming.pause({ immediate: true });
      pending.incoming.seek(0);
      pending.incoming.setHandoffMuted(false);
      return true;
    }
    const preRollTime = Number(pending.incoming.currentTime) || 0;
    pending.incoming.seek(0);
    this.applySettings(pending.incoming);
    this.loadedSong = null;
    this.select(latestIndex, { keepAudio: true, autoLoad: false, startedBy: 'auto-advance' });
    this.loadAndPlay(nextSong);
    this.waitGaplessSeekUnmute(pending.incoming, preRollTime);
    return true;
  }
  // After a beat-synced mix the new track keeps the tempo it was matched to, then eases back to the user's
  // own pitch setting over several seconds, like sliding a pitch fader home. Jumping back would be heard
  // as a pitch bend of up to a semitone.
  glidePitchHome = (engine, seconds = 6) => {
    clearInterval(this.pitchGlide);
    const from = engine.pitchModifier;
    const startedAt = this.now();
    this.pitchGlide = setInterval(() => {
      if (this.audio !== engine) { clearInterval(this.pitchGlide); this.pitchGlide = null; return; }
      const progress = Math.min(1, (this.now() - startedAt) / (seconds * 1000));
      const eased = progress * progress * (3 - 2 * progress);
      engine.setPitchModifier(from + (this.state.pitchModifier - from) * eased);
      if (progress >= 1) { clearInterval(this.pitchGlide); this.pitchGlide = null; }
    }, 250);
  };
  finishFade = ({ glide = false } = {}) => {
    clearTimeout(this.fadeTimer);
    this.fadeTimer = null;
    clearTimeout(this.bassTimer);
    this.bassTimer = null;
    clearTimeout(this.filterTimer);
    this.filterTimer = null;
    if (this.bassCutApplied) {
      this.bassCutApplied = false;
      this.audio?.setBassCut?.(0);
      this.retiring?.setBassCut?.(0);
      this.standby?.setBassCut?.(0); // A mix abandoned before it started leaves the cut on the idle engine.
    }
    if (this.filterSweepApplied) {
      this.filterSweepApplied = false;
    }
    this.audio?.setSweep?.('off');
    this.retiring?.setSweep?.('off');
    this.standby?.setSweep?.('off');

    if (this.echoApplied) {
      this.echoApplied = false;
    }
    this.audio?.setEcho?.(0);
    this.retiring?.setEcho?.(0);
    this.standby?.setEcho?.(0);

    this.followLoop?.stop('finished');
    this.followLoop = null;
    clearInterval(this.pitchGlide);
    this.pitchGlide = null;
    if (this.beatMixPitchShifted) {
      this.beatMixPitchShifted = false;
      if (glide && this.audio) this.glidePitchHome(this.audio);
      else this.audio?.setPitchModifier?.(this.state.pitchModifier);
    }
    if (this.retiring) {
      this.retiring.clear();
      this.setStandby(this.retiring);
      this.retiring = null;
    }
    this.audio?.setFade(1);
  };
  invalidateSelection({ keepAudio = false } = {}) {
    this.cancelLoad();
    this.finishFade();
    if (!keepAudio) this.audio?.clear();
  }
  /** Another song takes over without the one before being skipped or finished: what was heard of it counts too. */
  endOpenPlay() {
    if (this.openPlay && this.openPlay === this.state.currentSongKey) this.event('playback-stop', undefined, { userInitiated: true, message: 'Another song was chosen.' });
    this.openPlay = null;
  }
  select(index, { autoplay = true, keepAudio = false, resetPosition = true, autoLoad = true, startedBy = 'user-pick' } = {}) {
    if (!Number.isInteger(index) || !this.state.queue[index]) return false;
    if (startedBy !== 'restore') this.endOpenPlay();
    this.startedBy = startedBy;
    if (startedBy.startsWith('user')) this.pickedHere = true;
    if (startedBy !== 'error-skip') this.failRun = null;
    this.voice?.cancel?.();
    // A locked phone suspends the page once audio stops: keep the element and swap its source in this tick.
    this.recordChanged = Boolean(this.state.currentSongKey) && this.state.currentSongKey !== keyOf(this.state.queue[index]) && autoLoad && startedBy !== 'restore';
    const handover = (pageHidden() || isIOSDevice()) && this.enabled && autoplay && autoLoad && resetPosition
      && sameSource(this.nextSource?.song, this.state.queue[index]) ? this.nextSource.url : '';
    this.invalidateSelection({ keepAudio: keepAudio || Boolean(handover) });
    this.desiredPlaying = autoplay;
    this.smartNextKey = null;
    if (!this.djPlan || keyOf(this.djPlan.candidate) !== keyOf(this.state.queue[index])) this.djPlan = null;
    const currentSong = this.state.queue[index];
    const currentKey = keyOf(currentSong);
    if (startedBy === 'user-prev') this.trail.splice(Math.max(0, this.trail.lastIndexOf(currentKey)));
    else if (startedBy !== 'restore' && this.state.currentSongKey && this.state.currentSongKey !== currentKey) this.trail = [...this.trail, this.state.currentSongKey].slice(-50);
    // The same list when the song was not in it: a new one means the whole queue is stored again.
    const wasManual = this.state.manualQueue.some(item => keyOf(item) === currentKey);
    const manualQueue = wasManual ? this.state.manualQueue.filter(item => keyOf(item) !== currentKey) : this.state.manualQueue;
    this.update({ queueIndex: index, queueRevision: this.state.queueRevision + 1,
      resumePosition: resetPosition ? 0 : this.state.resumePosition, resumeOnRestore: autoplay,
      manualQueue,
      currentSong, currentSongKey: currentKey, djPlan: this.djPlan ? this.state.djPlan : null, djPrediction: null,
      progress: 0, duration: 0, buffered: 0, isPlaying: false, isBuffering: true, error: '',
    });
    this.maybeRefillInfiniteRadio();
    this.persist();
    if (handover) this.loadAndPlay(currentSong, { autoplay, readyUrl: handover });
    else if (autoLoad) this.prepareSelection();
    if (this.state.queue.length - index - 1 < 3) {
      this.fetchRecommendations(currentSong);
    }
    return true;
  }
  // `play()` resolves before the first audible sample, so the start position chosen up front is off by the
  // start-up latency. Once the element is really advancing, measure the beat-phase error against the
  // outgoing track and step the incoming track onto the grid. It is still at gain 0 (the fade-in has not
  // begun), so the seeks are inaudible; a seek takes a moment to settle, so measure again and repeat.
  lockBeatPhase = async (mix, outgoing, incoming, isCurrent) => {
    const octave = mix.tempoOctave || 0;
    const beat = beatSeconds(mix.candidateRhythm);
    if (!beat) return;
    let reference = incoming.currentTime;
    let lead = 0; // Time a seek costs before audio resumes; learned from the error left after the previous seek.
    for (let attempt = 0; attempt < 4 && isCurrent(); attempt++) {
      if (attempt === 0) for (let waited = 0; waited < 300 && incoming.currentTime - reference < 0.01; waited += 20) await this.sleep(20);
      else await this.sleep(60);
      if (!isCurrent()) return;
      const outNow = outgoing.currentTime;
      const inNow = incoming.currentTime;
      const err = phaseErrorSeconds(mix.sourceRhythm, outNow, mix.candidateRhythm, inNow, octave);
      if (!Number.isFinite(err) || Math.abs(err) <= 0.008 || Math.abs(err) >= 0.75 * beat) return;
      if (attempt > 0) lead = Math.max(0, Math.min(0.15, lead - err));
      incoming.seek(inNow - err + lead);
      reference = inNow - err + lead;
    }
  };
  loadAndPlay = async (song, { autoplay = true, startAt = 0, signal, crossfade = 0, mix = null, readyUrl = '' } = {}) => {
    if (!this.active || !song || signal?.aborted) return false;
    if (!readyUrl && sameSource(this.loadedSong, song) && this.audio?.getAttribute('src') && !this.audio.error && !this.loading) return true;
    this.cancelLoad();
    const request = this.sequence;
    const abort = new AbortController();
    this.loadAbort = abort;
    const cancel = () => { abort.abort(); if (this.loadAbort === abort) this.audio?.clear(); };
    signal?.addEventListener('abort', cancel, { once: true });
    const latest = () => this.active && request === this.sequence && !abort.signal.aborted;
    const isHidden = () => typeof document !== 'undefined' && Boolean(document.hidden);
    const outgoing = this.audio;
    let incoming = outgoing;
    // An iPhone lets an element sound only once a tap has started it, so there the first song does not wait.
    const gate = this.recordChanged && autoplay && !crossfade && !isHidden() && (this.hasSounded || !isIOSDevice()) ? this.startGate : null;
    this.recordChanged = false;
    this.prepareRecord(song);
    this.loading = true;
    this.desiredPlaying = autoplay;
    this.loadedSong = null;
    this.commentarySpoken = false;
    this.update({ currentSong: cleanSong(song), currentSongKey: keyOf(song), error: '', isBuffering: true, progress: 0, duration: 0 });
    try {
      // Await the existing preload rather than start a second stream for the same song.
      if (!readyUrl && sameSource(this.preloadSong, song) && this.preloadPending) await this.preloadPending;
      if (!latest()) return false;
      const hidden = isHidden();
      if (readyUrl) {
        mix = null;
        crossfade = 0;
        this.cancelPreload();
        this.applyLevel(incoming, song);
        this.applySettings(incoming);
        await incoming.loadUrl(readyUrl, { autoplay: !gate });
      } else if (sameSource(this.preloaded, song) && this.standby && !this.standby.error && !hidden) {
        incoming = this.standby;
        this.pendingAudio = incoming;
        this.standby = null;
        this.preloaded = null;
        this.preloadSong = null;
      } else {
        let preloadedUrl = '';
        if (hidden && sameSource(this.preloaded, song) && this.standby?.src) {
          // Keep background/lock-screen playback on the already-unlocked active audio element
          // because Safari/WebKit rejects .play() on an un-gestured standby <audio> element.
          preloadedUrl = this.standby.src;
          this.standby.clear();
          this.preloaded = null;
          this.preloadSong = null;
        }
        mix = null;
        crossfade = 0;
        if (!hidden && !preloadedUrl) outgoing.clear();
        const url = preloadedUrl || await this.resolveUrl(song, abort.signal);
        if (!latest()) return false;
        if (hidden) outgoing.clear();
        await incoming.loadUrl(url);
        this.applyLevel(incoming, song);
      }
      if (!latest()) return false;
      this.applySettings(incoming);
      if (startAt > 0) incoming.seek(bounded(startAt, Math.max(0, incoming.duration - 0.25)));
      const style = mix ? (mix.style || 'beat-blend') : 'plain';
      let canFade = false;
      // iOS: a crossfade routes audio through Web Audio, which iOS suspends on the lock screen; use a clean cut.
      if (!isHidden() && !isIOSDevice() && crossfade > 0 && this.desiredPlaying && incoming !== outgoing && !outgoing.paused) {
        const incomingContext = incoming.ensureContext();
        const outgoingContext = outgoing.ensureContext();
        canFade = Boolean(incomingContext && outgoingContext);
        if (canFade) {
          if (style === 'cut' || style === 'echo-out') {
            incoming.setFade(1);
          } else {
            incoming.setFade(0);
          }
        }
      }
      const isBeatMix = Boolean(canFade && mix && (style === 'beat-blend' || style === 'filter-blend'));
      if (isBeatMix) {
        this.beatMixPitchShifted = true;
        const outPitch = Number.isFinite(outgoing.pitchModifier) ? outgoing.pitchModifier : (this.state.pitchModifier || 1);
        incoming.setPitchModifier(outPitch * (mix.tempoRatio || 1));
        const outRate = Math.max(0.05, Number(outgoing.targetMotorRate) || 1);
        const start = incomingStartPosition(
          mix.sourceRhythm,
          outgoing.currentTime + 0.06 * outRate,
          mix.candidateRhythm,
          mix.tempoOctave || 0
        );
        if (start && Number.isFinite(start.position)) {
          const maxPosition = incoming.duration ? Math.max(0, incoming.duration - 0.25) : start.position;
          incoming.seek(Math.max(0, Math.min(maxPosition, start.position)));
        }
        if (style === 'beat-blend') {
          this.bassCutApplied = true;
          incoming.setBassCut(-30);
        } else if (style === 'filter-blend') {
          this.filterSweepApplied = true;
          incoming.setSweep('highpass', 400);
        }
      } else if (canFade && mix && style === 'echo-out') {
        this.echoApplied = true;
        const outBeat = beatSeconds(mix.sourceRhythm);
        const delaySec = outBeat || 0.5;
        outgoing.setEcho(1, delaySec);
        if (mix.candidateRhythm?.firstDownbeat != null) {
          incoming.seek(mix.candidateRhythm.firstDownbeat);
        }
      } else if (canFade && mix && style === 'cut') {
        const inDownbeat = mix.candidateRhythm?.firstDownbeat != null ? mix.candidateRhythm.firstDownbeat : 0;
        incoming.seek(inDownbeat);
      }
      if (gate && this.desiredPlaying) { await gate(keyOf(song), abort.signal); if (!latest()) return false; }
      if (this.desiredPlaying && incoming.paused) {
        try {
          await incoming.play({ spinUp: Boolean(gate) && !isHidden() });
        } catch (playError) {
          if (playError?.name === 'NotAllowedError' && incoming !== outgoing && isHidden() && incoming.src) {
            const fallbackUrl = incoming.src;
            incoming.clear();
            this.setStandby(incoming);
            this.pendingAudio = null;
            incoming = outgoing;
            mix = null;
            crossfade = 0;
            canFade = false;
            await incoming.loadUrl(fallbackUrl);
            this.applyLevel(incoming, song);
            if (!latest()) return false;
            this.applySettings(incoming);
            if (startAt > 0) incoming.seek(bounded(startAt, Math.max(0, incoming.duration - 0.25)));
            await incoming.play();
          } else {
            throw playError;
          }
        }
      }
      if (!latest()) return false;
      if (!this.desiredPlaying) incoming.pause({ immediate: true });
      if (incoming !== outgoing) {
        this.audio = incoming;
        this.audioRef.current = incoming;
        if (canFade && this.desiredPlaying) {
          this.retiring = outgoing;
          if (isBeatMix) {
            await this.lockBeatPhase(mix, outgoing, incoming, latest);
            if (!latest()) return false;
            this.speakTransitionCommentary(mix);
            const outBeats = decodeBeatList(mix.sourceRhythm?.outroBeats);
            const inBeats = decodeBeatList(mix.candidateRhythm?.introBeats);
            if (
              outBeats &&
              inBeats &&
              mix.sourceRhythm?.beatListVersion === 1 &&
              mix.candidateRhythm?.beatListVersion === 1 &&
              (mix.sourceRhythm?.outroVirtual ?? 0) <= 0.25 * outBeats.length &&
              (mix.candidateRhythm?.introVirtual ?? 0) <= 0.25 * inBeats.length &&
              outgoing.currentTime >= outBeats[0] - 8 &&
              outgoing.currentTime <= outBeats[outBeats.length - 1] + 8
            ) {
              const follower = beatFollower({
                outBeats,
                inBeats,
                octave: mix.tempoOctave || 0,
                outTime: outgoing.currentTime,
                inTime: incoming.currentTime,
              });
              if (follower) {
                const incomingBeatPeriod = beatSeconds(mix.candidateRhythm, mix.candidateRhythm?.startBpm)
                  || (inBeats.length >= 2 ? inBeats[1] - inBeats[0] : null)
                  || beatSeconds(mix.candidateRhythm)
                  || 0.5;
                const read = () => {
                  if (!latest() || this.retiring !== outgoing || this.audio !== incoming) return null;
                  if (outgoing.paused || incoming.paused) return null;
                  return {
                    outTime: outgoing.currentTime,
                    inTime: incoming.currentTime,
                    outRate: Number.isFinite(outgoing.targetMotorRate) ? outgoing.targetMotorRate : 1,
                  };
                };
                const step = reading => followerStep(follower, reading);
                const apply = rate => incoming.setPitchModifier(rate / ((incoming.rpm || 45) / 45));
                this.followLoop?.stop('finished');
                this.followLoop = createFollowLoop({
                  intervalMs: 100,
                  maxErrorSeconds: 0.75 * incomingBeatPeriod,
                  read,
                  step,
                  apply,
                  ...this.followTimers,
                });
                this.followLoop.start();
              }
            }
            const inBeat = beatSeconds(mix.candidateRhythm);
            incoming.setFade(1, crossfade, { curve: 'equal-power' });
            outgoing.setFade(0, crossfade, { curve: 'equal-power' });
            if (style === 'beat-blend') {
              const rate = Math.max(0.05, Number(incoming.targetMotorRate || outgoing.targetMotorRate) || 1);
              const r = Math.max(0.25, Math.min(1.5, (inBeat || 0.5) / rate));
              this.bassTimer = setTimeout(() => {
                this.bassTimer = null;
                outgoing?.setBassCut?.(-30, r);
                incoming?.setBassCut?.(0, r);
              }, crossfade * 500);
            } else if (style === 'filter-blend') {
              outgoing.setSweep('lowpass', 250, crossfade);
              incoming.setSweep('off', 10, crossfade / 2);
              this.filterTimer = setTimeout(() => {
                this.filterTimer = null;
                incoming?.setSweep?.('off');
              }, crossfade * 500);
            }
          } else if (style === 'echo-out' || style === 'cut') {
            this.speakTransitionCommentary(mix);
            incoming.setFade(1);
            outgoing.setFade(0, crossfade);
          } else {
            incoming.setFade(1, crossfade);
            outgoing.setFade(0, crossfade);
            this.speakTransitionCommentary(mix);
          }
          this.fadeDeadline = this.now() + crossfade * 1000;
          this.fadeTimer = setTimeout(() => { this.finishFade({ glide: isBeatMix }); this.preloadNext(); }, crossfade * 1000 + 50);
        } else {
          outgoing.clear();
          this.setStandby(outgoing);
        }
      }
      this.loadedSong = cleanSong(song);
      this.loading = false;
      this.transitioning = false;
      this.failed.delete(keyOf(song));
      this.failRun = null;
      this.played.add(keyOf(song));
      const completedDjPlan = this.djPlan && keyOf(this.djPlan.candidate) === keyOf(song);
      if (completedDjPlan && !this.commentarySpoken) {
        this.speakTransitionCommentary(mix);
      }
      const djHistory = completedDjPlan ? rememberDjTransition(this.state.djHistory, keyOf(song), this.djPlan.transitionAtSeconds, this.djPlan.mixBars, this.djPlan.style) : this.state.djHistory;
      if (completedDjPlan) this.djPlan = null;
      const listenInstanceId = (this.state.listenInstanceId || 0) + 1;
      this.lastObservedTime = Math.max(0, Number(incoming.currentTime) || 0);
      this.isSeeking = false;
      this.realListenCounted = false;
      this.heard = 0;
      this.update({ currentSong: this.loadedSong, currentSongKey: keyOf(song), duration: incoming.duration,
        progress: incoming.duration ? incoming.currentTime / incoming.duration * 100 : 0,
        playedSeconds: 0, listenInstanceId,
        resumePosition: 0, isPlaying: !incoming.paused, isBuffering: Boolean(!incoming.paused && incoming.element?.readyState < 3), djPlan: completedDjPlan ? null : this.state.djPlan, djHistory,
      });
      if (this.desiredPlaying) this.event('playback-start', song, { message: startAt ? 'Playback resumed from the saved position.' : 'Playback started.' });
      this.persist();
      this.preloadNext();
      return true;
    } catch (error) {
      if (!latest()) return false;
      if (error.name === 'AbortError') {
        this.loading = false;
        if (incoming.getAttribute('src') && !incoming.error && !this.desiredPlaying) {
          if (incoming !== this.audio) { outgoing.clear(); this.setStandby(outgoing); this.audio = incoming; this.audioRef.current = incoming; }
          this.loadedSong = cleanSong(song);
          incoming.setFade(1);
          this.update({ isPlaying: false, isBuffering: false, duration: incoming.duration, resumePosition: 0 });
          this.preloadNext();
        }
        return false;
      }
      this.loading = false;
      this.transitioning = false;
      // Autoplay denial is recoverable by one explicit play gesture; keep the loaded source.
      if (error.name === 'NotAllowedError') {
        if (incoming !== this.audio) { outgoing.clear(); this.setStandby(outgoing); this.audio = incoming; this.audioRef.current = incoming; }
        this.loadedSong = song;
        incoming.setFade(1);
        this.desiredPlaying = false;
        this.update({ isPlaying: false, isBuffering: false, error: 'Press play to start this song.', duration: incoming.duration });
      } else {
        if (incoming !== this.audio) { incoming.clear(); this.setStandby(incoming); }
        this.handleFailure(error, song);
      }
      return false;
    } finally {
      signal?.removeEventListener('abort', cancel);
      if (this.loadAbort === abort) { this.loadAbort = null; this.pendingAudio = null; }
    }
  };
  handleFailure(error, song = this.state.currentSong) {
    this.event('playback-stream-error', song, { message: error.message || 'Audio could not load.' });
    this.failed.add(keyOf(song));
    const run = this.failRun ||= { key: keyOf(song), tries: 0, position: keyOf(this.loadedSong) === keyOf(song) ? this.lastObservedTime || 0 : this.state.resumePosition || 0 };
    run.tries += 1;
    // One bad file is skipped. When song after song fails it is the connection; offline, a saved one may still follow.
    const maySkip = run.tries <= (error.name === 'OfflineError' ? 50 : 3);
    const message = `Could not play ${quotedSong(song)}. ${error.message || 'Try again.'}`;
    this.update({ isPlaying: false, isBuffering: false, error: message });
    if (error.name !== 'AuthenticationError' && error.name !== 'NotAllowedError' && this.desiredPlaying && maySkip && this.playNext({ reason: 'error' })) {
      this.update({ error: `${message} Skipping to the next available track.` });
    } else {
      const first = this.state.queue.findIndex(item => keyOf(item) === run.key);
      if (run.tries > 1 && first >= 0) {
        // Back to where the music stopped, so Play goes on from there once the connection returns.
        this.select(first, { autoplay: false, autoLoad: false, startedBy: 'restore' });
        this.loadedSong = null;
        this.failed.clear();
        this.update({ error: `Playback stopped. ${error.message || ''} Press play to try again.` });
      }
      this.failRun = null;
      this.desiredPlaying = false;
      this.audio?.pause({ immediate: true });
      this.update({ isPlaying: false, isBuffering: false, resumePosition: this.state.currentSongKey === run.key ? run.position : 0 });
      this.persist();
    }
  }
  nextIndex() {
    const { queue, queueIndex, repeatMode, shuffleMode } = this.state;
    const eligible = (song, index) => index !== queueIndex && playable(song) && !this.failed.has(keyOf(song));
    if (shuffleMode === 'smart') {
      const candidates = queue.map((song, index) => ({ song, index }))
        .filter(({ song, index }) => eligible(song, index) && (repeatMode === 'all' || !this.played.has(keyOf(song))));
      const planned = candidates.find(({ song }) => keyOf(song) === this.smartNextKey);
      if (planned) return planned.index;
      const weights = candidates.map(({ song }) => (1 + Math.log1p(Math.max(0, Number(song.playCount) || 0))) * (this.played.has(keyOf(song)) ? 0.15 : 1));
      let target = Math.random() * weights.reduce((sum, weight) => sum + weight, 0);
      const chosen = candidates.find((_, i) => (target -= weights[i]) < 0);
      this.smartNextKey = chosen ? keyOf(chosen.song) : null;
      if (chosen) return chosen.index;
    } else {
      const steps = repeatMode === 'all' ? queue.length - 1 : queue.length - queueIndex - 1;
      for (let i = 1; i <= steps; i++) {
        const index = (queueIndex + i) % queue.length;
        if (eligible(queue[index], index)) return index;
      }
    }
    // A single playable track repeats in repeat-all, but a failed track never does.
    return repeatMode === 'all' && playable(queue[queueIndex]) && !this.failed.has(keyOf(queue[queueIndex])) ? queueIndex : -1;
  }
  preloadNext = () => {
    if (!this.active || this.loading || !this.loadedSong || this.retiring) return;
    const index = this.state.repeatMode === 'one' ? this.state.queueIndex : this.nextIndex();
    const song = this.djPlan?.candidate || this.state.queue[index];
    if (!song || (sameSource(song, this.loadedSong) && this.state.repeatMode !== 'one' && index !== this.state.queueIndex)) {
      this.cancelPreload();
      this.releaseStandby();
      return;
    }
    const urlOnly = this.oneElement;
    if (sameSource(song, this.preloadSong) && (this.preloadPending || this.preloaded || (urlOnly && this.nextSource))) return;
    this.cancelPreload();
    if (!urlOnly) this.standby ||= this.makeAudio();
    const standby = this.standby;
    const request = this.preloadSequence;
    const abort = new AbortController();
    this.preloadAbort = abort;
    this.preloadSong = song;
    this.preloadPending = (async () => {
      try {
        const url = await this.resolveUrl(song, abort.signal);
        if (!this.active || request !== this.preloadSequence) return;
        this.nextSource = { song, url };
        this.prepareRecord(song);
        if (urlOnly) { this.warmStart(url, abort.signal); return; }
        await standby.loadUrl(url);
        this.applyLevel(standby, song);
        if (this.active && request === this.preloadSequence) this.preloaded = song;
      } catch {
        if (request === this.preloadSequence && sameSource(song, this.djPlan?.candidate)) {
          this.update({ djHistory: { ...this.state.djHistory,
            candidateKeys: [keyOf(song), ...this.state.djHistory.candidateKeys.filter(key => key !== keyOf(song))].slice(0, 6) } });
          this.clearDjPlan({ persist: false });
          this.persist();
        }
        // Normal queue failures remain owned by foreground playback.
      }
      finally { if (request === this.preloadSequence) this.preloadPending = null; }
    })();
  };
  maybeScheduleTransition(triggerType) {
    const duration = this.audio?.duration || 0;
    if (!(duration > 0)) return;
    const remaining = (duration - this.audio.currentTime) / Math.max(0.0625, this.audio.targetMotorRate || 1);
    const djDue = this.djPlan
      && keyOf(this.djPlan.source) === keyOf(this.state.currentSong)
      && this.audio.currentTime >= this.djPlan.transitionAtSeconds;
    const isSynced = Boolean(djDue && this.djPlan.beatSync);
    const requestedFade = djDue
      ? Math.min(isSynced ? this.djPlan.crossfadeSeconds / Math.max(0.0625, this.audio.targetMotorRate || 1) : this.djPlan.crossfadeSeconds, remaining)
      : remaining;
    const standbyReady = !this.standby?.error && (this.standby?.element?.readyState >= 3
      || (djDue && remaining <= 1.0 && this.standby?.element?.readyState >= 1));
    const hidden = typeof document !== 'undefined' && Boolean(document.hidden);
    const ios = isIOSDevice();
    const leadWindow = Math.min(0.6, Math.max(0.08, this.timeupdateInterval * 1.5));
    const allowGapless = !djDue && !this.djPlan && (this.state.crossfadeSeconds === 0 || ios);
    if ((triggerType === 'timeupdate' || triggerType === 'seeked') && !hidden && allowGapless
      && remaining > 0 && remaining <= leadWindow
      && this.preloaded && standbyReady && this.desiredPlaying && !this.loading && !this.transitioning
      && !this.audio.paused && !this.audio.isScratching && !this.audio.needleLifted && !this.audio.element?.seeking
      && this.audio.element?.readyState >= 3 && this.state.sleepTimer?.mode !== 'track') {
      const index = this.state.repeatMode === 'one' ? this.state.queueIndex : this.nextIndex();
      const song = this.state.queue[index];
      if (index >= 0 && sameSource(song, this.preloaded)) this.startGapless(song, index, remaining);
    }
    const allowOverlap = djDue || (!hidden && !ios && this.state.crossfadeSeconds > 0 && remaining <= Math.min(this.state.crossfadeSeconds, duration / 2));
    if (remaining > 0 && allowOverlap
      && this.preloaded && this.desiredPlaying && !this.loading && !this.transitioning && !this.audio.isScratching
      && !this.audio.needleLifted && !this.audio.element?.seeking && this.state.repeatMode !== 'one'
      && this.state.sleepTimer?.mode !== 'track' && this.audio.element?.readyState >= 3 && standbyReady) {
      let index = this.nextIndex();
      if (djDue && sameSource(this.djPlan.candidate, this.preloaded)) {
        const queue = insertAfter(this.state.queue, this.state.queueIndex, this.djPlan.candidate);
        const queueIndex = queue.findIndex(song => keyOf(song) === this.state.currentSongKey);
        this.update({ queue, queueIndex });
        index = queueIndex + 1;
      }
      const song = this.state.queue[index];
      if (index >= 0 && index !== this.state.queueIndex && sameSource(song, this.preloaded) && (!djDue || keyOf(song) === keyOf(this.djPlan.candidate))) {
        const djPickedByUser = djDue && this.djPlan.candidate?._pickedBy === 'user';
        // A DJ fade inside the normal end-of-song window is a completed play, not an early cut.
        const djEarlyCut = djDue && isEarlyDjCut({ remaining, duration, currentTime: this.audio.currentTime, crossfadeSeconds: Math.max(this.state.crossfadeSeconds || 0, this.djPlan.crossfadeSeconds || 0) });
        this.event(djEarlyCut ? 'dj-transition' : 'playback-complete', this.state.currentSong, { expectedFullPlay: !djEarlyCut, message: djEarlyCut ? 'Adaptive DJ crossfaded before a predicted skip.' : djDue ? 'Adaptive DJ crossfaded at the end of the track.' : 'Crossfaded into the next track.' });
        this.select(index, { keepAudio: true, autoLoad: false, startedBy: djDue ? (djPickedByUser ? 'user-pick' : 'dj') : 'auto-advance' });
        this.transitioning = true;
        this.loadAndPlay(song, { crossfade: requestedFade, ...(djDue ? { mix: this.djPlan } : (isSynced ? { mix: this.djPlan } : {})) });
      }
    }
  }
  handleAudioEvent(type, event) {
    if (type === 'timeupdate' || type === 'durationchange' || type === 'progress') {
      if (type === 'timeupdate' && !this.suppressTimeupdateInterval && !this.loading && !this.transitioning
        && !this.isSeeking && !this.audio.paused && !this.audio.isScratching && !this.audio.needleLifted
        && !this.audio.element?.seeking) {
        const now = this.now();
        if (this.lastTimeupdateAt != null) {
          const interval = (now - this.lastTimeupdateAt) / 1000;
          if (interval > 0 && interval <= 1) this.timeupdateInterval = interval;
        }
        this.lastTimeupdateAt = now;
      }
      if (this.retiring && this.now() >= this.fadeDeadline) { this.finishFade({ glide: true }); this.preloadNext(); }
      if (this.checkSleep()) return;
      const duration = this.audio.duration || 0;
      if (duration > 0 && this.audio.currentTime / duration > 0.8 && this.state.currentSongKey) this.replayCandidates.set(this.state.currentSongKey, this.now());
      let buffered = 0;
      const ranges = this.audio.element?.buffered;
      for (let i = 0; i < (ranges?.length || 0); i++) {
        if (ranges.start(i) <= this.audio.currentTime && ranges.end(i) >= this.audio.currentTime) buffered = ranges.end(i) / duration * 100;
      }
      let playedSeconds = this.state.playedSeconds || 0;
      if (type === 'timeupdate' && !this.loading && !this.transitioning && !this.isSeeking
        && !this.audio.paused && !this.audio.isScratching && !this.audio.needleLifted && !this.audio.element?.seeking) {
        const nowTime = Math.max(0, Number(this.audio.currentTime) || 0);
        if (this.lastObservedTime != null) {
          const delta = nowTime - this.lastObservedTime;
          if (delta > 0) playedSeconds += delta;
        }
        this.heard = this.heardSeconds();
        this.lastObservedTime = nowTime;
      }
      this.update({
        duration,
        progress: duration ? bounded(this.audio.currentTime / duration * 100, 100) : 0,
        buffered: bounded(buffered, 100),
        playedSeconds,
      });
      if (duration > 0 && !this.realListenCounted && this.state.currentSongKey
        && playedSeconds >= Math.min(REAL_LISTEN_SECONDS, duration * REAL_LISTEN_FRACTION)) {
        this.realListenCounted = true;
        this.onRealListen?.(this.state.currentSongKey, {
          listenInstanceId: this.state.listenInstanceId,
          playedSeconds,
          durationSeconds: duration,
        });
      }
      if (this.now() - this.lastPersisted > 5000) {
        this.lastPersisted = this.now(); this.persist({ broadcast: false });
        // The next song could not be looked up, on a bad line perhaps: try again before this one ends.
        if (type === 'timeupdate' && !this.nextSource && !this.preloadPending) this.preloadNext();
      }
      this.maybeScheduleTransition(type);
      return;
    }
    if (type === 'ended') {
      if (this.gapless?.ready && this.finishGapless(this.gapless)) return;
      this.cancelGapless();
      if (this.loading) return;
      this.update({ isPlaying: false, isBuffering: false });
      const pendingDj = this.djPlan
        && keyOf(this.djPlan.source) === keyOf(this.state.currentSong)
        && this.state.repeatMode !== 'one'
        && this.state.sleepTimer?.mode !== 'track'
        && playable(this.djPlan.candidate)
        && !this.failed.has(keyOf(this.djPlan.candidate))
        ? this.djPlan
        : null;
      this.event('playback-complete', this.state.currentSong, { expectedFullPlay: true, message: 'Audio ended normally.' });
      if (this.state.sleepTimer?.mode === 'track') { this.expireSleep(); return; }
      if (this.state.repeatMode === 'one') { this.resetListenInstance(0); this.audio.seek(0); this.play(); }
      else if (pendingDj) {
        const queue = insertAfter(this.state.queue, this.state.queueIndex, pendingDj.candidate);
        const queueIndex = queue.findIndex(song => keyOf(song) === this.state.currentSongKey);
        this.update({ queue, queueIndex });
        if (!this.select(queueIndex + 1)) {
          this.desiredPlaying = false; this.update({ isPlaying: false }); this.persist();
        }
      }
      else if (!this.playNext({ reason: 'ended' })) { this.desiredPlaying = false; this.update({ isPlaying: false }); this.persist(); }
    } else if (type === 'error') {
      if (!this.loading) this.handleFailure(new Error(event.message || 'The audio stream failed.'));
    } else if (type === 'play') {
      if (!this.desiredPlaying) { this.audio.pause({ immediate: true }); return; }
      this.hasSounded = true;
      this.update({ isPlaying: true });
    } else if (type === 'pause') {
      if (!this.loading) { this.cancelGapless(); this.desiredPlaying = false; this.update({ isPlaying: false, isBuffering: false }); this.persist(); }
    } else if (type === 'waiting') this.update({ isBuffering: this.desiredPlaying });
    else if (type === 'seeking') {
      this.isSeeking = true;
      this.lastObservedTime = null;
      this.update({ isBuffering: this.desiredPlaying });
    } else if (type === 'playing') this.update({ isBuffering: false });
    else if (type === 'seeked') {
      this.isSeeking = false;
      this.lastObservedTime = Math.max(0, Number(this.audio?.currentTime) || 0);
      this.update({ isBuffering: false });
      if (!this.checkSleep()) this.maybeScheduleTransition('seeked');
    }
  }
  play = async () => {
    if (!this.active || !this.state.queue.length || this.checkSleep()) return;
    this.desiredPlaying = true;
    this.update({ resumeOnRestore: true, error: '' });
    if (this.loading) return;
    const song = this.state.queue[this.state.queueIndex];
    if (!this.loadedSong || this.audio.error || !this.audio.getAttribute('src')) {
      if (song) this.select(this.state.queueIndex, { startedBy: 'restore', resetPosition: !this.state.resumePosition });
      return;
    }
    const request = this.sequence;
    try {
      await this.audio.play({ spinUp: !pageHidden() });
      if (request !== this.sequence) return;
      this.event('playback-resume', undefined, { userInitiated: true, message: 'Playback resumed by the listener.' });
      this.update({ isPlaying: !this.audio.paused });
      this.persist();
    } catch (error) {
      if (request !== this.sequence || error.name === 'AbortError') return;
      this.desiredPlaying = false;
      this.update({ isPlaying: false, isBuffering: false, error: error.message || 'Press play to retry.' });
    }
  };
  pause = (options = {}) => {
    const source = typeof options?.source === 'string' ? options.source : 'app';
    this.cancelGapless();
    this.voice?.cancel?.();
    this.desiredPlaying = false;
    this.finishFade();
    this.clearDjPlan({ persist: false });
    this.pendingAudio?.pause({ immediate: true });
    const hidden = pageHidden();
    this.audio?.pause({ immediate: hidden });
    // A media-session pause while the page is hidden is usually iOS stopping playback on lock.
    this.event('playback-pause', undefined, {
      userInitiated: !(hidden && source === 'media-session'),
      pauseSource: source,
      ...(hidden ? { diagnostics: this.audioDiagnostics() } : {}),
    });
    this.update({ isPlaying: false, isBuffering: false, resumeOnRestore: false });
    this.persist();
  };
  togglePlay = () => this.desiredPlaying ? this.pause() : this.play();
  // Small, token-free snapshot of the audio path, logged when playback stops in the background.
  audioDiagnostics() {
    const engine = this.audio;
    const element = engine?.element;
    return {
      hidden: typeof document !== 'undefined' ? Boolean(document.hidden) : null,
      standalone: isStandaloneApp(),
      ios: isIOSDevice(),
      audioSessionType: typeof navigator !== 'undefined' ? navigator.audioSession?.type || '' : '',
      webAudio: Boolean(element && engine?.graph?.isAttachedTo?.(element)),
      contextState: engine?.graph?.audioContext?.state || '',
      playbackRate: Number(element?.playbackRate) || 0,
      readyState: Number(element?.readyState) || 0,
      networkState: Number(element?.networkState) || 0,
      mediaError: element?.error?.code || 0,
    };
  }
  seek = pct => {
    this.cancelGapless();
    this.clearGaplessUnmute({ unmute: true });
    this.voice?.cancel?.();
    if (!this.audio?.duration || !Number.isFinite(Number(pct))) return;
    this.finishFade();
    this.clearDjPlan({ persist: false });
    const from = this.audio.currentTime;
    const to = bounded(pct, 100) / 100 * this.audio.duration;
    if (Math.abs(to - from) < 0.001) return;
    this.heard = this.heardSeconds();
    this.lastObservedTime = to;
    this.suppressTimeupdateInterval = true;
    try {
      this.audio.seek(to);
    } finally {
      this.suppressTimeupdateInterval = false;
    }
    this.update({ queueRevision: this.state.queueRevision + 1 });
    this.event('playback-seek', undefined, { userInitiated: true, fromPositionSeconds: from, toPositionSeconds: to, positionSeconds: to });
    this.preloadNext();
    this.persist();
  };
  /** `index` names the song when the listener was shown which one comes; otherwise the queue decides. */
  playNext = ({ reason = 'auto-next', index = this.nextIndex() } = {}) => {
    if (index < 0) return false;
    if (reason.startsWith('user')) {
      this.update({ skipsInQueue: this.state.skipsInQueue + 1 });
      this.event('user-skip', undefined, { userInitiated: true, message: reason });
    }
    if (index === this.state.queueIndex && reason === 'ended') { this.resetListenInstance(0); this.audio.seek(0); this.play(); return true; }
    const startedBy = reason.startsWith('user') ? 'user-next' : reason === 'error' ? 'error-skip' : 'auto-advance';
    return this.select(index, { startedBy });
  };
  /** Within the first seconds the song before; later the start of this one, unless `restart` is false. */
  playPrev = ({ restart = true } = {}) => {
    if (!this.state.queue.length) return false;
    if (restart && this.audio?.currentTime > 3) { this.seek(0); return true; }
    const index = this.previousIndex();
    if (index < 0) { this.seek(0); return true; }
    this.event('user-prev', undefined, { userInitiated: true });
    return this.select(index, { startedBy: 'user-prev' });
  };
  previousIndex = () => {
    const { queue, queueIndex, repeatMode, shuffleMode } = this.state;
    const fits = index => index >= 0 && index !== queueIndex && playable(queue[index]) && !this.failed.has(keyOf(queue[index]));
    if (shuffleMode === 'smart') {
      for (let i = this.trail.length - 1; i >= 0; i--) {
        const index = queue.findIndex(song => keyOf(song) === this.trail[i]);
        if (fits(index)) return index;
      }
    }
    for (let step = 1; step < queue.length; step++) {
      const raw = queueIndex - step;
      if (raw < 0 && repeatMode !== 'all') break;
      const index = (raw + queue.length) % queue.length;
      if (fits(index)) return index;
    }
    return -1;
  };
  setQueueAndPlay = (songs, startIndex = 0, options = {}) => {
    const isSearch = Boolean(options?.isSearch);
    const preserveManual = options?.preserveManualQueue !== false;
    const selectedSong = songs?.[startIndex] || songs?.[0];
    const selectedKey = keyOf(selectedSong);
    if (!selectedKey) { this.clearQueue(); return; }

    // Preserve unplayed manual queue tracks
    const unplayedManual = preserveManual
      ? (this.state.manualQueue || []).filter(item => keyOf(item) !== selectedKey).map(cleanSong)
      : [];
    const manualQueue = unplayedManual.map(song => withPicker(song, 'user'));

    this.failed.clear(); this.played.clear(); this.trail = []; this.originalQueue = [];
    let queue;
    let index;

    if (isSearch) {
      // ONLY the selected track starts; the rest of that search batch must not enter the queue.
      // Preserved manual queue has priority immediately after selected track.
      queue = dedupeQueue([withPicker(cleanSong(selectedSong), 'user'), ...manualQueue]);
      index = 0;
    } else {
      // Explicit playlist/album context:
      const rawQueue = dedupeQueue(songs).map(song => withPicker(cleanSong(song), 'context'));
      const startInRaw = Math.max(0, rawQueue.findIndex(s => keyOf(s) === selectedKey));
      const head = withPicker(rawQueue[startInRaw] || cleanSong(selectedSong), 'user');
      let contextUpcoming;

      if (this.state.shuffleMode === 'shuffle') {
        this.originalQueue = [...rawQueue];
        const remaining = rawQueue.filter((_, i) => i !== startInRaw);
        contextUpcoming = shuffle(remaining);
      } else {
        contextUpcoming = rawQueue.slice(startInRaw + 1);
      }

      // Manual queue priority: manual queue comes before context tracks!
      queue = dedupeQueue([head, ...manualQueue, ...contextUpcoming]);
      index = 0;
    }

    const sourceType = SOURCE_TYPES.has(options?.sourceType) && options.sourceType ? options.sourceType : (isSearch ? 'search' : '');
    const sourceId = String(options?.sourceId || '');
    if (this.state.sourceId === 'infinite-radio' && sourceId !== 'infinite-radio') this.getRadioExtension?.()?.stop?.();
    const previous = this.state;
    const previousQueueId = previous.queueId;
    const newQueueId = newId();
    const wasRecentlyPlaying = previous.isPlaying || (previous.lastPlaybackAt && this.now() - previous.lastPlaybackAt <= SESSION_TIMEOUT_MS);
    this.endOpenPlay(); // while the state still says where it was played from
    this.update({ queue, manualQueue, queueId: newQueueId, sourceType, sourceId, skipsInQueue: 0, playedInQueue: false });
    if (wasRecentlyPlaying && previousQueueId !== newQueueId) {
      this.event('queue-replaced', previous.currentSong, {
        previousQueueId, newQueueId, previousSourceType: previous.sourceType || '', previousSourceId: previous.sourceId || '',
        sourceType, sourceId, skipsInPreviousQueue: previous.skipsInQueue || 0, playedInPreviousQueue: Boolean(previous.playedInQueue),
      });
    }
    this.select(index);
    this.fetchRecommendations(queue[index]);
  };
  maybeRefillInfiniteRadio = () => {
    const { queue, queueIndex, sourceId } = this.state;
    if (sourceId !== 'infinite-radio' || queue.length - queueIndex - 1 > 10) return false;
    const radio = this.getRadioExtension?.();
    if (!radio?.next) return false;
    const seen = new Set(queue.map(keyOf));
    const additions = [];
    for (let attempts = 0; additions.length < 25 && attempts < 250; attempts++) {
      const song = radio.next();
      if (!song) break;
      const key = keyOf(song);
      if (!key || seen.has(key) || this.isBlockedForAppPick?.(key)) continue;
      seen.add(key);
      additions.push({ ...cleanSong(song), _playbackSourceType: 'radio', _playbackSourceId: 'infinite-radio', _pickedBy: 'radio' });
    }
    if (!additions.length) return false;
    this.update({ queue: [...queue, ...additions], queueRevision: this.state.queueRevision + 1 });
    this.preloadNext();
    this.persist();
    return true;
  };
  editQueue(queue, originalQueue = queue) {
    this.clearDjPlan({ persist: false });
    const currentKey = keyOf(this.state.queue[this.state.queueIndex]);
    const index = Math.max(0, queue.findIndex(song => keyOf(song) === currentKey));
    if (this.originalQueue.length) this.originalQueue = originalQueue;
    this.smartNextKey = null;
    this.update({ queue, queueIndex: index, queueRevision: this.state.queueRevision + 1 });
    this.preloadNext(); this.persist();
  }
  enqueueNext = song => {
    if (!keyOf(song)) return false;
    const cleaned = withPicker(cleanSong(song), 'user');
    const key = keyOf(cleaned);
    if (!this.state.queue.length) {
      this.update({ manualQueue: [cleaned] });
      this.setQueueAndPlay([cleaned], 0, { sourceType: 'queue' });
      return true;
    }
    if (key === keyOf(this.state.queue[this.state.queueIndex])) return false;
    this.failed.delete(key);

    const manualQueue = [cleaned, ...(this.state.manualQueue || []).filter(item => keyOf(item) !== key)];
    const filteredQueue = this.state.queue.filter((item, idx) => idx <= this.state.queueIndex || keyOf(item) !== key);
    const nextQueue = insertAfter(filteredQueue, this.state.queueIndex, cleaned);

    this.update({ manualQueue });
    this.editQueue(nextQueue, insertAtEnd(this.originalQueue, cleaned));
    return true;
  };
  addToQueue = song => {
    if (!keyOf(song)) return false;
    const cleaned = withPicker(cleanSong(song), 'user');
    const key = keyOf(cleaned);
    if (!this.state.queue.length) {
      this.update({ manualQueue: [cleaned] });
      this.setQueueAndPlay([cleaned], 0, { sourceType: 'queue' });
      return true;
    }
    if (key === keyOf(this.state.queue[this.state.queueIndex])) return false;
    this.failed.delete(key);

    const manualQueue = [...(this.state.manualQueue || []).filter(item => keyOf(item) !== key), cleaned];
    const currentQueue = this.state.queue;
    const currentIndex = this.state.queueIndex;
    // Filter out previous occurrences of key after currentIndex, then append at the end of upcoming tracks.
    const filteredQueue = currentQueue.filter((item, idx) => idx <= currentIndex || keyOf(item) !== key);
    const nextQueue = [...filteredQueue, cleaned];

    this.update({ manualQueue });
    this.editQueue(nextQueue, insertAtEnd(this.originalQueue, cleaned));
    return true;
  };
  /** `song`: as for playQueueItem. */
  removeFromQueue = (index, song) => {
    if (song && keyOf(this.state.queue[index]) !== keyOf(song)) index = this.state.queue.findIndex(item => keyOf(item) === keyOf(song));
    if (!Number.isInteger(index) || !this.state.queue[index]) return false;
    const key = keyOf(this.state.queue[index]);
    const queue = this.state.queue.filter((_, i) => i !== index);
    const original = this.originalQueue.filter(song => keyOf(song) !== key);
    const manualQueue = (this.state.manualQueue || []).filter(song => keyOf(song) !== key);
    const removedCurrent = index === this.state.queueIndex;
    if (!queue.length) { this.clearQueue(); return true; }
    if (removedCurrent) this.cancelGapless();
    const autoplay = this.desiredPlaying;
    this.update({ manualQueue });
    this.editQueue(queue, original);
    if (removedCurrent) this.select(Math.min(index, queue.length - 1), { autoplay });
    return true;
  };
  reorderQueue = (from, to) => {
    const queue = reorderQueue(this.state.queue, from, to);
    const currentKey = keyOf(this.state.queue[this.state.queueIndex]);
    const nextIndex = Math.max(0, queue.findIndex(song => keyOf(song) === currentKey));
    const manualQueue = syncManualQueueOrder(queue, nextIndex, this.state.manualQueue);
    if (manualQueue !== this.state.manualQueue) this.update({ manualQueue });
    this.editQueue(queue, this.originalQueue);
    return queue;
  };
  /** `song`: the one that was seen at `index`. The queue may have moved since, and then it is played where it stands now. */
  playQueueItem = (index, song) => {
    if (song && keyOf(this.state.queue[index]) !== keyOf(song)) index = this.state.queue.findIndex(item => keyOf(item) === keyOf(song));
    if (!this.state.queue[index]) return false;
    if (index === this.state.queueIndex && this.loadedSong) { if (!song || !this.desiredPlaying) this.togglePlay(); return true; }
    this.failed.delete(keyOf(this.state.queue[index]));
    const tapped = this.state.queue[index];
    if (tapped && tapped._pickedBy !== 'user') {
      const queue = this.state.queue.map((song, i) => (i === index ? withPicker(song, 'user') : song));
      this.update({ queue });
    }
    return this.select(index, { startedBy: 'user-pick' });
  };
  clearQueue = () => {
    this.queueLoadFailed = false;
    this.stop(); this.cancelPreload(); this.originalQueue = []; this.failed.clear(); this.played.clear();
    this.recommendationAbort?.abort();
    this.update({ queue: [], manualQueue: [], queueIndex: 0, queueRevision: this.state.queueRevision + 1 }); this.persist();
  };
  /** Takes out everything after the song that is playing, which plays on. */
  clearUpcoming = () => {
    const queue = this.state.queue.slice(0, this.state.queueIndex + 1);
    if (!queue.length || queue.length === this.state.queue.length) return false;
    const kept = new Set(queue.map(keyOf));
    this.update({ manualQueue: [] });
    this.editQueue(queue, this.originalQueue.filter(song => kept.has(keyOf(song))));
    return true;
  };
  fetchRecommendations = async (currentSong = this.state.currentSong) => {
    if (!this.active || !this.getRecommendations || !currentSong) return;
    const songKey = keyOf(currentSong);
    if (!songKey) return;

    const seq = ++this.recommendationSequence;
    this.recommendationAbort?.abort();
    const abort = new AbortController();
    this.recommendationAbort = abort;

    try {
      const recommendations = await this.getRecommendations({
        currentSong,
        manualQueue: this.state.manualQueue || [],
        signal: abort.signal,
      });

      // Stale response guard: check if sequence matches, current song hasn't changed, and controller is still active
      if (!this.active || seq !== this.recommendationSequence || abort.signal.aborted) return;
      if (keyOf(this.state.currentSong) !== songKey) return;
      if (!Array.isArray(recommendations) || recommendations.length === 0) return;

      const currentQueue = this.state.queue;
      const existingKeys = new Set(currentQueue.map(keyOf));
      const cleanRecs = dedupeQueue(recommendations)
        .map(cleanSong)
        .filter(rec => !existingKeys.has(keyOf(rec)));

      if (!cleanRecs.length || seq !== this.recommendationSequence || abort.signal.aborted) return;
      if (keyOf(this.state.currentSong) !== songKey) return;

      this.event('recommendation-shown', null, {
        surface: 'autoplay', songKeys: cleanRecs.slice(0, 50).map(keyOf), sourceId: songKey, sourceType: 'autoplay',
      });

      // Append cleanRecs to queue (after any manual queue and context tracks)
      const newQueue = [...this.state.queue, ...cleanRecs.map(song => ({ ...song, _playbackSourceType: 'autoplay', _playbackSourceId: songKey, _pickedBy: 'autoplay' }))];
      this.update({ queue: newQueue, queueRevision: this.state.queueRevision + 1 });
      this.preloadNext();
      this.persist();
    } catch (error) {
      if (seq !== this.recommendationSequence || abort.signal.aborted) return;
      console.warn('Up Next recommendation fetch failed:', error);
    } finally {
      if (this.recommendationAbort === abort) this.recommendationAbort = null;
    }
  };
  stop = () => {
    this.clearDjPlan({ persist: false });
    this.event('playback-stop', undefined, { userInitiated: true });
    this.desiredPlaying = false; this.invalidateSelection(); this.cancelPreload(); this.releaseStandby(); this.loadedSong = null;
    this.lastObservedTime = null; this.isSeeking = false; this.realListenCounted = false; this.heard = 0;
    this.update({ currentSong: null, currentSongKey: null, isPlaying: false, isBuffering: false,
      progress: 0, duration: 0, buffered: 0, playedSeconds: 0, resumePosition: 0, resumeOnRestore: false }); this.persist();
  };
  toggleShuffle = () => {
    this.clearDjPlan({ persist: false });
    const mode = ['off', 'shuffle', 'smart'][(['off', 'shuffle', 'smart'].indexOf(this.state.shuffleMode) + 1) % 3];
    let queue = this.state.queue;
    const currentKey = keyOf(queue[this.state.queueIndex]);
    if (mode === 'shuffle' && queue.length) {
      this.originalQueue = [...queue];
      queue = [queue[this.state.queueIndex], ...shuffle(queue.filter((_, i) => i !== this.state.queueIndex))];
    } else if (mode === 'off' && this.originalQueue.length) {
      const byKey = new Map(queue.map(song => [keyOf(song), song]));
      queue = dedupeQueue([...this.originalQueue.filter(song => byKey.has(keyOf(song))).map(song => byKey.get(keyOf(song))), ...queue]);
      this.originalQueue = [];
    }
    this.smartNextKey = null;
    this.update({ shuffleMode: mode, queue, queueIndex: Math.max(0, queue.findIndex(song => keyOf(song) === currentKey)) });
    this.preloadNext(); this.persist();
  };
  toggleRepeat = () => {
    this.clearDjPlan({ persist: false });
    const modes = ['off', 'one', 'all'];
    this.update({ repeatMode: modes[(modes.indexOf(this.state.repeatMode) + 1) % modes.length] });
    this.smartNextKey = null; this.preloadNext(); this.persist();
  };
  changeVolume = value => { this.update({ volume: bounded(value, 1), muted: false }); this.applyVolume(); };
  toggleMute = () => { this.update({ muted: !this.state.muted }); this.applyVolume(); };
  applyVolume() { for (const audio of [this.audio, this.retiring]) audio?.setVolume(this.state.muted ? 0 : this.state.volume); this.persist(); }
  setLoudnessLevelling = enabled => {
    this.update({ loudnessLevelling: Boolean(enabled) });
    this.applyLevel(this.audio, this.state.currentSong);
    if (this.standby) this.applyLevel(this.standby, this.preloadSong);
    this.persist();
  };
  setReverbPreset = preset => {
    this.update({ reverbPreset: preset || 'off' });
    for (const audio of [this.audio, this.standby]) audio?.setReverb?.(this.state.reverbPreset);
    this.persist();
  };
  setCrossfade = value => { this.cancelGapless(); this.finishFade(); this.update({ crossfadeSeconds: bounded(value, 12) }); this.preloadNext(); this.persist(); };
  setDjModeEnabled = enabled => {
    const djModeEnabled = Boolean(enabled);
    if (!djModeEnabled) this.clearDjPlan({ persist: false });
    this.update({ djModeEnabled, djPrediction: null });
    this.preloadNext();
    this.persist();
  };
  setDjVoiceEnabled = enabled => {
    const djVoiceEnabled = Boolean(enabled);
    if (!djVoiceEnabled) this.voice?.cancel?.();
    this.update({ djVoiceEnabled });
    this.persist();
  };
  setDuck(db, seconds = 0) {
    this.audio?.setDuck?.(db, seconds);
    this.retiring?.setDuck?.(db, seconds);
  }
  speakDj(text) {
    if (!this.state.djVoiceEnabled) return Promise.resolve('disabled');
    return this.voice?.speak(text) ?? Promise.resolve('unavailable');
  }
  setDjPrediction = prediction => this.update({ djPrediction: prediction ? { ...prediction } : null });
  clearDjPlan = ({ persist = true } = {}) => {
    if (!this.djPlan && !this.state.djPlan) return;
    this.djPlan = null;
    this.update({ djPlan: null, djPrediction: null });
    this.cancelPreload();
    this.preloadNext();
    if (persist) this.persist();
  };
  planDjTransition = plan => {
    const source = this.state.currentSong;
    const rawCandidate = plan?.candidate;
    const candidatePicker = PICKERS.has(plan?.pickedBy)
      ? plan.pickedBy
      : PICKERS.has(rawCandidate?._pickedBy)
        ? rawCandidate._pickedBy
        : 'dj';
    const isUserPick = candidatePicker === 'user';
    const candidate = rawCandidate && {
      ...cleanSong(rawCandidate),
      _playbackSourceType: isUserPick
        ? (SOURCE_TYPES.has(rawCandidate._playbackSourceType) && rawCandidate._playbackSourceType ? rawCandidate._playbackSourceType : 'queue')
        : 'dj',
      _playbackSourceId: isUserPick
        ? (rawCandidate._playbackSourceId || '')
        : (plan.sourceSongKey || keyOf(this.state.currentSong)),
      _pickedBy: candidatePicker,
    };
    if (!this.state.djModeEnabled || !source || !candidate || keyOf(source) === keyOf(candidate) || !this.desiredPlaying
      || this.state.repeatMode === 'one' || this.state.sleepTimer?.mode === 'track' || !playable(candidate)
      || (plan.sourceSongKey && plan.sourceSongKey !== keyOf(source)) || this.loading || this.transitioning) return false;
    if (this.djPlan?.sourceSongKey === keyOf(source)) return false;
    const currentIndex = this.state.queueIndex;
    const current = this.state.queue[currentIndex];
    if (!current || keyOf(current) !== keyOf(source)) return false;
    const beatSync = Boolean(plan.beatSync) && hasBeatGrid(plan.sourceRhythm) && hasBeatGrid(plan.candidateRhythm);
    const style = plan.style || (beatSync ? 'beat-blend' : 'plain');
    const isCut = style === 'cut';
    const crossfadeSeconds = isCut
      ? Math.max(0.05, Math.min(1, Number(plan.crossfadeSeconds) || 0.06))
      : beatSync
        ? Math.max(2, Math.min(40, Number(plan.crossfadeSeconds) || 4))
        : Math.max(0.05, Math.min(7, Number(plan.crossfadeSeconds) || 4));
    const transitionAtSeconds = Number(plan.transitionAtSeconds);
    if (!Number.isFinite(transitionAtSeconds) || transitionAtSeconds <= this.audio.currentTime || transitionAtSeconds > this.audio.duration - crossfadeSeconds) return false;
    this.cancelPreload();
    this.djPlan = {
      ...plan,
      source,
      candidate,
      sourceSongKey: keyOf(source),
      transitionAtSeconds,
      crossfadeSeconds,
      beatSync,
      style,
      styleReason: plan.styleReason || null,
      mixBars: plan.mixBars,
      tempoRatio: plan.tempoRatio,
      tempoOctave: plan.tempoOctave,
      sourceRhythm: plan.sourceRhythm,
      candidateRhythm: plan.candidateRhythm,
      commentaryText: plan.commentaryText || plan.commentary || null,
    };
    this.update({ djPlan: {
      candidateSongKey: keyOf(candidate), candidateTitle: candidate.track, transitionAtSeconds, crossfadeSeconds, probability: Number(plan.probability || 0), fallback: Boolean(plan.fallback),
      beatSync,
      style,
    } });
    this.preloadNext();
    this.persist();
    return true;
  };
  speakTransitionCommentary(mix) {
    if (this.commentarySpoken) return;
    const text = mix?.commentaryText || mix?.commentary || this.djPlan?.commentaryText || this.djPlan?.commentary;
    if (text) {
      this.commentarySpoken = true;
      try {
        Promise.resolve(this.speakDj(text)).catch(() => {});
      } catch {
        /* catch and ignore */
      }
    }
  }
  setSleepTimer = value => {
    this.clearDjPlan({ persist: false });
    const sleepTimer = value === 'track' ? { mode: 'track' } : Number(value) > 0 ? { mode: 'time', deadline: this.now() + Number(value) * 60000 } : null;
    if (sleepTimer?.mode === 'track') this.cancelGapless();
    this.update({ sleepTimer }); this.checkSleep(); this.persist();
  };
  checkSleep = () => {
    const timer = this.state.sleepTimer;
    if (timer?.mode !== 'time') return false;
    const remaining = Math.max(0, Math.ceil((timer.deadline - this.now()) / 1000));
    if (!remaining) { this.expireSleep(); return true; }
    if (remaining !== this.state.sleepRemaining) this.update({ sleepRemaining: remaining });
    return false;
  };
  expireSleep() {
    this.update({ sleepTimer: null, sleepRemaining: 0 });
    this.pause();
    this.update({ error: '' });
    this.persist();
  }
  setRpm = value => { const rpm = Number(value) === 33 ? 33 : 45; this.audio?.setRpm(rpm); this.update({ rpm }); };
  setPitchModifier = value => { this.followLoop?.stop('finished'); this.followLoop = null; clearInterval(this.pitchGlide); this.pitchGlide = null; const pitchModifier = Math.max(1 - this.state.pitchRange, bounded(value, 1 + this.state.pitchRange, 1)); this.audio?.setPitchModifier(pitchModifier); this.update({ pitchModifier }); };
  setPitchRange = value => { this.update({ pitchRange: Number(value) >= 0.16 ? 0.16 : 0.08 }); this.setPitchModifier(this.state.pitchModifier); };
  beginScratch = resume => { this.finishFade(); this.lastObservedTime = null; this.audio?.beginScratch({ resume }); };
  scratchTo = (seconds, turning) => this.audio?.scratchTo(seconds, turning);
  endScratch = () => { this.audio?.endScratch(); this.lastObservedTime = Math.max(0, Number(this.audio?.currentTime) || 0); };
  /** `gate(songKey, signal)` gives a promise that settles when the needle has reached that song's record. */
  setStartGate = gate => { this.startGate = gate; };
  setNeedleLifted = value => {
    this.finishFade();
    this.audio?.setNeedleLifted(value);
    this.lastObservedTime = value ? null : Math.max(0, Number(this.audio?.currentTime) || 0);
  };
  setEqPreset = preset => { if (!EQ_PRESETS[preset]) return; this.update({ eqPreset: preset, eqGains: [...EQ_PRESETS[preset].gains] }); this.applySettings(this.audio); this.persist(); };
  setBandGain = (index, gain) => { this.audio?.setBandGain(index, gain); this.update({ eqPreset: 'custom', eqGains: this.audio.currentGains }); this.persist(); };
  setEqGains = gains => { this.audio?.setEqGains?.(gains); this.update({ eqPreset: 'custom', eqGains: this.audio?.currentGains || [...gains] }); this.persist(); };
  setEqEnabled = enabled => { this.audio?.setEqEnabled?.(enabled); this.update({ eqEnabled: enabled !== false }); this.persist(); };
  clearError = () => this.update({ error: '' });
  setPlayerError = message => this.update({ error: message || '', isBuffering: false });
  visibilityChanged = hidden => { if (hidden) this.cancelGapless(); this.audio?.handleVisibilityChange(hidden); this.retiring?.handleVisibilityChange(hidden); if (!hidden) this.preloadNext(); this.checkSleep(); this.persist({ flush: true }); };
  dispose = () => {
    this.voice?.cancel?.();
    this.djPlan = null;
    this.recommendationAbort?.abort();
    this.update({ djPlan: null, djPrediction: null });
    this.persist({ flush: true }); this.active = false; this.enabled = false; this.cancelLoad(); this.cancelPreload(); this.finishFade();
    this.followLoop?.stop('finished'); this.followLoop = null;
    if (this.retiring && this.retiring !== this.audio && this.retiring !== this.standby) this.retiring.dispose();
    if (this.pendingAudio && this.pendingAudio !== this.audio && this.pendingAudio !== this.standby) this.pendingAudio.dispose();
    this.retiring = null; this.pendingAudio = null;
    this.audio?.dispose(); this.releaseStandby(); this.audio = null; this.loadedSong = null;
  };
}
