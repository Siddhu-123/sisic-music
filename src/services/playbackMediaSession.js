/**
 * Manages navigator.mediaSession registration and state updates so lock-screen
 * and hardware remote controls stay active across song-to-song transitions.
 */

import { isIOSDevice } from './iosAudio.js';

export function registerMediaSessionActions(session, controller, { ios = isIOSDevice() } = {}) {
  if (!session || !controller) return () => {};
  const seekSeconds = seconds => {
    const duration = controller.audio?.duration;
    if (!Number.isFinite(duration) || duration <= 0 || !Number.isFinite(seconds)) return;
    controller.seek((seconds / duration) * 100);
  };
  const actions = {
    play: controller.play,
    // Tagged so a lock-screen/system pause is logged as such, not as a tap in the app.
    pause: () => controller.pause({ source: 'media-session' }),
    stop: controller.stop,
    previoustrack: controller.playPrev,
    nexttrack: () => controller.playNext({ reason: 'user-media-session' }),
    seekto: details => {
      if (Number.isFinite(details?.seekTime)) seekSeconds(details.seekTime);
    },
    seekbackward: details => seekSeconds((controller.audio?.currentTime || 0) - (details?.seekOffset || 10)),
    seekforward: details => seekSeconds((controller.audio?.currentTime || 0) + (details?.seekOffset || 10)),
  };
  // The iPhone lock screen has room for one pair beside Play: given these, it shows 10-second jumps instead of previous and next.
  if (ios) { delete actions.seekbackward; delete actions.seekforward; }
  // Browsers support different action subsets. One unsupported action must not block the others.
  for (const [name, handler] of Object.entries(actions)) {
    try { session.setActionHandler(name, handler); } catch { /* unsupported action */ }
  }
  return () => {
    for (const name of Object.keys(actions)) {
      try { session.setActionHandler(name, null); } catch { /* unsupported action */ }
    }
    session.metadata = null;
    session.playbackState = 'none';
  };
}

export function buildMediaMetadataInit(song) {
  if (!song) return null;
  return {
    title: song.track || 'Unknown track',
    artist: song.artist || 'Unknown artist',
    album: song.album || 'Sisic Music',
    artwork: song.coverArtUrl ? [{ src: song.coverArtUrl }] : [],
  };
}

export function computeMediaPositionState({ duration, progress, rpm, pitchModifier } = {}) {
  const safeDuration = Number(duration);
  if (!Number.isFinite(safeDuration) || safeDuration <= 0) return undefined;
  const rawPosition = ((Number(progress) || 0) / 100) * safeDuration;
  const position = Math.max(0, Math.min(safeDuration, rawPosition));
  const rawRate = ((Number(rpm) || 45) / 45) * (Number(pitchModifier) || 1);
  const playbackRate = Number.isFinite(rawRate) && rawRate > 0 ? Math.max(0.0625, rawRate) : 1;
  return { duration: safeDuration, position, playbackRate };
}

function mediaPlaybackState(state) {
  if (!state.currentSong) return 'none';
  return state.isPlaying || state.isPlayRequested ? 'playing' : 'paused';
}

export function syncMediaSessionState(session, state = {}) {
  if (!session) return;
  const hasSong = Boolean(state.currentSong);
  session.playbackState = mediaPlaybackState(state);
  try {
    session.setPositionState?.(hasSong ? computeMediaPositionState(state) : undefined);
  } catch { /* position reporting is optional */ }
}

const POSITION_DRIFT_SECONDS = 1;

// The system moves the lock-screen bar by itself while a song plays, and each report puts the bar back
// under the finger dragging it. So report only what the system cannot work out: play, pause, another
// song, length or speed, and a position that is off by more than a second (a jump or a stall).
export function createMediaSessionReporter(session, now = Date.now) {
  let last = null;
  return (state, { force = false } = {}) => {
    if (!session) return;
    const position = computeMediaPositionState(state);
    const playing = mediaPlaybackState(state) === 'playing';
    const at = now();
    const expected = last?.position
      ? last.position.position + (playing ? (at - last.at) / 1000 * last.position.playbackRate : 0)
      : 0;
    if (!force && last && session.playbackState === mediaPlaybackState(state) && last.songKey === state.currentSongKey
      && last.position?.duration === position?.duration && last.position?.playbackRate === position?.playbackRate
      && Math.abs((position?.position || 0) - expected) <= POSITION_DRIFT_SECONDS) return;
    last = { at, position, songKey: state.currentSongKey };
    syncMediaSessionState(session, state);
  };
}
