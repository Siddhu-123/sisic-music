# Click-to-response performance audit (static, read-only)

Scope: `web-app/src/`. No source files were edited. Line numbers come from static reads and are approximate (±3 lines). Profiler numbers have not been measured yet; see the last section.

## Method and verification status

Checked by reading code: re-render paths, effects, IndexedDB reads, awaited network calls on click paths, CSS costs, listeners and intervals.

Verified clean (listeners and timers are released on unmount or stop):
- `components/Turntable.jsx:190-210` motor rAF runs only while the motor is running, settling, or has inertia; it is skipped for reduced motion and when no song is loaded. `Turntable.jsx:334-337` removes its `visibilitychange` listener.
- `components/ProgressSlider.jsx:8-35` rAF loop runs only while playing and visible; cleanup cancels the frame and removes both listeners.
- `components/SongCard.jsx:258-270` menu reposition listeners are removed in cleanup.
- `components/VirtualSongGrid.jsx:90-105` scroll and resize listeners and the pending rAF are cleaned up.
- `services/VinylAudioEngine.js:597-608` 250 ms ticker is guarded and cleared; `:611-655` scratch ticker is cleared.
- `hooks/useAdaptiveDjMode.js:167-168` 3 s interval is cleared on cleanup.
- `hooks/useAudioPlayer.js:24` 1 s sleep-check interval is cleared.
- `App.jsx:522` (30 min sync) and `App.jsx:954` (download poll, 60 s playing / 20 s idle) are cleared.

Not a click-lag cause on its own, but it adds to the per-tick load: the ticker and native `timeupdate` both drive the store (see finding 1).

## Ranked findings (top 5 first)

### 1. Every audio tick re-renders the whole App (highest impact)

Mechanism:
- `VinylAudioEngine.js:598-601` emits `timeupdate` every 250 ms. Native `timeupdate` (`:170-225`) also emits. Expect about 8 store updates per second during playback.
- `PlaybackController.js:104-110` `update(patch)` notifies every listener on every patch. `:734-746` `handleAudioEvent` calls `update()` for each tick.
- `hooks/useAudioPlayer.js` uses `useSyncExternalStore(controller.subscribe, controller.getSnapshot)` and returns `{...state, audioRef, ...actions}`, a new object on every update.
- `App.jsx:295` calls `useAudioPlayer()` in App itself, so the whole 2,624-line component re-renders about 8 times a second. Every click is queued behind these renders.
- Child memo is defeated: `App.jsx:1938-1958` `renderSongCard` builds an inline `song={{...}}` object and inline arrow callbacks, so `components/SongCard.jsx:45` `memo` never short-circuits.
- `App.jsx:2496` passes the whole `player` object plus inline arrows to `PlayerBar`.

Fix:
- Subscribe to progress only in leaf components (`ProgressSlider`, time labels, `Turntable`) through a selector-based hook. Keep App on a slice that changes only on song, play state, queue, or settings.
- Throttle store writes for progress to about 4 Hz, or leave progress out of the React store and read `audioRef.current.currentTime` in the leaf.
- In `renderSongCard`, memoise song view-models per `songKey` (useMemo keyed map) and wrap handlers in `useCallback` so `SongCard` memo works.
- Pass `PlayerBar` only the fields it reads.
- Functions to touch: `useAudioPlayer`, `PlaybackController.update/subscribe`, `handleAudioEvent`, `renderSongCard`, `PlayerBar` props at `App.jsx:2496`.

### 2. Play and like clicks await Google Drive before any feedback

Play path:
- `App.jsx:1468-1507` `handlePlaySong` awaits `resolvePlayableSong` before `player.setQueueAndPlay`.
- `App.jsx:1285-1330` `resolvePlayableSong` awaits `driveService.getAudioFileMetadata(resolved.driveFileId)`, a Drive GET (`services/GoogleDriveService.js:1393-1405`), on every play of a Drive-backed song.

Like path:
- `App.jsx:1660-1690` `handleToggleLike` awaits `addSongToPlaylist` and `persistPlaylistIndex` (`App.jsx:1575-1581`, `driveService.writePlaylistIndex`) before the toast and `player.event`.

