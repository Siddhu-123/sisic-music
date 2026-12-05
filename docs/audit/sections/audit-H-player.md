## Section: Queue panel

**Numbers**

- **Next Up:** `searchableUpcoming.length` counts tracks after the current track, or from the queue index if nothing is playing ([QueuePanel.jsx](src/components/QueuePanel.jsx:71)). Correct for upcoming tracks. The mobile menu’s `queue.length` includes the current and previously played tracks ([App.jsx](src/App.jsx:3403)); label it as the whole queue or use the upcoming selector consistently.
- **Row number:** `index + 1` numbers the filtered results, so searching can make a later queue item appear as number 1 ([QueuePanel.jsx](src/components/QueuePanel.jsx:259)). Use its position relative to the upcoming queue if this means queue order.
- **Show more:** `filtered.length - limit` correctly counts matching rows not yet shown ([QueuePanel.jsx](src/components/QueuePanel.jsx:280)).

**Bugs**

- **Medium — DJ can disregard a manual reorder.** Reordering updates `queue`, but DJ chooses the first eligible item from the separately ordered `manualQueue` ([PlaybackController.js](src/services/PlaybackController.js:1109), [useAdaptiveDjMode.js](src/hooks/useAdaptiveDjMode.js:84)). Keep manual queue order synchronized, or choose from the visible upcoming order.
- **Low — Clear queue count includes history.** The confirmation toast counts the whole queue, including the current and already-played entries ([QueuePanel.jsx](src/components/QueuePanel.jsx:52)). Describe that scope or count only the entries the action is intended to clear.

**Linking:** Queue rows play their selected queue positions; close and retry have handlers. Artist and album names are plain text, with no metadata links.

**Consistency:** The panel uses shared background and text tokens, but its 24px panel radius differs from the shared 14px radius ([App.css](src/App.css:2920), [obsidian-studio.css](src/obsidian-studio.css:43)). Its empty state is plain text rather than a shared empty-state component.

## Section: Player bar

**Numbers:** Elapsed time is `progress / 100 * duration`; total time is `duration` ([PlayerBar.jsx](src/components/PlayerBar.jsx:123)). Both use the playback progress store, as does the expanded player. Volume is the controller’s 0–1 value, with zero displayed when muted.

**Bugs:** The underlying play-count issue below affects song statistics rather than the displayed elapsed time.

**Linking:** The song area opens the expanded player. Queue, song info and transport controls have handlers. Artist and album navigation is available through song actions, rather than directly from the bar.

**Consistency:** The bar uses shared player and button classes; no specific token mismatch was established for it.

## Section: Expanded player / turntable

**Numbers:** Elapsed and total time use the same progress store as the bar ([ExpandedPlayer.jsx](src/components/ExpandedPlayer.jsx:206)). Turntable pitch is `(pitchModifier - 1) * 100`, shown to one decimal; pitch range is `round(pitchRange * 100)` ([Turntable.jsx](src/components/Turntable.jsx:127)). RPM is a selected setting, with `33` displayed as `33⅓`. These are consistent with their controller settings.

**Bugs**

- **Low — crate ordering differs from Next Up.** The expanded crate takes the first ten queue items excluding only the current one, so it can show previously played tracks before upcoming tracks ([ExpandedPlayer.jsx](src/components/ExpandedPlayer.jsx:78)). Use `selectUpcomingQueueItems` if the crate is intended to represent what comes next.

**Linking:** Artist, album and genre metadata use route links. Crate artist links stop propagation, so selecting an artist does not also play the card.

**Consistency:** The expanded player defines a separate palette and hardcoded control colours and sizes instead of the shared tokens ([player-reference.css](src/player-reference.css:2), [player-reference.css](src/player-reference.css:199)). Map these to the current fusion tokens while retaining the turntable’s distinctive artwork.

## Playback and listening-memory pipeline

- **High — compacted history disappears when a day also has raw events.** Drive compaction keeps the newest 2,000 raw events and summarizes older ones. `dropShadowedSynthetic` then removes *all* summaries for a UTC day if any raw event exists on that day ([playbackLogSync.js](src/services/playbackLogSync.js:80), [playbackLogSync.js](src/services/playbackLogSync.js:122)). A partially compacted day therefore loses its summarized plays and skips from the merged history used by recommendations and DJ. Track which raw events are represented in each summary, or merge aggregates without discarding the entire day.
- **High — play counts measure position, not listening time.** Seeking past 30 seconds—or halfway through a short track—can increment the play count immediately ([App.jsx](src/App.jsx:1812)). Conversely, the per-song counted set can suppress a later listen when playback starts beyond two seconds. Accumulate actual played time per playback instance, excluding seeks, and reset it on each new instance.
- **Medium — manual DJ selections are relabelled as DJ picks.** The hook intentionally prioritizes a manual queue item, but `planDjTransition` overwrites its picker with `dj` ([useAdaptiveDjMode.js](src/hooks/useAdaptiveDjMode.js:84), [PlaybackController.js](src/services/PlaybackController.js:1240)). A later skip receives the stronger app-pick penalty and can contribute to cooldown. Preserve the original picker for manual tracks.
- **Medium — learned time-of-day features are calculated incorrectly.** Modulo applies after multiplication by `2π`, so midnight does not produce the expected `(cos, sin) = (1, 0)` ([behaviourLearning.js](src/services/behaviourLearning.js:346)). Normalize the hour first, then multiply by `2π`; retrain affected learned weights.
- **Medium — compaction drops DJ completions and provenance.** Summaries count starts, ordinary completions and skips, but omit `dj-transition` and reconstruct starts and skips without picker details ([playbackLogSync.js](src/services/playbackLogSync.js:45), [playbackLogSync.js](src/services/playbackLogSync.js:95)). Older DJ listening consequently loses completion and app-pick signals. Preserve the aggregates needed by listening memory, including picker and qualifying DJ completion.

**Priority:** Fix history compaction and actual listening-time counts first; then preserve manual-pick provenance and queue order in DJ mode; finally correct and retrain the time-of-day model and align the player styling.

