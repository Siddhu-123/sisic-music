# Fix report: Explore and More Like This (fx-explore)

## Fixes (audit item -> file -> change)
- Explore cache signature covers all ranking inputs (Medium, stale mixes) -> `src/services/exploreCache.js` new `songRankingSignature` hashes every field of every song record; `src/components/ExploreView.jsx` `songSignature` now uses it (was 5 fields).
- Search results hidden beyond 48 (Medium) -> `src/services/exploreService.js` new `EXPLORE_PAGE_SIZE` and `pageExploreSongs`; `ExploreView.jsx` pages results with a "Show more (N left)" button, paging resets per filter/search key; header reads "Showing X of Y matching songs in your library" when more remain.
- 3-hour flow exceeds budget (Low/Medium) -> `src/services/mixEngine.js` `buildLongMix` drops tracks with unknown or zero duration and no longer lets the first track bypass the budget.
- Missing energy treated as 0 (Low) -> `src/services/mixEngine.js` `flowItem` keeps null/undefined/'' energy as `null`; `flowItem` is now exported for tests.
- Preferred vectors miss the selected song (Medium) -> `src/components/RecommendationsModal.jsx` calls `loadPreferredSongVectors(seedKey)`.
- Premature empty state (Low) -> `RecommendationsModal.jsx` shows "Finding similar songs…" (role=status) while lookup is pending and no fallback exists.
- "% match" is not calibrated (Numbers) -> `RecommendationsModal.jsx` label is now "N% similar", with a title tooltip saying it is cosine similarity scaled to 0-100%, not a calibrated match rate; missing score renders "—".
- Legacy inline styles in Explore JSX -> no legacy style values found in `ExploreView.jsx` (only the dynamic `--mix-hue` variable). Nothing changed.

## Tests added or adjusted
- `src/services/exploreCache.test.js`: songRankingSignature is stable, changes on each ranking input (track, artist, album, playCount, lyrics, energy, deleted, etc.), and separates null/0 and '1'/1.
- `src/services/exploreService.test.js`: pageExploreSongs totals, shown count, hasMore, and bad-limit handling.
- `src/services/mixEngine.test.js`: buildLongMix never exceeds budget and skips unknown-length tracks; flowItem energy null handling.
- `src/services/gemmaVectors.test.js`: seed-less loader returns a model without the selected song (guards the modal's seed-key call); seeded call selects the right model.

Verification: `node --test src/services/*.test.js src/*.test.js tests/*.test.js src/hooks/*.test.js` -> 559 tests, 558 pass, 0 fail (1 skipped). `npx eslint src` exit 0.

## Not fixed
- `.similarity-badge` green tint (`App.css:4839-4845`) and Explore filter/mix card shadows and radii (`App.css:5690,5706-5708`): these live in App.css, which is outside this worker's file list.
- `RecommendationsModal.jsx` `ListPlus` inline `style={{ marginRight: '6px' }}`: a hard-coded px, not a token; left as is because no matching token was verified.
- Shelf rails show at most 10 songs while the subtitle shows the catalogue count (audit says the count is correct; not in the prioritised fixes).
- Modal rendering has no automated test (no JSX test harness in the required globs); the seed-key change is covered only through the loader test.
- Time-based ranking (`now`) is not part of the cache key; it is a deliberate choice, since the key would otherwise change every render.
- Not committed (per CLAUDE.md).
