# Production Performance Investigation Report (`PERF-MEASURE`)

## Environment & Methodology
- **Build**: Production bundle via `npx vite build --outDir dist-perf --sourcemap` served locally at `http://127.0.0.1:5195/` via `npx vite preview --outDir dist-perf --port 5195 --host 127.0.0.1`.
- **Browser**: Shared test Brave (`Chrome/158.0.8127.108`) over CDP (`http://127.0.0.1:9333`), single foreground tab (`document.visibilityState === "visible"`, `hidden === false`, `1440x960`).
- **Auth & Synthetic Library**: Because `vite.config.js:171` only loads `VITE_AGENT_TEST_TOKEN` for `serve` (dev) and `src/hooks/useAuth.js:21` / `src/services/playbackSource.js:114` gate `AGENT_TEST_SESSION` behind `import.meta.env.DEV`, `?test-token` is inert in production builds. To benchmark the full authenticated production UI (`src/App.jsx:2530`), `SisicMusicDB` was seeded with **4,100 synthetic songs** (`3,800` Drive-ready, `300` unprepared), **3,900** 256D `fusion-v4` vectors, **8 playlists** (`1,080` `playlistSongs` links), and **1,800 playback events** (`30` days), with `sisic_drive_authorized=true` and `accounts.google.com` aborted to prevent OAuth popups. (`driveDuplicateSongs` is `[]` without Drive sync, so Duplicates rendered empty state.)
- **Timing**: Each interaction was run **3 times** and measured for click/key-to-next-paint (`max(PerformanceObserver 'event' duration, rAF -> setTimeout(0) paint elapsed)`) plus `long-animation-frame` (`LoAF`) attribution.

---

## Interaction Measurements (3 runs each, foreground production build)

