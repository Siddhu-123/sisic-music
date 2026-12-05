# Fix Report: Player, Queue, and Playback Pipeline

## Fixes Applied

- **Compacted history disappears when a day also has raw events (High)** -> `src/services/playbackLogSync.js:87`, `src/services/playbackLogSync.js:202`, `src/services/playbackLogSync.js:307`
  - Recorded each compacted event's ID, kind, and picker in `summary.represented` inside `compactEventsIntoSummaries` (with idempotent skipping of already-compacted IDs).
  - Emitted `sourceEventId` on tracked synthetic events in `summariesToEvents`.
  - Updated `dropShadowedSynthetic` to drop tracked synthetic events only when their specific `sourceEventId` is present among raw events, keeping partial-day summaries intact alongside same-day raw events (falling back to UTC day shadowing only for legacy summaries that lack `sourceEventId`).
- **Compaction drops DJ completions and provenance (Medium)** -> `src/services/playbackLogSync.js:55`, `src/services/playbackLogSync.js:87`, `src/services/playbackLogSync.js:202`
  - Added qualifying `dj-transition` completion detection (`duration > 0` and `position / duration >= 0.8`) into `djCompletes` and `lastPlayedAt`.
  - Resolved and preserved event picker provenance (`pickedBy`, falling back to `startedBy` / `sourceType` / start `userInitiated` in chronological order) across `startPickers`, `earlySkipPickers`, `lateSkipPickers`, and `represented`, and reconstructed `pickedBy` and qualifying `dj-transition` events in `summariesToEvents`.
- **Play counts measure position, not listening time (High — controller & store layer)** -> `src/services/playbackProgressStore.js:1`, `src/services/PlaybackController.js:14`, `src/services/PlaybackController.js:161`, `src/services/PlaybackController.js:742`, `src/services/PlaybackController.js:866`, `src/services/PlaybackController.js:1007`
  - Added per-playback-instance `playedSeconds` and `listenInstanceId` tracking to `PlaybackController` and `createPlaybackProgressStore` (keeping `PROGRESS_FIELDS` isolated from App transport snapshots).
  - Accumulated `playedSeconds` strictly from positive `timeupdate` deltas while playing, excluding seeks (`seek()`, `seeking`/`seeked`), scratches (`beginScratch`/`endScratch`), and needle lifts (`setNeedleLifted`), and resetting on each new `loadAndPlay` or repeat-one / ended loop (`resetListenInstance`).
  - Added `onRealListen` hook notification once `playedSeconds >= Math.min(REAL_LISTEN_SECONDS, duration * REAL_LISTEN_FRACTION)` per instance.
- **Manual DJ selections are relabelled as DJ picks (Medium)** -> `src/hooks/useAdaptiveDjMode.js:96`, `src/hooks/useAdaptiveDjMode.js:148`, `src/hooks/useAdaptiveDjMode.js:215`, `src/services/PlaybackController.js:918`, `src/services/PlaybackController.js:1327`
  - Preserved `manualNext._pickedBy || 'user'` (plus `_playbackSourceType` and `_playbackSourceId`) when resolving manual queue targets in `useAdaptiveDjMode`, skipped attaching app-pick reasons to user picks, and forwarded `pickedBy` into `planDjTransition`.
  - Updated `PlaybackController.planDjTransition` and DJ crossfade `select` (`startedBy`) to preserve `'user'` picker provenance instead of overwriting it with `'dj'`.
- **DJ can disregard a manual reorder (Medium)** -> `src/services/PlaybackController.js:29`, `src/services/PlaybackController.js:1191`, `src/hooks/useAdaptiveDjMode.js:47`, `src/hooks/useAdaptiveDjMode.js:84`
  - Added `syncManualQueueOrder` in `PlaybackController.reorderQueue` so `manualQueue` stays synchronized with the reordered upcoming `queue`.
  - Updated `useAdaptiveDjMode` to select the next eligible manual item in the visible upcoming `p.queue` order (falling back to `p.manualQueue` order when `p.queue` is absent) and added `p.manualQueue` to `inputs`.
