# Fix Report — Round 2 (`verify-numbers.md`)

## Fixes Applied

- **Row 7 / Remaining #8 — Unnamed missing count in Drive summary** -> [src/App.jsx](src/App.jsx#L2818): Changed `N missing` to `N playlist song(s) not in Drive`.
- **Row 8 / Remaining #8 — Weak deleted count label in Drive summary** -> [src/App.jsx](src/App.jsx#L2822): Changed `N songs` to `N deleted song(s)`.
- **Row 13 / Remaining #9 — Duplicate removal button population mismatch** -> [src/App.jsx](src/App.jsx#L3115-L3125): Relabeled `Remove duplicates (N)` to `Remove N removable duplicate(s)` with an explanatory `title` noting the Drive-stored subset.
- **Row 15 / Remaining #1 — Missing Drive usage showing `0 B` / `0 MB` or fake free space** -> [src/App.jsx](src/App.jsx#L223-L236), [src/App.jsx](src/App.jsx#L2826-L2833), [src/App.jsx](src/App.jsx#L3167-L3178): Guarded `driveQuota.usageBytes` and `driveQuota.limitBytes` with `parseFiniteNumber` (rejecting `null`, `undefined`, blank strings, and `NaN` so missing values render `'Unknown'` instead of computing `limitBytes - null` or `'0 MB'`), and updated `formatBytes` to return `'—'` for non-finite/missing inputs and `'0 B'` for real `0`.
- **Row 16 / Remaining #10 — Unnamed `Ready loose` population** -> [src/App.jsx](src/App.jsx#L3179): Renamed `Ready loose` to `Ready tracks not in a playlist`.
- **Row 18 / Remaining #11 — `NaN%` in medium-confidence Drive match confirm dialog** -> [src/App.jsx](src/App.jsx#L1680-L1686): Guarded `found.similarity?.score` with `parseFiniteNumber` and only appended the `Confidence:` line when finite.
- **Row 23 & 24 / Remaining #2 — `ImportStatusPanel` missing progress defaulting to `0%` and bare `N active`** -> [src/components/ImportStatusPanel.jsx](src/components/ImportStatusPanel.jsx#L29-L78): Updated header label to `N active job(s)`, and switched both import and embedding progress bars to `toProgressPct(job.progress)`; when `null`, omits `aria-valuenow` and the filled progress bar `<span />`, setting `title="—"`.
- **Row 30 / Remaining #4 — Second ready count in Galaxy filter chips** -> [src/components/views/ConstellationView.jsx](src/components/views/ConstellationView.jsx#L427-L428), [src/components/views/ConstellationView.jsx](src/components/views/ConstellationView.jsx#L1325-L1334): Removed the local `readyCount` calculation and used `totalReadyCount` (`libraryStats.ready`) for the `Ready tracks` filter chip.
- **Row 35 & 36 / Remaining #6 & #13 — Bare counts on Galaxy category and cluster chips** -> [src/components/views/ConstellationView.jsx](src/components/views/ConstellationView.jsx#L1420), [src/components/views/ConstellationView.jsx](src/components/views/ConstellationView.jsx#L1447): Updated visible labels to `{label} · N track(s)`.
- **Row 37 & 38 / Remaining #7 — Honest, spread-out calibrated percentile scores with no 99 ceiling** ->
  - [src/services/matchCalibration.js](src/services/matchCalibration.js#L18-L96): Added `parseFiniteNumber`, `toProgressPct`, `formatPercentOrDash`, `createPercentileRanker`, `percentileRankFromSorted` (midpoint percentile rank `0..100` with no 99 ceiling), `calibrateRawCosineFallback` (`[0, 100]` with no 99 ceiling), and `formatPercentile` (`0th pct`..`100th pct`); kept `calibrateMatchCosine` unchanged for existing callers/tests.
  - [src/services/galaxyService.js](src/services/galaxyService.js#L543-L702), [src/services/galaxyService.js](src/services/galaxyService.js#L737-L883): Computed `focusPct` as the percentile rank of un-clamped `rawFocus` scores (with current track ranked first and skipped tracks ranked below non-skipped tracks, reaching `100` without a 99 cap); computed `similarityPct`/`matchPct` once per current anchor track as the percentile rank of cosine similarity across all mapped candidates (`[0, 100]`); calibrated `soundMatchPct` and `seamMatchPct` in `describeGalaxyTrackAndTransition` via percentile rank across `points` when provided (with `[0, 100]` raw cosine fallback when no pool is passed); formatted `formatNextPathValue` using `formatPercentile`.
  - [src/components/views/ConstellationView.jsx](src/components/views/ConstellationView.jsx#L549-L553), [src/components/views/ConstellationView.jsx](src/components/views/ConstellationView.jsx#L1621-L1725): Passed `points` to `describeGalaxyTrackAndTransition`, rendered `formatPercentile` on `Sound`, `Seam`, `NEXT CONSTELLATION PATH`, and hover tooltips (`taste focus` and `closest`), and documented the percentile rank calibration in tooltips.
- **Row 49 / Remaining #13 — Download tab counts without population label** -> [src/components/DownloadStatusPanel.jsx](src/components/DownloadStatusPanel.jsx#L61-L73): Added `title` (`N song(s) in <tab>`) and `.navigation-sr-only` population text (`song`/`songs`).
- **Row 50 / Remaining #12 — Playlist tile count fallback to `0`** -> [src/components/PlaylistTile.jsx](src/components/PlaylistTile.jsx#L12-L17): Used `parseFiniteNumber(playlist.count)` falling back to `playlist.songKeys.length` only when an array, and rendering `'—'` when missing (real `0` remains `0 songs`).
- **Row 56 / Remaining #13 — Explore facet counts without population label** -> [src/components/ExploreView.jsx](src/components/ExploreView.jsx#L201-L228): Added `title` and `.navigation-sr-only` text (`song(s) in this genre` / `song(s) with this mood`) on genre and mood chips.

## Tests Added / Updated

- [src/services/matchCalibration.test.js](src/services/matchCalibration.test.js): Added tests for `createPercentileRanker`, `percentileRankFromSorted` (0..100 spread, no 99 cap, ties, out-of-range, NaN/empty), `calibrateRawCosineFallback`, `formatPercentile`, `parseFiniteNumber`, `toProgressPct`, and `formatPercentOrDash`.
- [src/services/galaxyService.test.js](src/services/galaxyService.test.js#L195-L335): Updated `describeGalaxyTrackAndTransition` and `formatNextPathValue` assertions for un-capped `100` and percentile formatting, and added tests verifying percentile rank calibration across 120 mapped tracks for `soundMatchPct`, `seamMatchPct`, `similarityPct`/`matchPct`, and `focusPct`.

## Not Fixed and Why

- **Row 25 / Remaining #5 (`TasteDeckHud.jsx:41, 52, 124`)**: Not done — `TasteDeckHud.jsx` is outside allowed files (being edited by another worker).
- **Row 27 / Remaining #3 (`TasteDeckHud.jsx:341, 488`)**: Not done — `TasteDeckHud.jsx` is outside allowed files (being edited by another worker).
- **Remaining #14 (`Turntable.jsx:128`, `ProgressSlider.jsx:50`)**: Not edited — outside allowed files. Checked `getSongEmbedding` in `src/services/tasteEmbeddingService.js:89-93` and confirmed metadata embeddings are L2-normalized to unit length.

## Verification

- `node --test src/services/*.test.js src/*.test.js tests/*.test.js src/hooks/*.test.js`: 590 tests, 589 passed, 0 failed, 1 skipped (pre-existing Python `embedding-service` test when `fastapi`/`httpx`/`numpy` are absent from default `python3`).
- `npx eslint src`: Passed (exit code 0).
