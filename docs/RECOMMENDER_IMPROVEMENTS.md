# Recommender Algorithm — Improvement Spec (AI Handoff)

Living specification of actionable improvements identified while reviewing `docs/RECOMMENDER_ALGORITHM.md` against the codebase. Each item includes exact file paths, root cause, target design, and verification checks so an implementation agent can pick it up directly.

Reference doc: `docs/RECOMMENDER_ALGORITHM.md`

---

## 1. Google Drive Playback Log Sync (Cap, Concurrency Race, Stripped Fields, Compaction)

**Related findings:** F10 (and `RECOMMENDER_ALGORITHM.md` §1, §10 item 6)

### Root causes verified in code
1. **Arbitrary 200-event cap:** `GoogleDriveService.js:47` sets `MAX_PLAYBACK_LOGS = 200` and slices at line `1363`. Local IndexedDB (`src/db.js:660-665`, `recordPlaybackEvent`) has no cap, so only synced devices lose history.
2. **Whole-file rewrite + concurrency overwrite race:** Every playback event in `src/App.jsx:1411` calls `driveService.appendPlaybackLog(DRIVE_FOLDER_ID, event)` → `mutateJsonIndex` (`GoogleDriveService.js:754-762`), which downloads `sisic-playback-log.json`, prepends 1 event, and uploads the entire JSON file. Because `App.jsx:1422` uses `pending.forEach(item => syncPlaybackEvent(item)...)` with no serialization or batching, back-to-back events (e.g., `user-skip` + `playback-start`, or `dj-transition` + `playback-start`) concurrently read the same stale JSON and overwrite each other—explaining missing DJ transitions in Drive.
3. **Dropped fields:** `appendPlaybackLog` (`GoogleDriveService.js:1340-1360`) manually whitelists fields and omits `sourceType`, `sourceId`, `startedBy` (once added), and `songKeys`.

### Target changes
1. **Preserve full event schema on Drive:** Include `sourceType`, `sourceId`, `startedBy`, `queueId`, and `songKeys` in the serialized Drive log entry in `GoogleDriveService.js` (`appendPlaybackLog` / batch writer).
2. **Batch & serialize Drive writes (eliminate race):**
   - Replace per-event concurrent `appendPlaybackLog` calls from `App.jsx:1422` with a serialized, debounced/batched flush (e.g., flush buffered events every few seconds, on visibilitychange/pagehide, or when batch size reaches N, using a single in-flight promise/mutex so two `mutateJsonIndex` calls never overlap).
   - Add `appendPlaybackLogs(folderId, newEvents)` in `GoogleDriveService.js` that merges a batch by `id` in a single read-modify-write.
   - Keep IndexedDB outbox retry on failure so offline/failed batches are not lost.
3. **Raise the raw event cap + compact older history in the same Drive file:**
   - Increase raw event retention in `sisic-playback-log.json` (e.g., `MAX_PLAYBACK_LOGS = 2000` — ~600 KB–1 MB, well within single-file Drive limits once writes are batched).
   - When raw events exceed the cap, compact evicted older events into a `dailySummaries` section inside the **same** `sisic-playback-log.json` file (preserving the single-file Drive rule): per-day, per-`songKey` aggregates (`plays`, `completes`, `earlySkips`, `lateSkips`, `userStarts`, `appStarts`, `lastPlayedAt`, `lastSkippedAt`).
   - Update `readPlaybackLog` / profile builders to consume both raw `events` and `dailySummaries` so new devices reconstruct long-term taste and skip memory accurately.

### Verification checks
- Unit test in `src/services/GoogleDriveService.test.js`:
  - Concurrent/batched appends of 10+ events in quick succession preserve **all** event IDs with zero lost writes.
  - `sourceType`, `sourceId`, `startedBy`, and `songKeys` survive round-trip write → read.
  - Exceeding the raw event cap compacts evicted events into `dailySummaries` without dropping counts or timestamps.

---

## 2. Listening History Schema & Richer Signal Extraction (What to Log & Derive)