Fix:
- Start playback from the cached song record and the known `driveFileId`. Fetch metadata in the background, or cache it in Dexie with a TTL.
- Update UI optimistically: toggle the heart and show the toast first, then write local Dexie state, then queue the Drive write with retry (one batched write, per the project's Drive-minimisation rule).
- Functions to touch: `handlePlaySong`, `resolvePlayableSong`, `handleToggleLike`, `persistPlaylistIndex`.

### 3. One `useLiveQuery` re-reads the whole library and invalidates every memo

- `App.jsx:477` `useLiveQuery(getLibrarySnapshot, [], EMPTY_LIBRARY)` re-runs on any write to any of its 9 tables.
- `db.js:830-905` `getLibrarySnapshot` runs `Promise.all` of 9 `toArray()` calls, including `songEmbeddings` and `playbackEvents`. It merges vectors into every song (`db.js:855-863`), then sorts all songs and events.
- Writes that trigger it on every play: `db.js:587-593` `touchSongPlayed` (modify on `songs`) and `db.js:660-665` `recordPlaybackEvent` (put on `playbackEvents`). Each play therefore causes a full re-read of about 4,100 songs plus the events and embeddings.
- The result feeds the long memo chain `App.jsx:664-903`, including `buildAnalyticsExport` over all songs and events (`~834-850`). Every new `libraryData` object invalidates `allSongsByKey`, `exploreLibrarySongs`, `librarySummary`, and everything downstream.

Fix:
- Split into per-table live queries. Keep `playbackEvents` and `songEmbeddings` out of the snapshot that drives the grid.
- Compute analytics (`buildAnalyticsExport`) in a separate query or in `requestIdleCallback`, not on each library change.
- Make `getLibrarySnapshot` incremental, or keep an in-memory index keyed by `songKey` and update it per write.
- Functions to touch: `getLibrarySnapshot`, `touchSongPlayed`, `recordPlaybackEvent`, the `librarySummary` memo chain.

### 4. Repeated main-thread recomputation in effects and render

- DJ evaluate every 3 s: `hooks/useAdaptiveDjMode.js:167` `setInterval(evaluate, 3000)`. `evaluate` (`:45-60`) runs `predictSkipProbability`, `getDjTransitionScores` (IndexedDB read), `rankDjCandidates`, and `planDjMix`. Each run rebuilds the profile over all events (`services/djModeService.js:260-262` calling `contextualRecommendationService.js:258` `buildContextualTasteProfile`).
- `useAdaptiveDjMode.js:29` has a `useEffect` with no deps that rewrites `latest.current` on every render.
- `useAdaptiveDjMode.js:23` memoises `observations`, but `services/djModeService.js:83` `buildSkipObservations` sorts all events. `:134-150` `predictSkipProbability` builds a `songByKey` Map over all songs on every call.
- `App.jsx:1385` `useAdaptiveDjMode(player, exploreLibrarySongs, librarySummary.playbackEvents, likedSongKeys)` passes unstable arrays, so the effect re-binds often.
- Explore: `services/exploreService.js:163` `buildExploreMixes` has a 150 ms budget, but the code comment says about 0.75 s at 5k songs. `components/ExploreView.jsx:50-80` recomputes `songSignature` (a join over all songs) on each render, and that signature gates the `useMemo`.
- Queue: `PlaybackController.js:868-890` `setQueueAndPlay` resets `originalQueue` and builds the queue from the full list. `:171-181` `persist()` runs `JSON.stringify` on the full queue and `originalQueue`. It is throttled to 5 s for progress, but any queue change persists at once. `queueManager.js:79-107` keeps all song fields except blob-related ones; if `libraryData` songs carry `vector` arrays, the payload is large. This is not yet verified.

Fix:
- Memoise `observations` and a `songByKey` Map once per library version. Use refs for `evaluate` inputs and drop the no-deps effect.
- Run DJ scoring only on track change, or on a longer interval (for example 10 s), and cache transition scores in memory.
- Replace the `ExploreView` join signature with a version counter from the library query.
- Persist only `songKey` lists plus a compact song snapshot, not the full song objects.
- Move `buildExploreMixes` and DJ ranking to a Web Worker.
- Functions to touch: `evaluate`, `buildSkipObservations`, `predictSkipProbability`, `buildExploreMixes`, `setQueueAndPlay`, `persist`, `serializeQueueState`.

### 5. Heavy neumorphic CSS on many repeated elements

- `src/App.css`: 229 `box-shadow` declarations; `backdrop-filter` near lines 563, 1356-1361, 1378, 2687, 2820, 4508, 4730, 5496, 5616-5618, 5740; `transition: all` near 3139-3264, 4565, 4688, 4977, 5190, 5481, 5560, 5830, 5858; `will-change` near 3972.
- `src/song-tiles.css`: `filter: blur` at 52-54; `backdrop-filter` at 119 and 187. These apply to tiles in the virtualised grid.
- `src/responsive-ui.css`: `will-change` at 264; 19 `box-shadow`.
- `components/VirtualSongGrid.jsx` is not memoised, so grid re-renders from finding 1 also repaint all visible tiles.

Why it hurts: `transition: all` on tiles makes any style change (including hover and the progress-driven colour) transition and recalc layout. `backdrop-filter` on repeated elements forces compositing work on each scroll and state change.

Fix:
- Replace `transition: all` with explicit `transform, opacity, box-shadow` (or `background-color`).
- Keep `backdrop-filter` only on the player bar, the expanded player, and modals. Remove it from grid tiles and replace with a solid translucent background.
- Remove `filter: blur` from tiles. Use a pre-blurred image or a gradient.
- Memoise `VirtualSongGrid` and its row components.

## Other lower-impact items

- `App.jsx:954` download poll runs every 60 s while playing and 20 s while idle. Each poll can trigger state updates in App. Use a dedicated store slice.
- `components/ExpandedPlayer.jsx:138` renders `Turntable` inside the expanded player even when it is hidden. The motor loop is gated, but the component still re-renders from App updates (finding 1).
- `services/contextualRecommendationService.js:643` `buildUpNextRecommendations` and `PlaybackController.js:1054` `await this.getRecommendations(...)` run on the recommendation path. Check whether they run before a click completes.

## What to measure in a browser profiler

Use the shared Brave test window (CDP on 127.0.0.1:9333), not a new Chrome.

1. React DevTools Profiler, with "Record why each component rendered": count App commits in a 5 s window while a song plays, and count `SongCard` renders for one click on "play". Target: App commits per second near 0 except on real state changes.
2. Performance trace around one click on play: find the gap between the input event and the first style or paint. Attribute it to `handlePlaySong` awaits (finding 2) or to a long task (finding 1 or 4).
3. Long Tasks (over 50 ms) during playback: count them per minute with and without the 250 ms tick path. Expect many during playback today.
4. Network waterfall on play: confirm the `getAudioFileMetadata` GET precedes audio start.
5. Network waterfall on like: confirm the playlist-index write precedes the toast.
6. IndexedDB timing: `performance.mark` around `getLibrarySnapshot` and around the live-query callback. Record duration and call count for one `playbackEvents` write.
7. DJ mode: over 60 s with DJ on, count `evaluate` runs and their duration (expect 20 runs at 3 s).
8. Rendering: Paint flashing and "Recalculate Style / Layout" cost during scroll in the grid and during a click on a card. Compare with `transition: all` removed.
9. CSS coverage and `backdrop-filter` count in DevTools Layers panel while the grid is scrolled.
10. Memory: heap snapshot after 20 plays to check queue payload size (finding 4, `serializeQueueState`).

## Next steps (not done here)

- Measure items 1-3 first; they are most likely to explain perceived lag.
- Verify whether `libraryData` songs carry `vector` arrays into the persisted queue (finding 4).
- Each fix above is a separate change; none has been applied.

## Baseline measurement (2026-12-05, Opus)

Setup: Vite dev server, origin 127.0.0.1:5173 (separate storage), agent test session, synthetic library of 4,108 songs (1,500 in Liked Songs), no vectors. Event Timing API (`durationThreshold 16`) + Long Tasks observer, real pointer clicks, 2 s apart. Dev build is unminified, so absolute numbers are higher than production; compare before/after on the same setup.

| Click | Interaction duration | Handler (sync) | Long tasks after |
|---|---|---|---|
| Ready | 64 ms | 17 ms | – |
| Explore | **1,264 ms** | **942 ms** | 284 ms + **1,097 ms** |
| Duplicates | **672 ms** | 15 ms | (render) |
| Home | **880 ms** | 42 ms | (render) |
| Taste Profile | 88 ms | 43 ms | 159 ms |

Long tasks: 5 in 10 s, total 2,539 ms, worst 1,097 ms. Play/like latency not measurable here (fake Drive files); analysed from code (Drive GET before play, awaited playlist write on like).
