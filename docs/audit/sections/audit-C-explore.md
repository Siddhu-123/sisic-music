## Section: Explore

### Numbers

- **Genre and mood chips:** `facet.count` is counted once per song per inferred or metadata facet, from `browseSongs` (`ExploreView.jsx:216,225`; `exploreService.js:157–175`). Correct as *facet membership* counts; facets overlap, so their counts should not be added together as a library total.
- **Search results:** `${filteredSongs.length}` counts all songs matching the search and filters (`ExploreView.jsx:260`). Correct as a total, but only the first 48 render (`:267`), with no way to reveal the rest.
- **Mix cards:** `mix.songs.length` (`ExploreView.jsx:311`) is the generated list size, not the library size. Correct. The service caps several mixes at 12 (`exploreService.js:247–264`).
- **Genre shelves:** `shelf.count` is the total facet count, while each shelf shows at most 10 songs (`ExploreView.jsx:22–25,319`). The count is correct for the catalogue, but the displayed rail is capped.
- **Flow mixes:** “3-hour flow” passes `minutes: 180` (`ExploreView.jsx:244`; `mixEngine.js:213–231`). The duration cap can be exceeded when tracks have missing or zero duration, because those tracks add nothing to the running total (`mixEngine.js:9,226–230`). Exclude unknown-duration tracks or show the computed duration and mark it approximate.
- **Initial infinite-radio queue:** `startRadio` returns the seed plus up to 49 generated songs (`infiniteRadio.js:8–21`). Correct as an initial queue cap; it may be shorter when the vector-backed pool is small.

### Bugs (UI + pipeline)

- **Medium — stale personalized mixes after metadata edits:** The cache signature includes song key, Drive ID, genre, year and duration (`ExploreView.jsx:93–113`), but omits fields used to rank or label mixes, including track, artist and play count (`exploreService.js:40–48,193–198,228–245`). A metadata or play-count update can therefore leave the old mixes cached. Include every ranking dependency or key the cache to a library revision.
- **Medium — hidden search results:** The total at `ExploreView.jsx:260` can exceed the 48 rendered at `:267`; there is no pagination or “show more.” Add paging or disclose “Showing 48 of N.”
- **Low — missing energy treated as zero in flow ordering:** `Number(null)` becomes `0` at `mixEngine.js:63`. `flowPath.js:42–44,57` then treats it as a real energy value when calculating transitions. Preserve missing energy as `null` so the transition logic applies its missing-data fallback.

### Linking

- No broken destinations found. Explore’s song cards receive the shared artist, album and genre navigation callbacks (`App.jsx:2478–2510`); selected mixes expose “Clear mix” (`ExploreView.jsx:262`). Mix playback is passed to the app’s play handler (`:172–186`).

### Consistency

- The hero, search field and chips have fusion styling overrides, but the filter panel and mix cards retain older inset/raised shadows and 20/18px radii (`App.css:5690,5706–5708`). Align those surfaces with the fusion panel, border and radius tokens.

## Section: Recommendations / More Like This

### Numbers

- **Recommendation count:** The modal requests up to 12 vector neighbors and uses a 12-song fallback (`RecommendationsModal.jsx:22,30`). Correct as a display cap; fewer appear when fewer candidates are available.
- **“% match”:** The badge clamps raw cosine similarity to `[0,1]` and multiplies by 100 (`RecommendationsModal.jsx:78,86`). This is not a calibrated match percentage. The primary Gemma/Fusion vectors and the fallback metadata vectors come from different embedding spaces (`gemmaVectors.js:427–459`; `tasteEmbeddingService.js:139–156`). Label it as a similarity score, or calibrate both sources before presenting a percentage.
- **Impression keys:** The modal logs the shown recommendation keys, capped at 50 (`RecommendationsModal.jsx:34–42`; `App.jsx:1954–1955`). Correct; the displayed list is capped at 12.

### Bugs (UI + pipeline)

- **Medium — preferred vectors may miss the selected song:** The modal calls `loadPreferredSongVectors()` without its `seedKey` (`RecommendationsModal.jsx:17`). The loader can return the first non-empty model’s rows, even when the selected song only has a vector in a lower-priority model (`gemmaVectors.js:58–70`). Pass `seedKey` so the loader selects the preferred model containing that song.
- **Low — premature empty state:** While the vector lookup is pending, an empty metadata fallback renders “No recommendations found” (`RecommendationsModal.jsx:32–33,72–74`). Show a loading state until the lookup settles.

### Linking

- The song-card, player-bar and song-info actions all open the modal with the selected song (`App.jsx:2425–2434,3248,3287`). Play starts the chosen song; queue actions add one or all recommendations and close the modal (`RecommendationsModal.jsx:88–127`). No broken targets found.

### Consistency

- **Low — badge uses a legacy green tint:** `.similarity-badge` uses `rgba(46, 204, 113, 0.12)` while fusion’s accent is cyan (`App.css:4839–4845`; `obsidian-studio.css:6–18`). Use the fusion accent token and a matching translucent token.

### Prioritised fixes

1. Pass the seed key into the preferred-vector loader.
2. Make the Explore cache signature cover all ranking inputs.
3. Make search pagination and the 3-hour duration behavior match their displayed totals.
4. Clarify similarity scores and align the remaining legacy styles with fusion tokens.