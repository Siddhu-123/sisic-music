import { usePackCover } from '../services/covers.js';
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { declarePlaybackAudioSession } from '../services/iosAudio.js';
import { PlaybackController, QUEUE_STORAGE_KEY } from '../services/PlaybackController.js';
import { readGroovePicture } from '../services/groovePictures.js';
import { resolvePlaybackUrl, warmStart } from '../services/playbackSource.js';
import { shouldIgnoreGlobalPlaybackShortcut } from '../services/playbackShortcuts.js';
import {
  buildMediaMetadataInit,
  createMediaSessionReporter,
  registerMediaSessionActions,
} from '../services/playbackMediaSession.js';
import { accountStorage, forAccount } from '../services/accountStore.js';
import { subscribeStorageKey, subscribeTabMessages } from '../services/tabSync.js';

export const ACTIONS = ['loadAndPlay', 'configurePlayback', 'togglePlay', 'play', 'pause', 'seek', 'changeVolume', 'toggleMute', 'setRpm',
  'setPitchModifier', 'setPitchRange', 'beginScratch', 'scratchTo', 'endScratch', 'setNeedleLifted', 'setStartGate', 'clearError',
  'setPlayerError', 'stop', 'playNext', 'playPrev', 'previousIndex', 'enqueueNext', 'addToQueue', 'removeFromQueue', 'reorderQueue', 'clearQueue', 'clearUpcoming',
  'getQueueSnapshot', 'restoreQueueSnapshot',
  'setQueueAndPlay', 'playQueueItem', 'toggleShuffle', 'toggleRepeat', 'setEqPreset', 'setBandGain', 'setEqGains', 'setEqEnabled', 'setCrossfade', 'setLoudnessLevelling', 'setReverbPreset', 'setSleepTimer',
  'setDjModeEnabled', 'setDjVoiceEnabled', 'setDjPrediction', 'planDjTransition', 'clearDjPlan', 'event'];

export function useAudioPlayer() {
  const [controller] = useState(() => {
    return new PlaybackController({ resolveUrl: resolvePlaybackUrl, warmStart, prepareRecord: song => { readGroovePicture(song.driveFileId).catch(() => {}); }, storage: accountStorage() || undefined });
  });
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  const [reportMediaSession] = useState(() => createMediaSessionReporter(navigator.mediaSession));
  useEffect(() => {
    declarePlaybackAudioSession();
    controller.activate();
    const onVisibility = () => controller.visibilityChanged(document.hidden);
    const onPageHide = () => controller.persist({ flush: true });
    const timer = window.setInterval(controller.checkSleep, 1000);
    const unsubStorage = subscribeStorageKey(forAccount(QUEUE_STORAGE_KEY), () => controller.syncFromStorage());
    const unsubTab = subscribeTabMessages(msg => {
      if (msg.type === 'queue-state-updated') controller.syncFromStorage();
    });
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', onPageHide);
    return () => {
      clearInterval(timer);
      unsubStorage();
      unsubTab();
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', onPageHide);
      controller.dispose();
    };
  }, [controller]);

  useEffect(() => {
    const onKeyDown = event => {
      if (shouldIgnoreGlobalPlaybackShortcut(event)) return;
      const key = event.key === ' ' || event.code === 'Space' ? ' ' : event.key;
      const { progress, duration } = controller.progressStore.getSnapshot();
      const action = {
        ' ': controller.togglePlay, MediaPlayPause: controller.togglePlay, MediaStop: controller.stop,
        MediaTrackNext: () => controller.playNext({ reason: 'user-next' }), MediaTrackPrevious: controller.playPrev,
        ArrowRight: () => controller.seek(progress + 5 / (duration || 1) * 100),
        ArrowLeft: () => controller.seek(progress - 5 / (duration || 1) * 100),
        m: controller.toggleMute,
      }[key];
      if (action) { event.preventDefault(); action(); }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [controller]);

  const hasSong = Boolean(state.currentSong);
  const songTitle = state.currentSong?.track || '';
  const songArtist = state.currentSong?.artist || '';
  const songAlbum = state.currentSong?.album || '';
  const packCover = usePackCover(state.currentSong);
  const songCover = packCover || state.currentSong?.coverArtUrl || '';

  useEffect(() => {
    const session = navigator.mediaSession;
    if (!session || !hasSong) return;
    return registerMediaSessionActions(session, controller);
  }, [controller, hasSong]);

  useEffect(() => {
    const session = navigator.mediaSession;
    if (!session || typeof MediaMetadata !== 'function') return;
    session.metadata = hasSong
      ? new MediaMetadata(buildMediaMetadataInit({
        track: songTitle,
        artist: songArtist,
        album: songAlbum,
        coverArtUrl: songCover,
      }))
      : null;
    // Said again when the sound starts: an iPhone forgets what it is told about a song before that.
  }, [hasSong, songTitle, songArtist, songAlbum, songCover, state.isPlaying]);

  useEffect(() => {
    const report = options => reportMediaSession({ ...state, ...controller.progressStore.getSnapshot() }, options);
    const onProgress = () => report();
    // Locking the phone changes which element iOS shows, so send the state again.
    const onVisibility = () => report({ force: true });
    report();
    document.addEventListener('visibilitychange', onVisibility);
    const unsubscribe = controller.progressStore.subscribe(onProgress);
    return () => { document.removeEventListener('visibilitychange', onVisibility); unsubscribe(); };
  }, [controller, state, reportMediaSession]);

  return useMemo(() => ({ ...state, progressStore: controller.progressStore, getPlaybackSnapshot: controller.getSnapshot, audioRef: controller.audioRef, ...Object.fromEntries(ACTIONS.map(name => [name, controller[name]])) }), [controller, state]);
}