| Interaction | Median (ms) | Max (ms) | Root Cause (Measured Evidence) | Concrete Fix |
|---|---:|---:|---|---|
| **Nav: Galaxy** | **695.2** | **1297.7** | Unmounts on leave (`src/App.jsx:3138`), then synchronously runs `buildGalaxy()` (`src/components/views/ConstellationView.jsx:441-444`, `src/services/galaxyService.js:325-349`) and `computeGalaxyTasteOverlay()` (`ConstellationView.jsx:541-547`) inside `useMemo` on mount: 3-axis 16-iter PCA (`principalAxis` `galaxyService.js:145`), k-means++ (`squaredDistance` `galaxyService.js:81`), `tallyClusterLabels`/`normalizeText` (`galaxyService.js:214`, `songIdentity.js:39`), and `validateAndNormalizeVector` over 3,900×256D vectors (`FunctionCall` 1,314 ms vs `Layout` 6.2 ms, `Paint` 7.6 ms in CDP trace). Run 1 also included a 649.5 ms `MessagePort.onmessage` LoAF for lazy chunk load. | Move `buildGalaxy` + `computeGalaxyTasteOverlay` into a Web Worker (`src/workers/recsRanker.worker.js`), memoize in a module-level LRU/WeakMap across unmounts (`ConstellationView.jsx:441`), or keep Galaxy mounted off-screen. **Expected gain**: `<35 ms` revisit, `<16 ms` main-thread block on first compute. |
| **Nav: Explore** | **93.4** | **408.7** | First click renders fast (`52 ms`) via `afterPaint` (`src/services/exploreCache.js:69-84`), but revisit hits `408.7 ms` (`332 ms` `TimerHandler:setTimeout` LoAF at `exploreCache.js:72`). `mixCache` (`src/components/ExploreView.jsx:19,102-113`) holds only 1 key, and catalogue loading (`src/App.jsx:625-663`, `unique_songs.json`) + `playbackEvents` writes invalidate inputs, forcing `songRankingSignature` (`exploreCache.js:19-49` sorting/JSON-stringifying every field of 4,100 songs), `computeShell` (`ExploreView.jsx:21-31`), and `buildExploreMixes` (`src/services/exploreService.js:211-260`) -> `buildInterests`/`sphericalKMeans` + `rankContextualSongs` on the main thread. | Run `buildExploreMixes` in `recsRanker.worker.js` (`ExploreView.jsx:104-113`), replace `songRankingSignature` full-object FNV hashing (`exploreCache.js:19-49`) with a snapshot version counter from `useLibrarySnapshot`, and decouple `unique_songs.json` catalogue state from `librarySongs` mix keys (`App.jsx:625-669`). **Expected gain**: eliminate `332 ms` LoAF (`<45 ms`). |
| **Nav: Home** | **190.1** | **200.0** | `DIV#root.onclick` takes `136.4–152.0 ms` (`LoAF` `148.7–166.8 ms`, `renderMs` `3.9–7.6 ms`). Mounting `<TasteDeckHud>` (`src/App.jsx:2846-2857`) runs a single giant `useMemo` (`src/components/TasteDeckHud.jsx:289-449`) executing `buildContextualTasteProfile` (`buildInterests`/`sphericalKMeans`), `rankContextualSongs` twice (`lines 401, 419`), and `rankByVector` twice (`lines 355-370`) across 4,100×256D vectors on every Home mount. `[queue, queueIndex, currentSong]` are also in that `useMemo` dep array (`TasteDeckHud.jsx:449`), forcing full recomputation on any track/queue change. | Split `upNext` (`TasteDeckHud.jsx:427-430`) into its own `useMemo` separate from `[queue, queueIndex, currentSong]` (`line 449`); cache taste telemetry at module scope or compute in `recsRanker.worker.js`. **Expected gain**: `<45 ms` on Home nav and zero recompute on track switch. |
| **Play a song** | **128.5** | **214.6** | `DIV#root.onclick` takes `81.6–160.1 ms`. Clicking a card on Ready passes all 3,800 `filteredLibrarySongs` into `handlePlaySong` (`src/App.jsx:1975-1985`), cloning 3,800 objects 3×; `setQueueAndPlay` (`src/services/PlaybackController.js:1069-1102`) runs `dedupeQueue`/`cleanSong` (`50.2 ms` across 6 clicks) and synchronously JSON-serializes & writes the 3,800-song queue to `localStorage` via `serializeQueueState` (`src/queueManager.js:79-107`, `293.5 ms` across 6 clicks); `computeUpNextRecommendationsAsync` (`src/services/recsWorkerClient.js:73-76`, `282.6 ms` across 6 clicks) structured-clones 4,100 songs + 3,900×256D vectors per click on `postMessage`. Also logs `playback-start`, triggering `refreshPersonalRanker` 1.2s later. | Persist compact queue keys (or cap/debounce `localStorage` serialization off the click path in `src/queueManager.js:79` & `PlaybackController.js:234-259`), sync library/vectors into `recsRanker.worker.js` once per revision instead of cloning 3,900×256D arrays per play (`recsWorkerClient.js:76`), and avoid cloning all 3,800 songs in `handlePlaySong` (`App.jsx:1975`). **Expected gain**: `<40 ms`. |
| **Nav: Ready** | **110.8** | **224.0** | Run 1 `DIV#root.onclick` `169.6 ms`; run 2 had `20.9 ms` forced layout. `VirtualSongGrid` (`src/components/VirtualSongGrid.jsx:46-148`) reads `clientWidth`/`getBoundingClientRect()`/`offsetHeight` in `useIsomorphicLayoutEffect` -> `setLayoutMetrics` (2nd synchronous render) and `measureFirstChild` ref callback reads `getBoundingClientRect()` -> `setMeasuredRowHeight` (3rd synchronous render + forced reflow), while mounting ~24–30 `<SongCard>` instances (`App.jsx:2547,3076`). *(Run 1 also saw an `11,288 ms` background `IDBRequest.onsuccess` LoAF from `refreshPersonalRanker`.)* | Replace chained `setLayoutMetrics` + `setMeasuredRowHeight` reflow passes with CSS-known row height or single `ResizeObserver` batching (`VirtualSongGrid.jsx:46-148`) and wrap `SongCard` in `React.memo` (`src/components/SongCard.jsx`). **Expected gain**: `<60 ms` and eliminate `20.9 ms` forced layout. |
| **Search typing (5 keystrokes)** | **48.0** | **216.0** | Run 1 spiked to `216 ms` (`185.3 ms` LoAF) on keystroke 2 (`'o'`), run 3 `104 ms`. Keystroke 1 schedules `loadCatalogue` after 80 ms (`src/App.jsx:625-663`), fetching & parsing `unique_songs.json` (`314 KB`) and updating `exploreBrowseSongs` right during keystroke 2. Once `query.length >= 2`, `resolveLibrarySearchSongs` (`src/services/libraryViewModel.js:158-165`) runs `rankedExploreSearch` (`src/services/exploreService.js:122-145`) synchronously on every keystroke, calling `normalizeText` 4× per song across 4,100–7,500 tracks. | `WeakMap`-cache normalized `(track, artist, album, facets)` search text per song object (`exploreService.js:123-128`), and wrap search filtering in `useDeferredValue` (`App.jsx:2513-2519`). **Expected gain**: `<25 ms` per keystroke with no `104–216 ms` spikes. |
| **Like a song** | **97.9** | **104.5** | `eventDuration` `56 ms`, `rafPaint` `84.3–104.5 ms`. `setSongLiked` (`src/App.jsx:2217-2245`) logs a `playbackEvent`, shows a toast, and writes to `db.playlistSongs`, triggering `useLibrarySnapshot` (`src/db.js:952-999`) to re-query `playlistSongs` and run `buildLibraryRows` over 4,100 songs + 1,080 links, invalidating `likedSongKeys`/`canonicalLikedKeys` (`App.jsx:1212-1220`) and triggering `refreshPersonalRanker` 1.2s later. | Update playlist membership incrementally by `songKey` in `useLibrarySnapshot` (`db.js:980`) and exclude `song-like`/`recommendation-shown` churn from `refreshPersonalRanker` cache invalidation (`App.jsx:1826-1839`). **Expected gain**: `<40 ms`. |
| **Open Taste Profile** | **86.2** | **93.6** | Under 100 ms on click (`46.4–93.6 ms`); run 1 triggered a `238.1 ms` `MessagePort.onmessage` LoAF for lazy-loading `TasteProfileModal`. | Preload `TasteProfileModal` on hover/idle and consume cached worker-computed taste profile (`src/components/TasteProfileModal.jsx`). |
| **Open queue** | **53.8** | **61.7** | Fast UI open (`44.8–61.7 ms`). *(Run 2 observed an `11,482.3 ms` `IDBRequest.onsuccess` LoAF from background `refreshPersonalRanker` triggered 1.2s after `Like a song`.)* | Move `refreshPersonalRanker` (`src/services/personalRanker.js:852-885`) to a Web Worker and stop invalidating its cache on `recommendation-shown`/non-outcome events (`personalRanker.js:871`). |
| **Open song info** | **47.6** | **70.7** | Fast (`39.1–70.7 ms`); mounts `SongInfoPanel` and refreshes `buildListeningMemory` (`src/App.jsx:1841-1846`). | Memoize `buildListeningMemory` on `canonicalPlaybackEvents` only rather than panel open toggle (`App.jsx:1842-1846`). |
| **Nav: Duplicates** | **39.6** | **41.3** | Fast (`33.8–41.3 ms`) with empty `driveDuplicateSongs` (`[]`); earlier ~950 ms LoAFs with zero script/render time were background-tab artefacts. When populated, renders `VirtualSongGrid` (`src/App.jsx:3129`). | Covered by `VirtualSongGrid` / `SongCard` optimizations in `Ready`. |
| **Nav: Playlists** | **36.5** | **51.1** | Fast (`34.5–51.1 ms`); toggles `.studio-playlists-drawer` with 8 playlists. | No action needed. |
| *(Background hazard)* **`refreshPersonalRanker`** | — | **11482.3** | Fired 1.2s after events (`App.jsx:1826-1839`) because `personalRanker.js:871` checks `cached.eventCount === playbackEvents.length`, which misses whenever `recommendation-shown`/`song-like`/`playback-start` appends an event. `fitAndEvaluatePersonalRanker` (`personalRanker.js:586-720`) then calls `evaluateHoldoutMetrics` (`personalRanker.js:295-388`) + up to 40 collab queries, running `buildContextualTasteProfile` -> `buildInterests`/`sphericalKMeans` on the main thread inside `IDBRequest.onsuccess`, freezing the UI for **11.3–11.5 seconds**. | Move `fitAndEvaluatePersonalRanker` into `recsRanker.worker.js`, debounce/gate retraining to actual outcome-event count deltas (e.g., `>= 10` new completions/skips, ignoring `recommendation-shown`), and cache `buildInterests` across holdout queries. **Expected gain**: eliminates `11.3 s` main-thread freezes. |