- **Learned time-of-day features are calculated incorrectly (Medium)** -> `src/services/behaviourLearning.js:346`
  - Normalized `hourOfDay` modulo 24 before multiplying by `2 * Math.PI` in `skipFeatureVector` so midnight (`0`, `24`, or invalid fallback) produces `(cos, sin) = (1, 0)`.
- **Queue panel row numbers, clear-queue count scope, and empty state (Low / Consistency)** -> `src/components/QueuePanel.jsx:58`, `src/components/QueuePanel.jsx:73`, `src/components/QueuePanel.jsx:228`, `src/components/QueuePanel.jsx:263`
  - Kept each row's `upcomingNumber` (`idx + 1` in `searchableUpcoming`) when filtering instead of renumbering filtered results from `1`.
  - Updated `handleClearQueue` toast wording to `Cleared entire queue (N tracks)` so it reflects the whole-queue scope cleared by `clearQueue()`.
  - Updated empty state to use the shared `.empty-state` class with a `Music2` icon and heading.
- **Expanded player / turntable crate ordering differs from Next Up (Low)** -> `src/components/ExpandedPlayer.jsx:79`, `src/components/Turntable.jsx:714`
  - Used `selectUpcomingQueueItems({ queue, queueIndex, currentSong })` in both `ExpandedPlayer` (first 10 upcoming tracks, playing by exact queue `position`) and `Turntable` (first 5 upcoming tracks) so previously played tracks no longer appear ahead of upcoming tracks.

## Tests Added / Updated

- `src/services/playbackLogSync.test.js`: Updated compaction and expansion assertions for `djCompletes`, `startPickers`, `earlySkipPickers`, `lateSkipPickers`, and `represented`; added tests for partial-day compaction + selective local raw overlap, idempotent re-compaction, legacy fallback, and end-to-end `buildListeningMemory` / `outcomeWeight` preservation.
- `src/services/behaviourLearning.test.js`: Added `skipFeatureVector` normalization tests (0, 24, 6, 12, 18, -6, non-finite) and `trainSkipModel` midnight-vs-noon separation test.
- `src/services/PlaybackController.test.js`: Added tests for `playedSeconds` accumulation excluding seeks, resuming past 2 s, per-instance reset on `repeatMode === 'one'`, `manualQueue` sync across `reorderQueue`, and `'user'` provenance preserved on DJ transition `playback-start` and `user-skip`.
- `src/services/djModeService.test.js`: Added assertions verifying `useAdaptiveDjMode` preserves `pickedBy: 'user'` for manual picks and follows reordered `queue` order over stale `manualQueue` order.

## Not Done (Outside Allowed Files)

- `src/App.jsx:1812-1831`: Play-count persistence (`countedPlaybackRef` / `touchSongPlayed`) still computes `progress / 100 * duration` and keys its set by `currentSongKey` because `src/App.jsx` is outside the allowed files list; it still needs to be wired to `progressStore` (`playedSeconds`, `listenInstanceId`) or `configurePlayback({ onRealListen })`.
- `src/App.jsx:3403`: Mobile menu queue badge still displays `queue.length` (whole queue) rather than upcoming count because `src/App.jsx` is outside the allowed files list.
- `src/App.css:2925`: `.queue-panel` `border-radius: 24px` vs `var(--radius)` (`14px` in `src/obsidian-studio.css:43`) was not modified because `src/App.css` is outside the allowed files list.
- `src/player-reference.css:2`, `src/player-reference.css:199`: Separate `--player-*` palette and hardcoded control colors/sizes in `src/player-reference.css` were not modified because `src/player-reference.css` is outside the allowed files list.
- `src/services/personalRanker.js`: Runtime `trainSkipModel` automatically uses the fixed `skipFeatureVector`; no pre-trained weights constant exists, and `personalRanker.js` (e.g. bumping ranker cache/retrain version for existing persisted IndexedDB weights) is outside the allowed files list.

## Verification

- `node --test src/services/*.test.js src/*.test.js tests/*.test.js src/hooks/*.test.js && npx eslint src`: 557 passed, 0 failed, 1 skipped (pre-existing Python `embedding-service` test skipped when `fastapi`/`httpx`/`numpy` are not importable by `python3`); `eslint src` exited 0.
