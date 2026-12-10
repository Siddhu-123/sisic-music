import { useEffect, useRef } from 'react';
import { getSongKey } from '../songIdentity.js';
import { commentaryFor } from '../services/djCommentary.js';
import {
  factsFor,
  nextFromSet,
  planNextSet,
  shouldSpeak,
} from '../services/djSetDirector.js';
import { chooseDjCandidate, planDjMix, rankDjCandidates } from '../services/djModeService.js';

export function useAdaptiveDjMode(player, songs, playbackEvents, likedSongKeys) {
  const latest = useRef(null);
  const djSetRef = useRef(null);
  const playedRef = useRef([]); // { key, artist } of songs DJ mode has worked from, newest last
  const commentaryMemoryRef = useRef({ recent: [] });

  useEffect(() => { latest.current = { player, songs, playbackEvents, likedSongKeys }; });
  useEffect(() => {
    if (!player.djModeEnabled || !player.isPlaying) return undefined;
    let attempted = null;
    const evaluate = () => {
      const state = latest.current;
      const p = state.player;
      if (!p.currentSong || p.djPlan || p.isBuffering || p.repeatMode === 'one' || p.sleepTimer?.mode === 'track') return;
      const positionSeconds = p.progress / 100 * p.duration;
      const fadeSeconds = p.crossfadeSeconds;
      if (!Number.isFinite(positionSeconds) || p.duration - positionSeconds < 1) return;
      const source = state.songs.find(song => song.songKey === p.currentSongKey) || p.currentSong;
      const queued = p.getNextDjSong();
      const songKey = song => song?.songKey || getSongKey(song);
      const attemptKey = JSON.stringify([p.currentSongKey, p.queueRevision, songKey(queued), fadeSeconds]);
      if (attempted === attemptKey) return;
      // Leave time for the longest beat overlap or the opening of a long outro.
      const outro = source.djRhythm?.outroStart;
      const planningWindow = Number.isFinite(outro) ? Math.max(55, Math.min(90, p.duration - outro + 5)) : 55;
      if (positionSeconds < Math.max(0, p.duration - planningWindow)) return;
      attempted = attemptKey;
      try {
        const findSong = key => state.songs.find(song => songKey(song) === key);
        const libraryMatch = queued && findSong(songKey(queued));
        let candidate = libraryMatch?.driveFileId === queued?.driveFileId ? libraryMatch || queued : queued;
        let kind = 'link';
        let fallback = false;

        if (!candidate) {
          const ranked = rankDjCandidates({ source, songs: state.songs, playbackEvents: state.playbackEvents,
            positionSeconds: Math.max(positionSeconds, p.duration - 10), likedSongKeys: state.likedSongKeys,
            history: p.djHistory });
          const nextKey = nextFromSet(djSetRef.current, p.currentSongKey);
          candidate = ranked.find(item => songKey(item.song) === nextKey)?.song;
          if (!candidate) {
            djSetRef.current = planNextSet({ source, ranked, count: 4, rng: Math.random,
              recentArtists: playedRef.current.map(entry => entry.artist) });
            const firstKey = nextFromSet(djSetRef.current, p.currentSongKey);
            candidate = ranked.find(item => songKey(item.song) === firstKey)?.song;
            kind = 'set-intro';
          }
          if (!candidate) {
            candidate = chooseDjCandidate(ranked, { history: p.djHistory })?.song;
            fallback = true;
            kind = null;
          }
        }

        if (!candidate) return;
        const plan = planDjMix({ source, candidate, positionSeconds, duration: p.duration, fadeSeconds,
          history: p.djHistory, schedule: 'track-end' });
        if (plan?.transitionAtSeconds == null) return;
        if (playedRef.current.at(-1)?.key !== p.currentSongKey) playedRef.current = [...playedRef.current, { key: p.currentSongKey, artist: source.artist }].slice(-4);

        let commentaryText = null;
        if (p.djVoiceEnabled && kind) {
          try {
            const speakAllowed = shouldSpeak({
              kind,
              mix: plan,
              outgoing: source,
              incoming: candidate,
              rng: Math.random,
            });
            if (speakAllowed) {
              const historyMap = new Map();
              for (const ev of (state.playbackEvents || [])) {
                if (!ev?.songKey) continue;
                const isPlay = ev.eventType === 'playback-start'; // a finished play is also logged as complete: count starts only
                if (!isPlay) continue;
                const prev = historyMap.get(ev.songKey) || { playCount: 0, lastPlayedAt: null };
                const createdAt = ev.createdAt ? (Date.parse(ev.createdAt) || Number(ev.createdAt)) : null;
                const lastPlayedAt = createdAt && (!prev.lastPlayedAt || createdAt > prev.lastPlayedAt) ? createdAt : prev.lastPlayedAt;
                historyMap.set(ev.songKey, { playCount: prev.playCount + 1, lastPlayedAt });
              }

              const facts = factsFor({
                outgoing: source,
                incoming: candidate,
                set: djSetRef.current,
                mix: plan,
                history: historyMap,
                now: Date.now(),
              });

              const comm = commentaryFor({
                kind,
                facts,
                memory: commentaryMemoryRef.current || { recent: [] },
                rng: Math.random,
              });

              if (comm?.text) {
                commentaryText = comm.text;
                commentaryMemoryRef.current = comm.memory;
              }
            }
          } catch {
            /* never throw from speaking path */
          }
        }

        p.planDjTransition({ ...plan, sourceSongKey: p.currentSongKey, candidate, fallback, trigger: 'track-end',
          sourceRhythm: source.djRhythm, candidateRhythm: candidate.djRhythm, commentaryText });
      } catch (error) {
        console.warn('Adaptive DJ ranking failed:', error);
      }
    };
    evaluate();
    const timer = setInterval(evaluate, 3000);
    return () => clearInterval(timer);
  }, [player.djModeEnabled, player.isPlaying, player.currentSongKey]);
}