---

## Top 10 Functions by Self Time (10s CDP CPU Profiler)

### A. Mixed Slow-Interaction 10s Trace (17,600.7 ms sampled across Galaxy, Explore, Home, Ready, Taste Profile + background `refreshPersonalRanker`)
1. `sphericalKMeans` (`src/services/tasteInterests.js:60:10`) — **5,657.15 ms (32.14%)**
2. `dot` (`src/services/tasteInterests.js:20:17`) — **1,026.94 ms (5.83%)**
3. `unit` (`src/services/behaviourLearning.js:116:10`) — **932.68 ms (5.30%)**
4. `buildInterests` (`src/services/tasteInterests.js:127:17`) — **598.65 ms (3.40%)**
5. `validateAndNormalizeVector` (`src/services/contextualRecommendationService.js:939:17`) — **520.56 ms (2.96%)**
6. `(anonymous)` inside `buildInterests` (`src/services/tasteInterests.js:140:9`) — **371.39 ms (2.11%)**
7. `normalizeText` (`src/songIdentity.js:39:17`) — **352.35 ms (2.00%)**
8. `principalAxis` (`src/services/galaxyService.js:145:10`) — **287.79 ms (1.64%)**
9. `scoreInterestsLogSumExp` (`src/services/tasteInterests.js:263:17`) — **265.27 ms (1.51%)**
10. `resolveCandidateVector` (`src/services/contextualRecommendationService.js:556:10`) — **264.99 ms (1.51%)**
*(Next: `cosineSimilarity` `src/services/tasteEmbeddingService.js:127` 256.59 ms; `addWeightedVector` `contextualRecommendationService.js:281` 245.89 ms.)*