### A. What Sisic currently stores per event
From `PlaybackController.js:283-290` and `enrichPlaybackEvent` (`contextualRecommendationService.js:545-573`):
- **Identity:** `id`, `createdAt`, `eventType` (`playback-start`, `pause`, `resume`, `seek`, `complete`, `replay`, `user-skip`, `user-prev`, `dj-transition`, `recommendation-shown`, `queue-replaced`, `playback-short-ended`, `playback-stream-error`)
- **Track:** `songKey`, `artist`, `track`, `driveFileId`
- **Playback position:** `positionSeconds`, `durationSeconds`, `secondsPlayed`
- **Attribution / Queue:** `userInitiated` (currently always `false` on `playback-start`), `expectedFullPlay`, `sourceType` (`search`, `autoplay`, `mix`, `playlist`, `library`, `queue` — falls back to queue's source), `sourceId`, `sourceSurface`, `queueId`, `sessionId`, `skipReason`, `songKeys` (impressions only)
- **Context:** `context` (weekday, hour, time bucket: morning/afternoon/evening/night, device, surface)

### B. What major streaming platforms (Spotify / YouTube Music / Apple Music) extract
1. **True engagement & completion curve (not binary play/skip):**
   - Exact **listen ratio** (`secondsPlayed / durationSeconds`), **wall-clock dwell time** (accounting for seeks/pauses), and **skip latency** (<3s instant reject, <30s reject, 30–80% bored/mid-skip, >80% effective complete).
   - **Micro-behaviors:** seek-back (rewinding a favorite hook/drop = strong positive), seek-forward (impatience), repeat/loop count, immediate `user-prev` to replay, queue-add / play-next / playlist-add, and queue-removal.
2. **Attribution & intent (who chose it, and what beat what):**
   - Clear split between **lean-in** (user searched, tapped, or queued) vs. **lean-back** (autoplay, DJ, radio).
   - **Impression-to-action rate (CTR / skip-on-sight):** how often a track was shown in Up Next / Explore vs. tapped, ignored, or skipped when reached.
3. **Sequential & session transitions (co-listening / "what goes with what"):**
   - Track-to-track and artist-to-artist transition pairs that survive without a skip (Markov / session embeddings).
   - **Session trajectory:** opening energy vs. mid-session peak vs. wind-down, session length, and mood/language switches within a session.
4. **Temporal & contextual habits:**
   - Time-of-day & weekday vs. weekend profiles (e.g., focus/chill mornings vs. high-energy evenings), device/surface habits (desktop vs. mobile/car).
   - **Obsession vs. evergreen vs. burnout:** heavy burst listening (recency spike) vs. steady long-term favorites vs. overplayed fatigue (rising skip rate on a previously loved song).
5. **Audio / content affinity:**
   - Language/region clusters, tempo/BPM & energy tolerance by time-of-day, familiarity vs. discovery ratio (how much novelty you tolerate before skipping).

### C. Possible routes & extensions for Sisic (to evaluate & implement)
1. **Richer event fields (low cost, high leverage):**
   - Add `startedBy: 'user' | 'dj' | 'autoplay' | 'radio' | 'continue'` (fixes F2/F6).
   - Log **true active listen seconds** (`activeListenSeconds`, excluding paused time and skipped-over seek jumps) + `listenRatio` on every track end (`complete`, `user-skip`, `dj-transition`, `user-prev`).
   - Log **seek direction & magnitude** (`seekFromSeconds`, `seekToSeconds`, `seekDirection: 'back' | 'forward'`) so rewinds act as strong positive signals.
   - Log **queue & curation actions**: `queue-add-next`, `queue-remove`, `playlist-add`, `like`/`unlike` as first-class events in the same log.
   - Log **previous track key** (`fromSongKey`) on `playback-start` / `dj-transition` to make pair-transition learning trivial without re-stitching sessions.
   - Optional context tags if available in browser: `playbackRate`, `volumeBucket` (muted/low/normal/high), `isOnline`, `outputType` (if exposed).
2. **Derived "How I Listen" / Taste Analytics layer (can compute from existing + new logs):**
   - Per-song **engagement profile**: completion rate, median skip point, user-start vs. app-start ratio, burnout detector (recent skip rate > historical).
   - **Session & transition graph**: successful A→B pairs (no skip) to boost DJ/Up Next transitions even for the 97.3% of songs lacking BPM analysis.
   - **Time-of-day & language/cluster habits**: wire existing `contextVectors` (F15) into scoring and expose a richer "How I Listen" breakdown (peak hours, skip patience, discovery tolerance, obsession vs. evergreen tracks).
   - **External history backfill (optional route):** if desired, import past Spotify/YouTube Music/Last.fm export JSONs as low-weight historical priors (matched by normalized track+artist) to warm-start long-term taste before Sisic has months of its own logs.

---

## 3. Recommendation Algorithm & Latent Space Architecture

### A. How Sisic's latent space works today
- **Vector space (`gemmaVectors.js`, `contextualRecommendationService.js`):**
  - Primary: `embeddinggemma-2@fp32/clip30/v1` — **256-dim** L2-normalized audio embeddings (30s clip), plus `BOUNDARY_DIMENSIONS = 128` defined for boundary embeddings.
  - Fallback: `sisic-metadata-heuristics` metadata vector. Spaces are strictly never mixed.
- **How taste is represented on the 256-D unit sphere (`tasteInterests.js`, `contextualRecommendationService.js`):**
  - **Multi-interest clusters (`interests`, up to 4):** Deterministic weighted spherical k-means (PinnerSage/MIND-style; `mulberry32` seed, k-means++ on cosine distance $w_i(1 - \max_c v_i \cdot \mu_c)$, max 25 iters) over songs with net positive evidence $P_i - 0.5 N_i > 0$. Increments $k \in \{1..4\}$ only if every cluster has `minShare >= 0.12`, absolute cost drop `>= 0.04`, and relative cost drop `>= 30%`. Candidates score against their best cluster via `interestAffinity` (positive cosines gently scaled by `0.8 + 0.2 * (w_c / w_max)`; negative cosines unscaled).
  - **Long-term centroid (`vector`)** + **Current vibe (`recentVector`, last session only, ordered weight `0.65..1.0`, `sequenceWeight` 6h half-life)** + **Single negative centroid (`negativeVector`)** + **Time-of-day `contextVectors`** (Empirical Bayes shrunk toward `vector`, currently unused in ranking) + **Real-time `sessionSteer`** ($s_t = \text{unit}(0.9 s_{t-1} + (\alpha=0.25 \text{ or } \beta=0.35)\cdot w \cdot v_i)$, used in Up Next, ignored by DJ).
  - **Note on `sessionSteer` cold-start:** On the very first event of a session (`state === null`), a single skip sets $s_1 = \text{unit}(-0.35 v) = -v$ (full-magnitude antipode), giving one skip disproportionate steering power until more events accumulate.

### B. Gaps & upgrade routes to explore
1. **Single `negativeVector` cancellation:** Positive taste uses up to 4 spherical k-means clusters, but all skips collapse into **one** `negativeVector`. Skipping two unrelated genres averages them toward zero.
   - *Routes:* (a) Replace single `negativeVector` with **max-cosine to top-K recently skipped tracks** (nearest-neighbor repulsion), or (b) cluster skips just like positive interests (2–3 negative clusters).
2. **Audio-only blind spot (sonic vs. cultural/contextual similarity):** Audio embeddings capture timbre/instrumentation, not language, movie/album identity, or co-listening patterns.
   - *Routes:* **Hybrid latent space** combining:
     - Audio embedding cosine (Gemma 256-D)
     - **Session co-listening / transition graph** (tracks frequently played together without skips)
     - **Metadata/language/entity affinity** (language cluster, artist/composer, album) so cross-language jumps don't happen accidentally during a focused session.
3. **Context-blind cluster routing (F15):** `contextVectors` (time-of-day) is computed but unused, and `interestAffinity` always takes `max` over all 4 clusters even when the current session is clearly inside one cluster.
   - *Routes:* Weight each interest cluster dynamically by (a) alignment with the current session's `recentVector` / `sessionSteer`, and (b) alignment with the current time-bucket `contextVector`.
4. **Vector coverage & Up Next scale mismatch (F11):** Songs without a Gemma vector get `0` on all cosine terms and fall back to a different score scale in Up Next (`0.55×sim + 0.45×ctx` vs. `ctx` alone).
   - *Routes:* (a) Backfill Gemma vectors across 100% of the library; (b) normalize/calibrate non-vectorized scores onto the same distribution (or use metadata/co-listening fallback prior) so unembedded songs aren't systematically distorted.
5. **Wire `sessionSteer` & boundary embeddings into DJ Mode (F3, F12):**
   - Feed `sessionSteer` into `rankDjCandidates` / `planNextSet` so skips immediately steer the DJ away from that sonic neighborhood.
   - Leverage the 128-dim boundary embeddings (`BOUNDARY_DIMENSIONS = 128`) for outro→intro sonic smoothness in DJ transitions—covering the 97.3% of tracks that lack BPM/beat-grid analysis.
6. **Exploration vs. exploitation & offline replay tuning:**
   - Replace purely greedy/static weights (`0.52`, `0.30`, `-0.28`, `0.55/0.45`) with a light **exploration budget** (e.g., occasional near-boundary discovery picks from unheard tracks close to the active interest) and an **offline replay harness** over real listening logs to measure skip-rate / hit-rate before shipping weight changes.

---

*(More items will be appended here as we walk through the remaining stages of the algorithm.)*
