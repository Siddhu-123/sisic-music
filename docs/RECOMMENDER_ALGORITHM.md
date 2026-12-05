# How Sisic picks the next song

Written 2026-12-05 from the code on `feature/embeddinggemma2-recs`, plus the real listening log of 2026-12-04 (the Oru Pere Varalaaru loop). Each claim cites its file. Anything not checked in code or data is marked **(unverified)**.

Contents
1. [What gets recorded](#1-what-gets-recorded)
2. [The four things that choose songs](#2-the-four-things-that-choose-songs)
3. [The taste profile (the memory)](#3-the-taste-profile-the-memory)
4. [Scoring a song: `rankContextualSongs`](#4-scoring-a-song-rankcontextualsongs)
5. [Up Next](#5-up-next)
6. [DJ mode](#6-dj-mode)
7. [Behaviour learning (session steer, affinities)](#7-behaviour-learning)
8. [Case study: the Oru Pere loop, 2026-12-04](#8-case-study-the-oru-pere-loop-2026-12-04)
9. [What can go wrong (full list)](#9-what-can-go-wrong)
10. [Proposed changes, in order](#10-proposed-changes-in-order)

---

## 1. What gets recorded

Every player action creates a **playback event** (`PlaybackController.event`, `src/services/PlaybackController.js` ~line 270).

| Field | Meaning | Note |
|---|---|---|
| `eventType` | `playback-start`, `playback-pause`, `playback-resume`, `playback-seek`, `playback-complete`, `user-skip`, `user-prev`, `dj-transition`, `recommendation-shown`, `queue-replaced`, `playback-stream-error`, … | |
| `songKey`, `track`, `artist` | the song | |
| `positionSeconds`, `durationSeconds` | where in the song | |
| `userInitiated` | `true` only for user-skip, seek, pause/resume | **`false` on every `playback-start`, even one you chose** |
| `sourceType` | `search`, `autoplay`, `mix`, `playlist`, `library`, `queue` | taken from the song's `_playbackSourceType`, **else from the queue's source** (see §9 F2) |
| `sourceId`, `queueId`, `sessionId` | which queue and session | |
| `songKeys` (recommendation-shown only) | the songs that were suggested | |
| `context` | weekday, hour, time bucket (morning/afternoon/evening/night), device, surface | added by `enrichPlaybackEvent` |

Where it is stored:
- **Local IndexedDB** (`SisicMusicDB.playbackEvents`). This is the full log, and all ranking reads it. 530 events on Sid's Chrome on 2026-12-04.
- **Drive** `sisic-playback-log.json` (`GoogleDriveService.js`, `MAX_PLAYBACK_LOGS`). It keeps only the **newest 200 events** and loses `sourceType`/`sourceId`/`songKeys`. It also misses events: on 2026-12-04 it had 11 DJ transitions where the local log had many more. **A new device gets only these 200 thinned events**, so its memory is much weaker.

Other stored memory:
- `songs.playCount`, `songs.lastPlayedAt`: `touchSongPlayed` (`db.js:587`) adds 1 the first time a song plays **in each page load**, at the moment playback starts (`App.jsx` ~1387). A 3-second listen counts as a play.
- Liked songs (`likedSongKeys`).
- The DJ's own short memory, `djHistory.candidateKeys`: the last 6 songs the DJ picked, saved with the queue state in localStorage.

---

## 2. The four things that choose songs

| Picker | When it runs | Code | Pool it looks at |
|---|---|---|---|
| **Up Next** (autoplay) | when fewer than 3 songs are left after the current one | `PlaybackController.fetchRecommendations` → `buildUpNextRecommendations` (`contextualRecommendationService.js:643`) | **the first 80 playable songs of the library, in library order** (see §9 F4) |
| **DJ mode** | every 3 s while a song plays with DJ on | `useAdaptiveDjMode.js` → `rankDjCandidates` + `planNextSet` (`djModeService.js`, `djSetDirector.js`, `djSetPlanner.js`) | the whole streamable library, top 60 by taste |
| **Explore mixes** | Explore screen | `exploreService.js` / `mixEngine.js` | whole library |
| **Infinite radio** | radio queue running low (≤10 left) | `infiniteRadio.js`, `maybeRefillInfiniteRadio` | radio generator, skips songs already in the queue |

**Who wins when two disagree:** the DJ. Its pick is inserted after the current song (`insertAfter`, PlaybackController ~761) and played with a crossfade, whatever Up Next queued. On 2026-12-04, with DJ on, the DJ chose nearly every song. **So in practice the DJ path is "the algorithm" for Sid.**

---

## 3. The taste profile (the memory)

`buildContextualTasteProfile(songs, events)` (`contextualRecommendationService.js:258`). It is rebuilt from the full event log each time a picker runs. Nothing is cached between runs.

### 3.1 Sessions
`sessionizePlaybackEvents`: events are grouped into sessions by `sessionId` (or by a gap of more than 20 minutes). Each song in a session gets a **track record**:

| Event | Effect on the track record |
|---|---|
| `playback-start` | +0.38 positive |
| `playback-resume` | +0.32 positive |
| `playback-complete` | +1 positive |
| `playback-pause` / `stop` | +0.7 / +0.65 if past 65 %, else +0.15 / +0.12 |
| `user-skip` | +1 negative (**how early does not matter here**) |
| `playback-short-ended` | +0.8 positive if past 80 %, else +0.8 negative |
| stream error | +0.5 negative |

**Status:** `played` if positive > negative and positive ≥ 0.35; `skipped` if it has any negative; otherwise `started`.

Note that a start counts as positive. A song the DJ pushed on you that you skipped after 20 s still earned +0.38.

### 3.2 Weighting a session
- **Age:** weight = 2^(−age in days / 30), a 30-day half-life.
- **Context match** (`contextMatchScore`): ×(1 + 0.18 same time bucket + 0.10 same hour + 0.06 same weekday + 0.04 same device + 0.04 same surface). A session from the same evening slot counts up to 1.42×.

### 3.3 What the profile holds
| Part | Built from | Used for |
|---|---|---|
| `vector` (long-term taste) | sum of song vectors × positive weight × session weight, **plus** liked songs (+0.9) and play counts (+min(0.6, 0.2·ln(1+plays))) | "does this song sound like what you like" |
| `interests` (up to 4) | clusters of songs with net positive evidence (positive − 0.5 × negative) | lets you have several tastes, for example Telugu film music and English pop, without blending them |
| `negativeVector` | vectors of skipped songs | "sounds like what you skip" |
| `recentVector` | the **last session's** non-skipped songs, later ones weighted more | "keep the current vibe" |
| `contextVectors` | per time bucket (evening, night, …), shrunk toward long-term taste when there are few sessions | built, but only shown on the Taste Passport (`tastePassportService.js`); **never used to pick songs** |
| `sequenceWeight` | 2^(−hours since last session / 6) | how much "current vibe" counts versus long-term taste |
| `lastPlayedAtByKey` | last time each song was `played` | recency penalty |
| `lastSkippedAtByKey` | last time each song was `skipped` | skip penalty |

**Vectors decide a lot.** Every "sounds like" term needs a song vector, either a Gemma embedding (local) or the metadata heuristic vector. A song with no vector gets **0** for all of them: it can't be liked or disliked by sound, only by its own key. Of the 4,109 songs in `sisic-songs.json`, none carries a vector in that file, so the vectors come only from local Gemma/embedding stores (**unverified how many songs have one**). Only 111 songs (2.7 %) have a BPM.

---

## 4. Scoring a song: `rankContextualSongs`

(`contextualRecommendationService.js:448`)

```
tasteWeight = 0.52 + 0.30 × (1 − sequenceWeight)

score = tasteAffinity     × tasteWeight            // cosine to best-fitting interest (or long-term vector)
      + sequenceAffinity  × 0.30 × sequenceWeight  // cosine to recentVector
      − skipAffinity      × 0.28                   // cosine to negativeVector
      + 0.22  if liked
      + min(0.14, 0.045 × ln(1 + plays))           // popularity, from playCount
      + 0.035–0.05 if never played                 // discovery
      − recencyPenalty                             // 0.26 fading to 0 over 14 days since last *played*
      − skipPenalty                                // 0.30 fading to 0 over 7 days since last *skipped*
      + 0.2 × sessionSteer score                   // only if a steer is passed
```

Then it picks greedily with an **artist penalty** of 0.11 per song already picked by that artist (max 0.2).

How big each term is: cosine terms run −1…1, so taste can add up to about ±0.8. Like +0.22, popularity at most +0.14, recent play −0.26, recent skip −0.30.

**What this memory knows:**
- that you skipped a song (once, last time only), fading over 7 days
- that you played it, fading over 14 days
- what kinds of sound you skip and like, but only for songs with vectors
- the current session's vibe

**What it does not know:**
- how many times you skipped (1 skip = 5 skips)
- how early you skipped (2 s = 2 min)
- whether the song was your choice or the app's
- that it already suggested this song several times today

---

## 5. Up Next

`buildUpNextRecommendations` (`contextualRecommendationService.js:643`):

1. **Exclude** the current song, `recentlyPlayedKeys` (songs played in this page load, from `countedPlaybackRef`, **reset on every reload**), and your manual queue.
2. **Candidate pool:** walk the library in order and take the first 80 playable songs. **The other ~4,000 songs are never considered.**
3. Build the taste profile (§3) in the same vector space as the current song (Gemma if available).
4. Score every candidate with `rankContextualSongs` (§4).
5. If the current song and a candidate both have compatible vectors: `final = 0.55 × similarity to current song + 0.45 × contextual score`. Otherwise `final = contextual score`. A candidate with a vector and one without are therefore on different scales.
6. If Gemma vectors exist: rerank with the **session steer** (§7) at mix 0.25.
7. At most 2 per artist; return 6.
8. Log `recommendation-shown` and append to the queue as `sourceType: 'autoplay'`.

---

## 6. DJ mode

`useAdaptiveDjMode.js`, run every 3 s while playing.

### 6.1 Should the DJ act? (`predictSkipProbability`, `djModeService.js:134`)
It turns past listens into observations (one per play; a play is `skipped` only if a `user-skip` event follows). Then it estimates the chance you skip in the next 18 s from:
- this song's skip rate and its skip rate in this position window (biggest weights, 2.05 and 1.55)
- this artist's skip rate (0.48), this genre's (0.26)
- skips at this hour on this device (0.62)
- −0.32 if fewer than 4 samples, and then the probability is capped at 0.49

If the probability is ≥ **0.62**, the DJ plans a transition. In the 2026-12-04 log nearly every DJ transition happened 4–6 s before the song's end. The transition point is `min(duration − fade, predicted skip point − fade)`, so with no earlier predicted skip it lands at the end. **(Unverified:** why the probability passes 0.62 for almost every song. It is probably the hour/device context skip rate, since Sid skips a lot in the evening.)

### 6.2 What to play? Three routes, in order
1. **Continue the current DJ set** (`nextFromSet`). A set is 3–5 songs planned ahead. If the current song is in the set, play the next one. *Before the 2026-12-04 fix it also returned the set's first song whenever the current song was **not** in the set. That caused the loop (§8). It now does so only for the song the set was planned from (`sourceKey`).*
2. **Plan a new set** (`planNextSet` → `planSet`, beam search, width 8):
   - candidates = `rankDjCandidates` = `rankContextualSongs` over the streamable library (top 60), **excluding only** the current song and `djHistory.candidateKeys` (last 6 DJ picks)
   - each step's gain = 0.7 × pair score + 0.3 × taste − penalties (same artist, tempo jump >8 %, key distance >1, energy jump) + arc term (build-peak-cool energy curve)
   - pair score (`transitionPairScore`) = transition score − 0.5 if no beat sync − 0.5 if keys clash. **Without beat grids nearly every pair scores 0**, so with 2.7 % of songs analysed, **taste alone decides the set**.
   - picks randomly among the top 3 beams (seeded)
3. **Fallback** `chooseDjCandidate`: best "acceptable" transition (tempo within 8 BPM and compatible key), else the recommender's #1. Random among near ties (55 % of the time), preferring songs not in the last 6 DJ picks.

Routes 1 and 2 never look at `predictSkipProbability` for the *incoming* song. The set route skips the near-tie novelty check too.

### 6.3 Doing it
`planDjTransition` preloads the candidate. At the transition point, `insertAfter` puts it into the queue and logs `dj-transition` for the old song, then `playback-start` for the new one. The new song's event inherits the **queue's** `sourceType` (§9 F2).

---

## 7. Behaviour learning

`behaviourLearning.js`. It uses its own outcome weights, separate from §3.1:

| Event | Weight |
|---|---|
| skip before 10 s | −1.0 |
| skip 10–60 s | −0.5 |
| skip after 60 s | −0.15 |
| skip past 80 % | −0.05 |
| complete | +0.5 |
| replay | +1.0 |
| like / unlike | +1.5 / −1.0 |
| **start with `sourceType: 'search'`** | **+0.8** |
| any other start | 0 |

Used by:
- **Session steer** (`createSessionSteer`): a direction vector updated after each event in the current session. Positive outcomes pull toward the song's vector (α 0.25), negative ones push away (β 0.35), and older steps decay by 0.9 each step. Up Next reranks with it (§5 step 6). **The DJ does not use it.**
- **Affinities** (`computeAffinities`, 21-day half-life): Explore and `mixEngine`.
- Pair transition stats and exploration (`mixEngine`).

Written but **not called anywhere** outside tests: `predictSkip`, `registerSkipPredictor`, `queueReplaceSignals`, `buildSkipTrainingRows`. That's a skip model and its training data with nothing wired up.

---

## 8. Case study: the Oru Pere loop, 2026-12-04

From the local log (Sid's Chrome, read-only):

| Time (UTC) | What happened |
|---|---|
| 11:04:55 | DJ planned a set from *A Sky Full of Stars*; first song **Oru Pere Varalaaru** |
| 11:05:01 | Oru Pere starts (`sourceType: search`, inherited from the queue) |
| 11:07:17 | user-skip at 2:16 |
| 11:07:22 | Up Next: *Popular* (autoplay) |
| 11:11:09 | DJ: *Popular* is not in the set → old `nextFromSet` returns the set's first song → **Oru Pere** |
| 11:11:22 | skip at 13 s |
| 11:14:50 | same again after *Speechless* → skip at 21 s |
| 11:19:10 | same again after *Baagundu Po* → skip at 21 s |
| 12:15, 12:21, 12:30 | same pattern in the next session |

Why none of the skips helped:
1. Route 1 (continue the set) never consults the ranking, so skip penalties couldn't apply. **Fixed** (`nextFromSet` + `sourceKey`, with a test).
2. Even through ranking, the skips would barely count: one `lastSkippedAt` regardless of 5 skips, and the 4 skips in one session cap at −1.4 negative.
3. Behaviour learning scored each DJ start as a **search play, +0.8**: 6 × 0.8 = +4.8 against −0.5 × 4 − 0.15 = −2.15. **Net +2.65: it learned you like the song more.**
4. Oru Pere has no BPM/key/energy, and its vector status is unverified. With no vector, "sounds like what you skip" can't reach it either.

---

## 9. What can go wrong

Severity: **H** = causes visibly wrong picks now; **M** = weakens memory; **L** = cleanup.

| # | Sev | Problem | Where | Status |
|---|---|---|---|---|
| F1 | H | DJ restarts a set you left (the loop) | `djSetDirector.nextFromSet` | **fixed 2026-12-04**, not deployed |
| F2 | H | App-started songs inherit the queue's `sourceType`; a DJ pick inside a search queue counts as a **search play (+0.8)** | `PlaybackController.event` sourceType fallback; `planDjTransition` uses `cleanSong(candidate)` with no `_playbackSourceType` | open |
| F3 | H | DJ set route ignores skip prediction, session steer, and the near-tie novelty check | `useAdaptiveDjMode` route 1/2 | open |
| F4 | H | Up Next only considers the **first 80 library songs** in library order | `buildUpNextRecommendations` `candidates.length >= 80` | open |
| F5 | M | Skip memory is one timestamp: no count, no "how early", no streak | `lastSkippedAtByKey`, `skipPenalty` | open |
| F6 | M | A start counts as positive (+0.38) even when the app started it and you skipped | `addEventToTrack` | open |
| F7 | M | `playCount` increments at start, even for a 2 s listen, and feeds popularity and taste | `touchSongPlayed` via `countedPlaybackRef` | open |
| F8 | M | No memory of "I already suggested this today": `recommendation-shown` is logged but never read | — | open |
| F9 | M | Up Next's "don't repeat" list (`countedPlaybackRef`) resets on reload; DJ's is only the last 6 DJ picks | App.jsx, `djHistory` | open |
| F10 | M | Drive log keeps 200 events and drops `sourceType`/`songKeys`/many events, so other devices learn much less | `GoogleDriveService` playback log | open |
| F11 | M | Songs with no vector are invisible to all "sounds like" terms; songs with vectors vs without are scored on different scales in Up Next | §3.3, §5 step 5 | open |
| F12 | M | Only 2.7 % of songs have DJ analysis, so the DJ's "mixability" scoring is mostly 0 and DJ = taste ranking | `transitionPairScore` | needs full-library DJ backfill (already in TODO) |
| F13 | M | Two different event-weight tables (§3.1 vs §7) can disagree about the same song | contextual vs behaviourLearning | open |
| F14 | L | Same song in another language/version (*Oru Pere Varalaaru* / *Oka Paerae Alaraaru*) are separate songs, so a skip of one doesn't touch the other | songKey | open |
| F15 | L | `contextVectors` (time-of-day taste) are built but only displayed (Taste Passport), never used for picking | `rankContextualSongs` | open |
| F16 | L | Skip model code (`predictSkip`, training rows, queue-replace signals) is never called | behaviourLearning.js | open |
| F17 | L | Why the DJ's skip probability passes 0.62 for almost every song is unexplained | §6.1 | needs checking |

---

## 10. Proposed changes, in order

Each change needs a test that replays the real 2026-12-04 log (`scripts/` fixture built from the local export). That test should check two things: Oru Pere stops returning that evening, **and** it can still be picked on a later day.

1. **Label who started each play (F2, F6, F13).** Add `startedBy: 'user' | 'dj' | 'autoplay' | 'radio' | 'continue'` to every `playback-start`. Set it from the action (tap/search → user; DJ insert → dj; Up Next append → autoplay; natural advance → continue). Learning then uses:
   - user choice: strong positive (today's +0.8 search weight, for any user pick)
   - app pick that you listened to past 30 s or completed: positive
   - app pick skipped early: **stronger** negative than a skip of your own pick (you rejected a suggestion)
   - a start by itself: 0
2. **Per-song short-term memory (F5, F8, F9).** One record per song, computed from events: decayed skip score (each skip weighted by how early it came: <10 s ×1, <60 s ×0.6, later ×0.25), half-life ~2 days, plus "times suggested and rejected in the last 24 h". This becomes a cooldown multiplier in `rankContextualSongs`: about 6 h after one early skip, about a day after 3+, and cleared by a full listen, a like, or a play you started. **No bans:** the penalty always fades. The same function feeds Up Next, DJ and radio, so all three remember the same things, and none of it resets on reload.
3. **DJ route uses the memory (F3).** `planNextSet` candidates already come from `rankDjCandidates`. Make sure the set route also drops anything in cooldown, and re-check each set song against the cooldown just before playing it (a set planned 10 minutes ago can be stale).
4. **Up Next pool (F4).** Replace "first 80 in library order" with "top ~300 by the cheap contextual score, then the expensive vector step". This removes the hidden bias toward whatever loaded first.
5. **playCount on real listens (F7).** Count a play at ≥30 s or 50 %, not at start.
6. **Drive log (F10).** Keep `sourceType`/`startedBy`. Compact older events into per-song daily summaries so the Drive file stays small (still one file, per the Drive rule) but other devices get the memory.
7. Later: link language versions (F14), use `contextVectors` (F15), decide whether to wire or delete the unused skip model (F16), investigate the DJ trigger (F17), run the full-library DJ backfill (F12).

Changes 1–3 fix the "it doesn't understand my history" problem. Changes 4–6 make it hold up across the whole library and on every device.