### B. Dedicated 10s Trace on Slowest Interaction (`Nav: Galaxy` <-> `Home`)
1. `principalAxis` (`src/services/galaxyService.js:145:10`) — **1,297.67 ms (11.43%)**
2. `normalizeText` (`src/songIdentity.js:39:17`) — **850.54 ms (7.49%)**
3. `squaredDistance` (`src/services/galaxyService.js:81:10`) — **788.40 ms (6.94%)**
4. `projectTo3D` centering callback (`src/services/galaxyService.js:174:32`) — **610.68 ms (5.38%)**
5. `tallyClusterLabels` (`src/services/galaxyService.js:214:10`) — **253.49 ms (2.23%)**
6. `projectTo3D` vector accessor (`src/services/galaxyService.js:174:60`) — **192.22 ms (1.69%)**
7. `matchedLabels` predicate (`src/services/exploreService.js:63:20`) — **146.87 ms (1.29%)**
8. `cosine` (`src/services/galaxyService.js:351:10`) — **131.46 ms (1.16%)**
9. `clusterVectors` sum loop (`src/services/galaxyService.js:127:13`) — **105.58 ms (0.93%)**
10. `validateAndNormalizeVector` (`src/services/contextualRecommendationService.js:939:17`) — **103.91 ms (0.92%)**

### C. Play-a-Song Trace (6 clicks on Ready)
1. `computeUpNextRecommendationsAsync` / `postMessage` clone (`src/services/recsWorkerClient.js:73:29`) — **282.58 ms (7.57%)**
2. `serializeQueueState` (`src/queueManager.js:79:17`) — **202.18 ms (5.42%)**
3. `Storage.setItem` (`native`) — **51.37 ms (1.38%)**
4. `cleanRecord` inside `restoreQueueState` (`src/queueManager.js:101:25`) — **39.99 ms (1.07%)**
5. `cleanSong` (`src/services/PlaybackController.js:51:19`) — **36.22 ms (0.97%)**

---

## Prioritised Fix List

