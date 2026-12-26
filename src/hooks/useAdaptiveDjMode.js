import { useEffect, useMemo, useRef } from 'react';
import { cacheDjTransitionScores, getDjTransitionScores } from '../db.js';
import { getSongKey } from '../songIdentity.js';
import { commentaryFor } from '../services/djCommentary.js';
import { explainPick } from '../services/contextualRecommendationService.js';
import { blockedForAppPick, buildListeningMemory, recentlyStartedKeys } from '../services/listeningMemory.js';
import { workKey } from '../services/songIdentity.js';
import {
  factsFor,
  nextFromSet,
  planNextSet,
  shouldSpeak,
} from '../services/djSetDirector.js';
import {
  buildSkipObservations,
  buildDjSessionSteer,
  chooseDjCandidate,
  chooseDjTransitionTime,
  DJ_SKIP_THRESHOLD,
  predictSkipProbability,
  rankDjCandidates,
} from '../services/djModeService.js';

// Below this penalty a song planned into a set is still acceptable (cooldown always blocks).
const SET_MAX_PENALTY = 0.35;

export function useAdaptiveDjMode(player, songs, playbackEvents, likedSongKeys, rankerWeights = null) {
  const { djModeEnabled } = player;
  const observations = useMemo(() => (djModeEnabled ? buildSkipObservations(playbackEvents) : []), [djModeEnabled, playbackEvents]);
  const songByKey = useMemo(() => new Map(songs.map(song => [song.songKey || getSongKey(song), song])), [songs]);
  const latest = useRef(null);
  const djSetRef = useRef(null);
  const playedRef = useRef([]); // { key, artist } of songs DJ mode has worked from, newest last
  const commentaryMemoryRef = useRef({ recent: [] });
  const rankingCache = useRef(null); // keep after the refs above: tests address refs by order

  useEffect(() => { latest.current = { player, songs, playbackEvents, likedSongKeys, observations, rankerWeights, songByKey }; }, [player, songs, playbackEvents, likedSongKeys, observations, rankerWeights, songByKey]);
  useEffect(() => {
    if (!player.djModeEnabled || !player.isPlaying) return undefined;
    let cancelled = false;
    let busy = false;
    const store = player.progressStore;
    let progress = store?.getSnapshot();
    const unsubscribe = store?.subscribe(() => { progress = store.getSnapshot(); });
    let previousInputs = null;
    const evaluate = async () => {
      if (busy || cancelled) return;
      const state = latest.current;
      const p = { ...state.player, ...progress };
      const inputs = [p.currentSongKey, p.queueRevision, p.manualQueue, p.isBuffering, p.repeatMode, p.sleepTimer, p.djPlan,
        p.djHistory, p.crossfadeSeconds, p.djVoiceEnabled, p.progress, p.duration,
        state.songs, state.observations, state.playbackEvents, state.likedSongKeys];
      if (previousInputs && inputs.every((value, index) => Object.is(value, previousInputs[index]))) return;
      previousInputs = inputs;
      if (!p.currentSong || p.djPlan || p.isBuffering || p.repeatMode === 'one' || p.sleepTimer?.mode === 'track') return;
      if (!Number.isFinite(p.duration) || p.duration <= 4) return;
      const positionSeconds = p.progress / 100 * p.duration;
      const fadeSeconds = Math.max(2, Math.min(p.crossfadeSeconds || 4, 7));
      const minElapsed = Math.min(8, Math.max(2, p.duration * 0.2));
      if (positionSeconds < minElapsed || p.duration - positionSeconds <= 1.5) return;
      const source = state.songByKey.get(p.currentSongKey) || p.currentSong;
      const prediction = predictSkipProbability({ song: source, songs: state.songs, songByKey: state.songByKey, observations: state.observations, positionSeconds, durationSeconds: p.duration });
      p.setDjPrediction(prediction);
      // Plan early skip-rescue before a high-confidence predicted skip; otherwise mix seamlessly at the outro/tail.
      const skipPredicted = prediction.probability >= DJ_SKIP_THRESHOLD;
      const effectivePrediction = skipPredicted ? prediction : { ...prediction, predictedSkipAtSeconds: Infinity };
      busy = true;
      try {
        const memoryNow = Date.now();
        const recentKeys = recentlyStartedKeys(state.playbackEvents, { now: memoryNow });
        const cacheInputs = [p.currentSongKey, skipPredicted, state.songs, state.playbackEvents, state.likedSongKeys, state.rankerWeights, p.djHistory, JSON.stringify([...recentKeys])];
        let cachedRanking = rankingCache.current;
        if (!cachedRanking || !cacheInputs.every((value, index) => Object.is(value, cachedRanking.inputs[index]))) {
          // IndexedDB is an optional optimization; unavailable storage must not stop DJ mode.
          const cached = await getDjTransitionScores(p.currentSongKey).catch(() => []);
          if (cancelled) return;
          const transitionAtSeconds = chooseDjTransitionTime(effectivePrediction, p.duration, fadeSeconds, p.djHistory);
          const rankPosition = Number.isFinite(transitionAtSeconds) ? transitionAtSeconds : positionSeconds;
          const listeningMemory = buildListeningMemory(state.playbackEvents, { now: memoryNow });
          const sessionSteer = buildDjSessionSteer(state.playbackEvents, state.songByKey);
          const ranked = rankDjCandidates({ source, songs: state.songs, songByKey: state.songByKey, observations: state.observations,
            sessionSteer, playbackEvents: state.playbackEvents, positionSeconds: rankPosition,
            likedSongKeys: state.likedSongKeys, history: p.djHistory, transitionScores: new Map(cached.map(score => [score.cacheKey, score])),
            rankerWeights: state.rankerWeights, listeningMemory, now: memoryNow });
          cachedRanking = { inputs: cacheInputs, ranked, rankPosition, sessionSteer, listeningMemory, risks: new Map(ranked.map(item => [item.song.songKey || getSongKey(item.song), item.skipRisk])) };
          rankingCache.current = cachedRanking;
        }
        const { ranked, sessionSteer, listeningMemory, risks } = cachedRanking;
        const findSong = key => state.songByKey.get(key);
        const recentWorks = new Set([workKey(source)]);
        for (const key of recentKeys) {
          const song = findSong(key);
          if (song) recentWorks.add(workKey(song));
        }
        if (playedRef.current.at(-1)?.key !== p.currentSongKey) playedRef.current = [...playedRef.current, { key: p.currentSongKey, artist: source.artist }].slice(-4);

        let candidate = null;
        let kind = null;
        let isFallback = false;

        const manualItems = (p.manualQueue || []).filter(item => item?.driveFileId && (item.songKey || getSongKey(item)) !== p.currentSongKey);
        const manualByKey = new Map(manualItems.map(item => [item.songKey || getSongKey(item), item]));
        const upcomingQueue = Array.isArray(p.queue) && p.queue.length
          ? p.queue.slice(p.currentSong ? (Number(p.queueIndex) || 0) + 1 : Math.max(0, Number(p.queueIndex) || 0))
          : [];
        const queuedManual = upcomingQueue.find(item => {
          const key = item?.songKey || getSongKey(item);
          return item?.driveFileId && key && key !== p.currentSongKey && manualByKey.has(key);
        });
        const manualNext = queuedManual
          ? manualByKey.get(queuedManual.songKey || getSongKey(queuedManual))
          : manualItems[0] || null;
        if (manualNext) {
          const manualKey = manualNext.songKey || getSongKey(manualNext);
          const baseSong = findSong(manualKey) || manualNext;
          candidate = {
            ...baseSong,
            _pickedBy: manualNext._pickedBy || 'user',
            ...(manualNext._playbackSourceType ? { _playbackSourceType: manualNext._playbackSourceType } : {}),
            ...(manualNext._playbackSourceId ? { _playbackSourceId: manualNext._playbackSourceId } : {}),
          };
        }

        // A planned set may have been built before the user rejected one of its songs.
        const usableInSet = (key, { allowRecent = false } = {}) => {
          const song = findSong(key);
          // Recently played works are skipped, except in the tiny-library fallback below.
          if (!allowRecent && song && recentWorks.has(workKey(song))) return false;
          // Avoid going back to a song DJ mode has just worked from (the last 4 sources).
          if (!allowRecent && playedRef.current.some(entry => entry.key === key)) return false;
          if (!song || blockedForAppPick(listeningMemory, key, { now: memoryNow, maxPenalty: SET_MAX_PENALTY })) return false;
          if (!risks.has(key)) risks.set(key, predictSkipProbability({ song, songs: state.songs, songByKey: state.songByKey, observations: state.observations }).probability);
          return risks.get(key) < DJ_SKIP_THRESHOLD;
        };
        const eligibleRanked = () => {
          const keyOfItem = item => item.song.songKey || getSongKey(item.song);
          const fresh = ranked.filter(item => usableInSet(keyOfItem(item)));
          // Tiny libraries: going back to a recent source beats stopping the mix.
          return fresh.length ? fresh : ranked.filter(item => usableInSet(keyOfItem(item), { allowRecent: true }));
        };
        let nextKey = !candidate ? nextFromSet(djSetRef.current, p.currentSongKey) : null;
        if (nextKey) {
          const setItem = ranked.find(item => (item.song.songKey || getSongKey(item.song)) === nextKey);
          const betterSteeredPick = sessionSteer.state && setItem && ranked[0]?.score > setItem.score + 0.15;
          if (!usableInSet(nextKey) || betterSteeredPick) { djSetRef.current = null; nextKey = null; }
        }
        if (nextKey) {
          const song = findSong(nextKey);
          if (song && song.driveFileId) {
            candidate = song;
            kind = 'link';
          }
        }

        if (!candidate) {
          const count = 3 + Math.floor(Math.random() * 3);
          const newSet = planNextSet({ source, ranked: eligibleRanked(), count, rng: Math.random, history: { candidateKeys: [...recentKeys] }, recentArtists: playedRef.current.slice(0, -1).map(entry => entry.artist) });
          if (newSet?.keys?.length) {
            djSetRef.current = newSet;
            const firstKey = nextFromSet(newSet, p.currentSongKey);
            if (firstKey && !usableInSet(firstKey)) djSetRef.current = null;
            else if (firstKey) {
              const song = findSong(firstKey);
              if (song && song.driveFileId) {
                candidate = song;
                kind = 'set-intro';
              }
            }
          }
        }

        let choice = null;
        if (!candidate) {
          choice = chooseDjCandidate(eligibleRanked(), { history: { candidateKeys: [...recentKeys] } });
          if (choice) {
            candidate = choice.song;
            isFallback = Boolean(choice.fallback);
            djSetRef.current = null;
            kind = null;
          }
        }

        if (!candidate || cancelled) return;

        // Descriptive only: the queue shows why the DJ chose this song. Scores are untouched.
        if (candidate._pickedBy !== 'user') {
          candidate = { ...candidate, reasons: explainPick({ song: candidate, currentSong: source, events: state.playbackEvents, likedSongKeys: state.likedSongKeys, now: memoryNow,
            transitionOk: Boolean((choice?.transition || ranked.find(item => (item.song?.songKey || getSongKey(item.song)) === (candidate.songKey || getSongKey(candidate)))?.transition)?.acceptable) }) };
        }

        // DJ mode only picks the next song. The handover is a plain crossfade at the very end of the song
        // (the user's crossfade setting, or a near-gapless switch when it is off): no early cuts, beat mixes or echo-outs.
        const endFade = p.crossfadeSeconds > 0 ? Math.min(p.crossfadeSeconds, 7) : 0.05;
        const plan = { beatSync: false, transitionAtSeconds: p.duration - endFade - 0.25, crossfadeSeconds: endFade,
          style: 'plain', styleReason: 'plain crossfade at the end of the song' };
        if (plan.transitionAtSeconds <= positionSeconds) return;

        const current = latest.current.player;
        const currentProgress = current.progressStore?.getSnapshot() || current;
        if (current.currentSongKey !== p.currentSongKey || current.queueRevision !== p.queueRevision
          || Math.abs(currentProgress.progress / 100 * currentProgress.duration - positionSeconds) > 4) return;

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

        p.planDjTransition({ ...plan, sourceSongKey: p.currentSongKey, candidate, probability: prediction.probability,
          ...(candidate._pickedBy ? { pickedBy: candidate._pickedBy } : {}),
          fallback: isFallback, sourceRhythm: source.djRhythm, candidateRhythm: candidate.djRhythm, commentaryText });
        cacheDjTransitionScores(ranked.map(item => item.transition)).catch(() => {});
      } catch (error) {
        console.warn('Adaptive DJ ranking failed:', error);
      } finally { busy = false; }
    };
    evaluate();
    const timer = setInterval(evaluate, 3000);
    return () => { cancelled = true; clearInterval(timer); unsubscribe?.(); };
  }, [player.djModeEnabled, player.isPlaying, player.currentSongKey, player.progressStore]);
}
