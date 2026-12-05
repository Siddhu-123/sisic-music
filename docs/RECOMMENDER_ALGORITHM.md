# How Sisic picks the next song

Updated 2026-12-05 from the code on branch `wip/docs2` (commit ba5883c). Each claim cites its file and, where useful, a line. The 2026-12-04 listening log is historical and was not re-read for this update. Anything not checked in code is marked **(not verified)**.

Contents
1. [What gets recorded](#1-what-gets-recorded)
2. [The four things that choose songs](#2-the-four-things-that-choose-songs)
3. [The taste profile](#3-the-taste-profile)
4. [Listening memory (short-term)](#4-listening-memory-short-term)
5. [Scoring a song: `rankContextualSongs`](#5-scoring-a-song-rankcontextualsongs)
6. [Up Next](#6-up-next)
7. [DJ mode](#7-dj-mode)
8. [Behaviour learning](#8-behaviour-learning)
9. [Case study: the Oru Pere loop, 2026-12-04 (historical)](#9-case-study-the-oru-pere-loop-2026-12-04-historical)
10. [What can go wrong](#10-what-can-go-wrong)
11. [What the site shows](#11-what-the-site-shows)
12. [Changelog](#12-changelog)

---

## 1. What gets recorded

Every player action creates a **playback event** (`PlaybackController.event`, `src/services/PlaybackController.js` ~line 270).

| Field | Meaning | Note |
|---|---|---|
| `eventType` | `playback-start`, `playback-complete`, `user-skip`, `user-prev`, `dj-transition`, `recommendation-shown`, `queue-replaced`, `playback-stream-error`, … | |
| `songKey`, `track`, `artist` | the song | |
| `positionSeconds`, `durationSeconds` | where in the song | |
| `userInitiated` | `true` for user actions (skip, seek, pause/resume) | `false` on the automatic `playback-start` |
| `sourceType` | `_playbackSourceType` of the song, else the queue's `sourceType` | fallback still open, see F2 |
| `pickedBy` | who chose the song: `user`, `context`, `autoplay`, `dj`, `radio` | `PlaybackController.js` line 19 (`PICKERS`), lines 290–293 |
| `startedBy` | on `playback-start` only: `user-pick`, `restore`, `dj`, `auto-advance`, `user-next`, `error-skip`, `user-prev` | lines 292–293 |
| `sourceId`, `queueId`, `sessionId` | which queue and session | |
| `songKeys` | `recommendation-shown` only: the songs suggested | `App.jsx` ~1629 |

**How `pickedBy` gets set** (`_pickedBy` on the queue item):
- `user`: user-selection queue builders (`PlaybackController.js` ~886, 895, 901, 966, 986) and `playQueueItem` (~1044–1048).
- `context`: playlist rows (~899). This is also the default when a song has no `_pickedBy`.
- `radio`: infinite radio additions (~947).
- `autoplay`: Up Next appends (~1091).
- `dj`: DJ transition candidates (~1168).

Where it is stored:
- **Local IndexedDB** (`SisicMusicDB.playbackEvents`): the full log. Ranking reads it.
- **Drive** `sisic-playback-log.json` (`GoogleDriveService.js` line 46). Writes are batched and serialized by `playbackLogSync.js` (§10 F10). The file holds up to 2000 events (`MAX_PLAYBACK_LOG_EVENTS`, `playbackLogSync.js` line 5), newest first. Events older than that are compacted into `dailySummaries` per UTC day and song. Events are stored with their own fields (`sanitizeEvent`, line 27), so `sourceType` and `pickedBy` are kept on live events. Summaries become synthetic events on read, which have no `pickedBy` or `sourceType`.

Other stored memory:
- `songs.playCount`, `songs.lastPlayedAt`: `touchSongPlayed` (`db.js`). It now runs only on a **real listen** (see §3.4).
- Liked songs (`likedSongKeys`).
- The DJ's short memory, `djHistory.candidateKeys`: the last 6 DJ picks, kept in localStorage with the queue state.

---

## 2. The four things that choose songs

| Picker | When it runs | Code | Pool it looks at |
|---|---|---|---|
| **Up Next** (autoplay) | when fewer than 3 songs are left after the current one (`PlaybackController.js` ~412) | `fetchRecommendations` (~1055) → `buildUpNextRecommendations` (`contextualRecommendationService.js` ~696) | whole library, top 300 by the cheap contextual score (`UP_NEXT_POOL_SIZE`, line 694) |
| **DJ mode** | every 3 s while a song plays with DJ on (`useAdaptiveDjMode.js` line 183) | `rankDjCandidates` + `planNextSet` (`djModeService.js`, `djSetDirector.js`) | streamable library, top 60 by taste |
| **Explore mixes** | Explore screen | `exploreService.js` / `mixEngine.js` | whole library, cached (see below) |

**Explore caching** (`src/services/exploreCache.js`, used by `ExploreView.jsx`): mix results are cached by a WeakMap signature (`cachedSignature`), the last result is kept (`createLastResultCache`), and work is deferred until after paint (`afterPaint`: rAF then setTimeout 0). Repeat visits with the same inputs reuse the result. This is a performance change only; it does not change what is picked.
| **Infinite radio** | radio queue running low | `infiniteRadio.js`, `maybeRefillInfiniteRadio` | radio generator, skips songs already queued |

**Who wins when two disagree:** the DJ. Its pick is inserted after the current song and crossfaded in, whatever Up Next queued (`insertAfter`, `PlaybackController.js` ~761). With DJ on, the DJ does most of the choosing.

---

## 3. The taste profile

`buildContextualTasteProfile(songs, events)` (`contextualRecommendationService.js` line 263). It is rebuilt from the event log on each picker run.

### 3.1 Sessions and track records
Events are grouped into sessions by `sessionId`, or by a gap of more than 20 minutes. Each song in a session gets a track record (`addEventToTrack`, ~lines 120–156):

| Event | Effect |
|---|---|
| `playback-start` by the **app** (`pickedBy` autoplay, dj, radio) | **0** (fixed, F6) |
| `playback-start` by **you** | +0.38 positive |
| `playback-resume` | +0.32 positive |
| `playback-complete` | +1 positive |
| `playback-pause` / stop | +0.7 / +0.65 if past 65 %, else +0.15 / +0.12 |
| `user-skip` | +1 negative, **flat** (how early does not matter here, F5) |
| `playback-short-ended` | +0.8 positive if past 80 %, else +0.8 negative |
| stream error | +0.5 negative |

**Status:** `played` if positive > negative and positive ≥ 0.35; `skipped` if it has any negative; otherwise `started`.

### 3.2 Weighting a session
- **Age:** weight = 2^(−age in days / 30), a 30-day half-life (`recencyHalfLifeDays` default 30).
- **Context match** (`contextMatchScore`): ×(1 + 0.18 same time bucket + 0.10 same hour + 0.06 same weekday + 0.04 same device + 0.04 same surface). A session from the same evening slot counts up to 1.42×.

### 3.3 What the profile holds
| Part | Built from | Used for |
|---|---|---|
| `vector` (long-term taste) | song vectors × positive weight × session weight, **plus** liked songs (+0.9) and play counts (+min(0.6, 0.2·ln(1+plays))) | "sounds like what you like" |
| `interests` (up to 4) | clusters of songs with net positive evidence (positive − 0.5 × negative) | several tastes without blending them |
| `negativeVector` | vectors of skipped songs | "sounds like what you skip" |
| `recentVector` | the last session's non-skipped songs, later ones weighted more | "keep the current vibe" |
| `contextVectors` | per time bucket | used in candidate search and taste affinity for the active time bucket (F15) |
| `sequenceWeight` | 2^(−hours since last session / 6) (`SEQUENCE_HALF_LIFE`) | how much "current vibe" counts |
| `lastPlayedAtByKey` | last time each song was `played` | recency penalty |
| `lastSkippedAtByKey` | last time each song was `skipped` (line 281) | recency penalty (flat, F5) |

**Vectors decide a lot.** Every "sounds like" term needs a song vector, either a Gemma embedding or the metadata heuristic vector. A song with no vector gets 0 on all of them (F11). How many songs have a vector: **not verified**. Only 111 songs (2.7 %) have a BPM, per the earlier audit (**not re-verified**).

### 3.4 Real listens count as plays
`App.jsx` ~1492–1507: a play is counted once it has been heard for `min(30 s, 50 % of the song)` (`REAL_LISTEN_SECONDS`, `REAL_LISTEN_FRACTION` in `listeningMemory.js`). Restarting a song (listened under 2 s) allows a new count. This fixes F7. The old "+1 at start" behaviour is gone.

---

## 4. Listening memory (short-term)

`src/services/listeningMemory.js`, built by `buildListeningMemory(events, { now })` (line 89) from the event log on every picker run. Nothing is stored separately, and it is not reset on reload.

**Constants** (`listeningMemory.js`):

| Constant | Value | Meaning |
|---|---|---|
| `SKIP_HALF_LIFE_MS` | 24 h | each skip's weight halves every 24 h |
| `COOLDOWN_MS` | 6 h | cooldown after an early app-pick skip |
| `COOLDOWN_SKIPS` | 2 | early skips of an app pick needed to start a cooldown |
| `EARLY_APP_SKIP_SECONDS` | 60 | "early" means under 60 s |
| `APP_SKIP_MULTIPLIER` | 1.25 | an app-pick skip counts 25 % more |
| `SKIP_WEIGHT_TIERS` | <10 s ×1.0, <30 s ×0.8, <60 s ×0.6 | by skip position |
| `LATE_SKIP_WEIGHT` | 0.25 | skips after 60 s |
| `NEAR_COMPLETE_RATIO` | 0.8 | a skip past 80 % weighs 0 |
| `PENALTY_SCALE` | 1.5 | penalty = `MAX_PENALTY` × (1 − exp(−score / 1.5)) |
| `MAX_PENALTY` | 0.6 | the largest penalty any song can get |
| `FORGIVENESS` | 0.25 | a completed or liked song's penalty is multiplied by this |
| `FADING_PENALTY_MIN` | 0.05 | below this a penalty is treated as gone |
| `EXPOSURE_HALF_LIFE_MS` | 12 h | unplayed suggestions halve in weight every 12 h |
| `EXPOSURE_WINDOW_MS` | 48 h | only recent suggestions count |
| `EXPOSURE_DEDUPE_MS` | 10 min | repeated suggestions for a song on the same surface count once |
| `EXPOSURE_MAX_PENALTY` | 0.12 | maximum suggestion penalty |
| `EXPOSURE_PENALTY_SCALE` | 1.5 | suggestion penalty = maximum × (1 − exp(−exposure score / 1.5)) |

**Who picked the song** (`resolvePicker`, line 32): uses `pickedBy`; for older events it falls back to `startedBy`, `sourceType`.

**Cooldown rule:** the penalty for a song is built from its skips. An early skip of an **app pick** (`APP_PICKERS`: autoplay, dj, radio) within 6 h, with at least 2 such skips, starts a cooldown. The cooldown runs 6 h from the latest early skip (`until = lastEarly.time + COOLDOWN_MS`). It ends early if a later user pick of the song is recorded (`_lastForgiveSeq`). A later **like** does not end it (code check: the like path does not set `_lastForgiveSeq`).

**Completion** (`isCompletion`, line 48): `playback-complete`, or a `dj-transition` past 80 %. A completion forgives the song (×0.25 penalty).

**Suggestion exposure:** each shown song adds a decaying weight unless the same surface showed it within 10 minutes. A later start, like or completion clears its accumulated exposure. The capped penalty applies only to app picks and never blocks a song.

**Never a ban:** the penalty always fades. `memoryPenalty` (line 169) feeds the ranker. Cooldown only blocks app picks: `blockedForAppPick` (line 186) is used by Up Next (`appPick` default true in `rankContextualSongs`) and by the DJ set route (`maxPenalty` 0.35, `SET_MAX_PENALTY` in `useAdaptiveDjMode.js` line 25).

**Helpers:** `recentlyStartedKeys` (line 174) returns songs started in the last 3 h from the event log. Up Next uses it to exclude recent songs, so a reload does not forget them.

**Explanation text** (`memoryView.js`):
- `describeMemory` (line 25) splits memory into **cooling**, **fading** and **forgiven** lists. The forgiven window is 24 h.
- Reason strings: `skipped N× tonight`, `skipped N× today`, `skipped N× recently (avg X s)`, `cooling down until HH:MM`.
- `recommenderNumbers` lists the constants above for the UI.
- `PICKED_BY_LABELS` maps picker to label: user → "You", context → "Playlist", autoplay → "Up Next", dj → "DJ", radio → "Radio".

---

## 5. Scoring a song: `rankContextualSongs`

(`contextualRecommendationService.js` line 447)

```
contextShare = 0.25 × bucketSessions / (bucketSessions + 6)
tasteAffinity = (1 − contextShare) × baseTaste + contextShare × contextFit
tasteWeight = 0.52 + 0.30 × (1 − sequenceWeight)

score = tasteAffinity     × tasteWeight            // cosine to best-fitting interest (or long-term vector)
      + sequenceAffinity  × 0.30 × sequenceWeight  // cosine to recentVector
      − skipAffinity      × 0.28                   // cosine to negativeVector
      + 0.22  if liked
      + min(0.14, 0.045 × ln(1 + plays))           // popularity, from playCount
      + 0.035 (0.05 with no signal) if never played // discovery
      − recencyPenalty                             // 0.26 fading to 0 over 14 days since last played
      − memoryPenalty                              // listening memory (§4), all picks
      − exposurePenalty                            // unplayed suggestions (§4), app picks only
      + 0.2 × sessionSteer score                   // only if a steer is passed
```

- The old flat 7-day skip penalty (0.30) is gone. Skips now enter through `memoryPenalty` (§4).
- Cooldown exclusion applies only to app picks (`appPick` default true).
- The bucket vector is itself shrunk toward long-term taste. It is also a Stage 1 candidate-search query (weight 0.55). Personal-ranker training and evaluation use the same feature with a five-session prior.
- Selection keeps one version per work, and app picks exclude works started in the last 3 hours when their songs are available to the ranker.
- Selection is greedy with an artist penalty of 0.11 per song already picked by that artist (max 0.2), using per-artist sorted queues.

Scale: cosine terms run −1…1, so taste can add up to about ±0.8. Like +0.22, popularity at most +0.14, recent play −0.26, memory penalty up to −0.6.

**What the scorer knows:** the track record (§3.1), the current session's vibe, liked songs, play counts, and listening memory (§4).

**What it does not know:** whether a skip came from a song you picked or the app's pick (only the memory does), and that a song was shown to you (F8).

`explainPick` (line 662) gives the reason shown to you: "similar to X", "mixes smoothly from X", "fits your <bucket> taste", "new to you", "a song you liked", "fits your recent listening".

---

## 6. Up Next

`buildUpNextRecommendations` (`contextualRecommendationService.js` ~696):

1. **Exclude** the current song, songs started in the last 3 h (`recentlyStartedKeys`, from the event log, plus the in-page `recentlyPlayedKeys`), and your manual queue. Versions of the current song and recently started songs are also excluded.
2. **Candidate pool:** the whole library, scored with the cheap contextual score, top 300 (`UP_NEXT_POOL_SIZE`, line 694). This replaces the old "first 80 in library order" (F4, fixed).
3. Build the taste profile (§3) in the same vector space as the current song.
4. Score the pool with `rankContextualSongs` (§5), `limit` 300.
5. If the current song and a candidate have compatible vectors: `final = 0.55 × similarity to current song + 0.45 × contextual score`. Otherwise `final = contextual score`.
6. If Gemma vectors exist: rerank with the session steer (§8) at mix 0.25.
7. At most 2 per artist; return the limit. `App.jsx` (~1458) asks for 6.
8. Log `recommendation-shown` (`App.jsx` ~1629) and append to the queue as `sourceType: 'autoplay'`, `_pickedBy: 'autoplay'` (`PlaybackController.js` ~1091).

Step 5 still mixes two scales: songs with vectors and songs without (F11).

---

## 7. DJ mode

`useAdaptiveDjMode.js` evaluates every 3 s. Candidate ranking, session steer and candidate risks are cached per source song and invalidated when their inputs change.

### 7.1 Should the DJ act? (`predictSkipProbability`, `djModeService.js`)
For the next 18 s window, count eligible track listens `n` and user skips `k`. Estimate the background window rate from other tracks as `(background skips + 0.5) / (background listens + 2.5)`, then estimate the track risk as `(k + background rate) / (n + 1)`. This uses one background prior observation; the track's own listens do not enter that prior. Fewer than four eligible track listens cap the result at 0.49. DJ transitions before 80% are censored; transitions at or after 80% count as completions. Seeks are excluded.

The previous sigmoid combined overlapping track, artist, genre and context rates as if they were independent evidence. The repeated contribution could inflate the result; a sigmoid alone does not calibrate those weights. The replacement is a smoothed empirical window rate, not a model validated against held-out listening data. At probability ≥ `DJ_SKIP_THRESHOLD` (0.62), the DJ plans an early transition; otherwise it uses the outro.

### 7.2 What to play? Three routes, in order
1. **Continue the current DJ set** (`nextFromSet`, `djSetDirector.js` lines 246–256). A set is 3–5 songs planned ahead. If the current song is in the set, play the next one. If it is not, the set's first song is returned only when the current song is the set's `sourceKey` (fixes F1). A set is dropped when its next song fails `usableInSet` (`blockedForAppPick`, `useAdaptiveDjMode.js` line 71).
2. **Plan a new set** (`planNextSet` → `planSet`, beam width 8):
   - candidates = `rankDjCandidates` (`djModeService.js`): `rankContextualSongs` over driveFileId songs, top 60, excluding the current song and `djHistory.candidateKeys` (last 6 DJ picks). Score = taste + 0.34 × transition score.
   - each step's gain = 0.7 × pair score + 0.3 × taste − penalties (same artist, tempo jump over 8 %, key distance over 1, energy jump) + an arc term (build–peak–cool).
   - pair score (`transitionPairScore`) = transition score − 0.5 without beat sync − 0.5 on a key clash. Without beat grids almost every pair scores 0, so taste decides the set (F12).
   - picks randomly among the top 3 beams (seeded).
3. **Fallback** `chooseDjCandidate`: best acceptable transition (tempo within 8 BPM, compatible key), else the recommender's #1. Random among near ties (`DJ_NEAR_TIE_DELTA` 0.055, 55 % of the time, `DJ_RANDOMIZATION_BUDGET`), preferring songs not in the last 6 DJ picks.

Routes 1 and 2 reject incoming songs at or above the skip threshold and songs in listening-memory cooldown. Candidate ranking builds a session steer from current-session outcomes in metadata-vector space and blends it at 25%, as Up Next does. A continued set is dropped when a steered alternative ranks substantially higher. Set planning still does not use the fallback near-tie novelty check (F3).

### 7.3 Doing it
`planDjTransition` (`PlaybackController.js` ~1168) preloads the candidate and tags it `_playbackSourceType: 'dj'`, `_pickedBy: 'dj'`. At the transition point, `insertAfter` puts it in the queue and logs `dj-transition` for the old song, then `playback-start` for the new one with `pickedBy: 'dj'`.

---

## 8. Behaviour learning

`behaviourLearning.js`. Its weights (`WEIGHTS`, line 6) feed the session steer and affinities.

| Event | Weight |
|---|---|
| skip before 10 s | −1.0 (`earlySkip`) |
| skip 10–60 s | −0.5 (`skip`) |
| skip after 60 s | −0.15 (`lateSkip`) |
| skip past 80 % | −0.05 (`nearCompleteSkip`) |
| complete | +0.5 |
| replay | +1.0 |
| like / unlike | +1.5 / −1.0 |
| `dj-transition` past 80 % | +0.5 |
| start by **you** (`pickedBy` user) | +0.8 |
| start by the app | 0 (fixed, F2 for learning) |

Each skip weight is multiplied by 1.25 when the song was an app pick (`APP_PICKERS`).

Used by:
- **Session steer** (`createSessionSteer`, used at `contextualRecommendationService.js` ~753): a direction vector per session. Positive outcomes pull toward the song (α 0.25), negative push away (β 0.35), older steps decay by 0.9. Up Next and DJ candidate ranking use it (§6 step 6 and §7.2).
- **Affinities** (`computeAffinities`, 21-day half-life): Explore and `mixEngine`.
- Pair transition stats and exploration (`mixEngine`).

**Two weight tables (F13):** the track record in §3.1 and `outcomeWeight` here weigh the same events differently (for example a flat −1 skip versus position-based skips). Both are still used. **Partly fixed:** the app-pick start is now 0 in both.

**Skip model wiring:** `personalRanker.js` builds training rows and registers a fitted predictor; contextual recommendations call `predictSkip`. `queueReplaceSignals` has no production caller. The DJ uses its window-based predictor instead of adding the separate model to its score (F16).

---

## 9. Case study: the Oru Pere loop, 2026-12-04 (historical)

**Historical.** This comes from the local log on 2026-12-04. It was **not re-read** for this update, so the timings are as first recorded (**not re-verified**).

| Time (UTC) | What happened |
|---|---|
| 11:04:55 | DJ planned a set from *A Sky Full of Stars*; first song **Oru Pere Varalaaru** |
| 11:05:01 | Oru Pere starts (`sourceType: search`, inherited from the queue) |
| 11:07:17 | user-skip at 2:16 |
| 11:07:22 | Up Next: *Popular* (autoplay) |
| 11:11:09 | DJ: *Popular* is not in the set, so the old `nextFromSet` returned the set's first song → **Oru Pere** |
| 11:11:22, 11:14:50, 11:19:10 | same pattern, skips at 13–21 s |

Why it kept happening, and what changed:
1. `nextFromSet` never consulted the ranking. **Fixed** (route 1 only returns the set for its `sourceKey`, with a test).
2. Skips barely counted. **Fixed in the memory**: early skips of app picks now start a cooldown (§4). The taste track record still uses a flat skip (F5).
3. Behaviour learning scored each DJ start as a search play, +0.8. **Fixed for learning**: only user picks get +0.8 now (§8). The Oru Pere DJ starts would now be 0.
4. Oru Pere has no BPM/key/energy, and whether it has a vector is **not verified**.

---

## 10. What can go wrong

Severity: **H** = visibly wrong picks now; **M** = weakens memory; **L** = cleanup. Status: **Fixed** (with where), **Partly fixed**, **Still open**.

| # | Sev | Problem | Status | Where / note |
|---|---|---|---|---|
| F1 | H | DJ restarts a set you left (the loop) | **Fixed** | `djSetDirector.js` `nextFromSet` 246–256, `sourceKey` |
| F2 | H | App-started songs inherit the queue's `sourceType`, so a DJ pick could count as a search play | **Partly fixed** | DJ and autoplay picks now carry their own `_playbackSourceType` (`PlaybackController.js` 947, 1091, 1168). The queue-source fallback remains at `PlaybackController.js` 290. Learning now gives +0.8 only to `pickedBy` user (`behaviourLearning.js` 30+) |
| F3 | H | DJ set route ignores skip prediction, session steer, near-tie novelty | **Partly fixed** | Set routes filter skip risk and cooldown and use session steer; set planning still lacks the fallback near-tie novelty check (§7.2) |
| F4 | H | Up Next only considers the first 80 library songs | **Fixed** | `contextualRecommendationService.js` 694, 809 (top 300 by cheap score) |
| F5 | M | Skip memory is one timestamp: no count, no how-early | **Partly fixed** | Memory counts skips and position (`listeningMemory.js`, §4). The taste track record and `lastSkippedAtByKey` (line 281) still use a flat −1 and a timestamp |
| F6 | M | A start counts as positive even when the app started it | **Fixed** | `addEventToTrack` gives app starts 0 (`contextualRecommendationService.js` ~120–156) |
| F7 | M | `playCount` increments at start, even for a 2 s listen | **Fixed** | `App.jsx` ~1492–1507, real listen only (`REAL_LISTEN_SECONDS` 30 s or 50 %) |
| F8 | M | No memory of "already suggested today" | **Fixed** | Listening memory reads shown events and applies a decaying, capped penalty to app picks (§4–5). |
| F9 | M | "Don't repeat" list resets on reload | **Partly fixed** | Up Next uses the event log, 3 h (`recentlyStartedKeys`, `listeningMemory.js` 174). `countedPlaybackRef` (`App.jsx` 512) is still in-memory. DJ history is still the last 6 picks |
| F10 | M | Drive log loses events and fields, so other devices learn less | **Partly fixed** | Batched and serialized writer (`playbackLogSync.js`); schema v2; cap 2000 (was 200); old events compacted into `dailySummaries`. Summary-derived synthetic events lack `pickedBy` and `sourceType`. Whether new devices learn enough is **not verified** |
| F11 | M | Songs with no vector are invisible to "sounds like" terms; Up Next mixes two scales | **Still open** | §3.3, §6 step 5 |
| F12 | M | Only 2.7 % of songs have DJ analysis, so DJ "mixability" is mostly 0 | **Still open** | `transitionPairScore`. Full-library backfill: **not verified** whether run |
| F13 | M | Two weight tables can disagree about the same event | **Partly fixed** | The app-pick start is 0 in both (§8). The track record and `outcomeWeight` still differ for skips |
| F14 | L | Same song in another language or version counts as separate songs | **Partly fixed** | Selection uses `workKey` in contextual ranking, Up Next and finite Explore mixes. DJ set director and infinite mixes are not covered; different primary artists remain separate. Storage still uses `songKey`. |
| F15 | L | `contextVectors` are built but only shown, never used for picking | **Fixed (already used)** | Active bucket affects taste affinity and Stage 1 candidate search; personal ranker uses it in training and evaluation (§5). |
| F16 | L | Skip model code is never called | **Partly fixed** | The personal ranker trains and registers it and contextual ranking calls it; `queueReplaceSignals` remains unused (§8). DJ uses its own window predictor |
| F17 | L | DJ skip probability is inflated by overlapping weighted rates | **Fixed** | Smoothed window rate with a background prior and sparse-track cap (§7.1); held-out calibration remains unverified |
| F18 | M | The DJ logs `dj-transition` (not `playback-complete`) when it fades out near the end, so songs got no completion credit | **Fixed** | `isCompletion` in `listeningMemory.js`: `dj-transition` at ≥ 80 % counts as a completion in memory, `outcomeWeight` and `addEventToTrack` |

---

## 11. What the site shows

- **Queue provenance chip.** `QueuePanel.jsx` line 108: `const picker = song._pickedBy || 'context'`. The label comes from `PICKED_BY_LABELS` (`memoryView.js`). Why: the chip shows who put the song in the queue, so you can tell your picks from Up Next, DJ and radio.
- **Taste Profile → "Listening memory"** (`TasteProfileModal.jsx` lines 290–304). Section subtitle: "What autoplay is resting and why. Songs you tap always play." It lists cooling songs, or "Nothing is resting." It also lists fading and forgiven songs (`describeMemory`).
- **Taste Profile → "How picks are made"** (`TasteProfileModal.jsx` line 338, a `<details>` element). Shows the constants from `recommenderNumbers` (§4).
- **Song info resting note** (`SongInfoPanel.jsx` lines 14–20, rendered line 71). Shown when the song is in cooldown: "Resting from autoplay until HH:MM — skipped N× …. Tapping it still plays." Not shown when there is no active cooldown.

---

## 12. Changelog

- **2026-12-06.** Replaced the DJ skip heuristic with a smoothed window estimate; applied incoming skip risk and session steer to set routes; cached DJ ranking; corrected the skip-model wiring description (F3, F16, F17).

- **2026-12-06.** Added selection-time work identity and version filtering (F14); corrected time-bucket vector usage (F15).

- **2026-12-06.** Added decaying suggestion exposure memory, surface deduplication, app-pick scoring and explanations (F8).

- **2026-12-05.** Rewrote for the listening-memory pipeline: `listeningMemory.js` and `memoryView.js`; provenance (`pickedBy`, `startedBy`); `outcomeWeight` gating on user picks; `contextualRecommendationService.js` (Up Next pool 300, memory penalty, app-start track record); DJ `usableInSet` and set-route changes; Drive log batching and compaction (`playbackLogSync.js`); real-listen `playCount`; Explore caching (`exploreCache.js`). F-table re-checked against code. Added "What the site shows". Historical case study kept and marked. Branch `wip/docs2`, commit ba5883c base.