1. **P0 — Offload `refreshPersonalRanker` to Web Worker & stop retraining on non-outcome events** (`src/services/personalRanker.js:852-885`, `src/App.jsx:1826-1839`)
   - *Change*: Move `fitAndEvaluatePersonalRanker` into `recsRanker.worker.js`, ignore `recommendation-shown` events when comparing `eventCount`, and only retrain when completion/skip outcomes grow by `>= 10` events.
   - *Expected gain*: Eliminates the **11,288–11,482 ms** main-thread UI freezes firing 1.2s after user clicks.

2. **P0 — Move `buildGalaxy` + `computeGalaxyTasteOverlay` off the main thread & cache across unmounts** (`src/components/views/ConstellationView.jsx:441-547`, `src/services/galaxyService.js:145,325`)
   - *Change*: Run PCA (`projectTo3D`), k-means (`clusterVectors`), and `tallyClusterLabels` in a Web Worker; cache the resulting `{ points, clusters, tasteOverlay }` in a module-level `WeakMap` keyed by `(filteredSongs, gemmaVectors, spacePreference)`.
   - *Expected gain*: Reduces **Nav: Galaxy** from **695 ms median / 1,298 ms max** to **<35 ms**.

3. **P1 — Slim `Play a song` queue persistence & worker `postMessage` cloning** (`src/queueManager.js:79-107`, `src/services/PlaybackController.js:234-259,1069-1102`, `src/services/recsWorkerClient.js:59-88`, `src/App.jsx:1975`)
   - *Change*: Serialize compact queue items (or cap/debounce `localStorage` persistence outside the click task) instead of 3,800 full song objects; cache `librarySongs` and `gemmaVectors` inside `recsRanker.worker.js` by library revision so `computeUpNextRecommendationsAsync` only sends `{ currentSong, manualQueue, eventsDelta }` per click.
   - *Expected gain*: Reduces **Play a song** from **128.5 ms median / 214.6 ms max** to **<40 ms**.

4. **P1 — Split & workerize `TasteDeckHud` and `ExploreView` computations** (`src/components/TasteDeckHud.jsx:289-449`, `src/components/ExploreView.jsx:19,78-113`, `src/services/exploreCache.js:19-49`)
   - *Change*: Split `upNext` (`TasteDeckHud.jsx:427`) out of the `[queue, queueIndex, currentSong]` dependency list; cache `TasteDeckHud` & `ExploreView` mixes by snapshot revision counter instead of `songRankingSignature` full-object hashing (`exploreCache.js:19-49`), and run `buildExploreMixes` in `recsRanker.worker.js`.
   - *Expected gain*: Reduces **Nav: Home** (**190.1 ms**) and **Nav: Explore** (**408.7 ms max**) to **<45 ms**.

5. **P2 — Eliminate `VirtualSongGrid` chained layout reads & memoize `SongCard`** (`src/components/VirtualSongGrid.jsx:46-148`, `src/components/SongCard.jsx`)
   - *Change*: Remove the second/third synchronous `setLayoutMetrics` + `setMeasuredRowHeight` renders in `useIsomorphicLayoutEffect` / `measureFirstChild` (use CSS grid card height directly unless resized) and wrap `SongCard` in `React.memo`.
   - *Expected gain*: Reduces **Nav: Ready** (**110.8 ms median / 224 ms max**) to **<60 ms** and removes `20.9 ms` forced layout.

6. **P2 — Cache normalized song search text & defer `rankedExploreSearch`** (`src/services/exploreService.js:122-145`, `src/App.jsx:625-663,2513-2519`)
   - *Change*: `WeakMap`-cache `normalizeText` output for `(track, artist, album, facets)` per song object in `rankedExploreSearch`; use `useDeferredValue(activeLibraryQuery)` for grid filtering and prevent `unique_songs.json` loading from causing a mid-typing synchronous re-rank.
   - *Expected gain*: Eliminates **104–216 ms** keystroke spikes during **Search typing** (**<25 ms** per keystroke).

7. **P3 — Incremental playlist/like updates in `useLibrarySnapshot`** (`src/db.js:952-999`, `src/App.jsx:1212-1220,2217-2245`)
   - *Change*: Update `playlistKeys` incrementally or store `likedSongKeySet` separately so toggling Like doesn't rebuild all 4,100 library rows.
   - *Expected gain*: Reduces **Like a song** (**97.9 ms median / 104.5 ms max**) to **<40 ms**.
