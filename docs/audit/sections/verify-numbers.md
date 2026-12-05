# Number audit: integrate/consistency worktree (fusion-recs)

Worktree: <repo>
Canonical source: src/services/libraryStats.js `computeLibraryStats` (library, ready, duplicates, analysed), built in src/App.jsx:975 and passed as `libraryStats`.
Static read only. Nothing was run, no tests executed, no files edited.

## Original symptoms

| Symptom | Status | Evidence |
|---|---|---|
| "Duplicates (4)4" | FIXED | App.jsx:2600 title/aria-label is `Duplicates (N)` once; visible rail label is `item.label` (App.jsx:2612); count only in badge App.jsx:2615 |
| Galaxy "1,839 OF 2,899" | FIXED | ConstellationView.jsx:1243 `points.length of totalReadyCount`; totalReadyCount = `libraryStats.ready` (ConstellationView.jsx:427); App.jsx:3123 passes libraryStats |
| "1,060 unanalysed" wording | FIXED | No "unanalysed" string left in src. studioDisplay.js:16-22 now `N of M ready tracks analysed`, with `analysed` from libraryStats (App.jsx:2766) |
| Next-path matches all 99% | PARTLY FIXED | galaxyService.js:770,772 now `(cos+1)/2*100` on normalized vectors (gemmaVectors.js normalizeVector). Still clamped at 99 (ceiling). Taste HUD precision list uses calibrateMatchCosine clamp 1..99 (matchCalibration.js:15, TasteDeckHud.jsx:236) |
| "Energy: 0%" for missing energy | FIXED | galaxyService.js:783 returns null when `parseOptionalNumber` is null (galaxyService.js:200-205); ConstellationView.jsx:1610 renders only when `!== null`. Tests: galaxyService.test.js:204-213 |
| Zoom 101% | FIXED (by code reading) | Display is `zoomPct` synced from real zoom (ConstellationView.jsx:418-421); resetView calls `syncZoomPct(1)` (ConstellationView.jsx:1097). Runtime not checked |
| "Arijit Singh (247)" cluster label | FIXED | Labels never append counts (galaxyService.js:214-320, separator ` · ` only in appendClusterDetail). Legend shows `label · n` (ConstellationView.jsx:1447-1449); no parenthesised count anywhere |

## Number table

| # | Location | Number | Source | Label names population? | Missing can show 0/NaN/99? | Verdict |
|---|---|---|---|---|---|---|
| 1 | App.jsx:1122 | totalSongs (Taste profile) | libraryStats.library | yes ("Library Songs / In your library", TasteProfileModal.jsx:240-242) | no (fallback chain ends at songs.length) | OK |
| 2 | App.jsx:2600, 2615, 3154, 3512 | duplicates | libraryStats.duplicates | yes ("Duplicates") | no | OK |
| 3 | App.jsx:2627, 2714, 2856, 3503 | playlists count | visiblePlaylists.length | yes ("Playlists") | no | OK |
| 4 | App.jsx:2701-2706 | ready (sync counter) | libraryStats.ready | yes ("ready tracks") | no | OK |
| 5 | App.jsx:2766 | analysed (vectorCount) | libraryStats.analysed | yes (studioDisplay.js:18-22) | `!vectorCount` shows Basic label, no 0% | OK |
| 6 | App.jsx:2809 | ready (Drive summary) | libraryStats.ready | yes ("ready track(s)") | no | OK |
| 7 | App.jsx:2813 | missingRequiredSongs "N missing" | playlist songs not in ready set | no (label is "Playlist coverage"; "missing" not a population) | no | PROBLEM (minor) |
| 8 | App.jsx:2817 | driveDeletedSongs "N songs" | deleted list | weak ("songs" under "Deleted history") | no | PROBLEM (minor) |
| 9 | App.jsx:2931 | canonicalRecordCount | downloadJobs.length | yes ("N songs with a queue job", MacWorkerTasksPanel.jsx:13) | formatCount guards | OK |
| 10 | App.jsx:2937 → DownloadStatusPanel.jsx:44 | readyCount | libraryStats.ready | label "Ready" only | formatCount: null → "—" | OK (label weak, not required) |
| 11 | App.jsx:3047-3054 | library-count: ready / songs / readyMatches / catalogueMatches | libraryStats.ready for default; filtered lists otherwise | yes | no | OK |
| 12 | App.jsx:3101-3102 | filtered duplicates of libraryStats.duplicates | canonical | yes | no | OK |
| 13 | App.jsx:3105 | "Remove duplicates (N)" | removableDuplicateSongs (subset with driveFileId, App.jsx:967) | action label, population differs from duplicates | no | PROBLEM (minor) |
| 14 | App.jsx:3149 | Account used | driveQuota.usageBytes | yes | guarded: 'Unknown' / 'Loading…' | OK |
| 15 | App.jsx:3150 | Account free | limitBytes - usageBytes | yes | usageBytes missing → NaN → formatBytes gives "0 B" (App.jsx:225-231) | PROBLEM |
| 16 | App.jsx:3151 | Ready loose | readyFolderSongs (App.jsx:1077) | weak | no | PROBLEM (minor): separate population, label does not say "ready tracks not in a playlist" |
| 17 | App.jsx:3152-3153 | Missing / Deleted blocked playlists | missingRequiredSongs, deletedRequiredSongs | yes-ish ("playlists") | no | OK |
| 18 | App.jsx:1679 | confidence % in confirm dialog | found.similarity.score*100 | yes | `undefined*100` → NaN% | PROBLEM (minor) |
| 19 | App.jsx:1935, 1624-1642, 2184-2186, 2396-2405 | toast counts | local counts | yes (toast text) | no | OK |
| 20 | App.jsx:3232, 3319 | selected playlist count | selectedKeys.length | yes | no | OK |
| 21 | App.jsx:3508 | Queue (N) | player.queue.length | yes | no | OK |
| 22 | App.jsx:256-304 | listening stats (computeStats) | events/songs | not checked: render site not traced | not checked | NOT VERIFIED |
| 23 | ImportStatusPanel.jsx:19,28 | "N active" | job counts | weak (no noun) | no | OK (minor) |
| 24 | ImportStatusPanel.jsx:37,38,51,52 | progress % / aria-valuenow | `(job.progress \|\| 0)*100` | label is aria only | missing progress → 0% | PROBLEM |
| 25 | TasteDeckHud.jsx:124 | ready tracks pill | libraryStats.ready ?? readyCount (default 0, TasteDeckHud.jsx:41) | yes | fallback 0 when prop absent (App always passes libraryStats, so not reached in practice) | PROBLEM (minor) |
| 26 | TasteDeckHud.jsx:269 | match % | calibrateMatchCosine (1..99 clamp) | n/a | null → "—" | OK (99 ceiling, see #37) |
| 27 | TasteDeckHud.jsx:341, 488 | cluster pct bar | `Math.round((interest.weight \|\| 0) * 100)` | no ("%" with no "of what") | missing weight → 0% | PROBLEM |
| 28 | TasteDeckHud.jsx:459-461 | active clusters / sessions | counts | yes | no | OK |
| 29 | ConstellationView.jsx:426-427 | readyCount (songs.filter) and totalReadyCount = libraryStats.ready ?? songs.length | mixed | yes | no | see #30 |
| 30 | ConstellationView.jsx:1323-1326 | "Loaded (N)", "Ready tracks (readyCount)" filter chip | local readyCount from `songs` prop, not libraryStats.ready | yes | no | PROBLEM: second ready count on the same screen |
| 31 | ConstellationView.jsx:1330 | "Ready tracks (totalReadyCount)" | libraryStats.ready | yes | no | OK |
| 32 | ConstellationView.jsx:1243-1244 | "X of Y ready tracks mapped", sampled | points / libraryStats.ready | yes | no | OK (fixes Galaxy symptom) |
| 33 | ConstellationView.jsx:1231 | "Mapped by how N ready tracks sound" | galaxy.audio.count (galaxyService.js:40-48) | yes | no | OK |
| 34 | ConstellationView.jsx:1351-1353 | Queue glowing (N) | topGlowingSongs | yes | no | OK |
| 35 | ConstellationView.jsx:1416-1418 | category chip `label · N` | catSongs.length | only in title tooltip, not in visible text | no | PROBLEM (minor) |
| 36 | ConstellationView.jsx:1443-1451 | cluster chip `label · N`, "Avg. focus N%" | clusterSongs.length, stats.sumFocus/count | yes in title; visible "· N" unnamed | avgFocusPct guarded (null → hidden) | PROBLEM (minor): visible count unnamed |
| 37 | galaxyService.js:770, 772 | soundMatchPct, seamMatchPct | `((cos+1)/2)*100` clamped [0,99] | yes (ConstellationView.jsx:1621, title "Transformed cosine similarity") | null → hidden; ceiling 99 | PROBLEM (minor): clamp hides exact top match at 100; see fix |
| 38 | galaxyService.js:559 | focusPct | clamped [5,99] | yes (tooltip) | null → hidden | PROBLEM (minor): same 99 ceiling |
| 39 | ConstellationView.jsx:1610 | Energy % | galaxyService.js:783 | yes ("Energy") | null → hidden | OK |
| 40 | ConstellationView.jsx:1459, 1464, 1478 | eligible / sampled / excluded / tags counts | local counts | yes | no | OK |
| 41 | ConstellationView.jsx:1510, 1523, 1589, 1698 | cluster / category track counts | local | yes | no | OK |
| 42 | ConstellationView.jsx:1570-1572 | zoom % | zoomPct from real zoom, reset to 100 (1097) | yes (aria/title) | no | OK |
| 43 | TasteProfileModal.jsx:241 | Library Songs | libraryStats.library | yes | no | OK |
| 44 | TasteProfileModal.jsx:396, 453 | listening signals, taste count | local | yes | no | OK |
| 45 | TasteProfileModal.jsx:614-617, 631 | external history events, Spotify/YTM matches, edges | external pack | yes | `?.` guards, no fake 0 | OK |
| 46 | TasteProfileModal.jsx:152 | merged events / likes import message | result | yes | no | OK |
| 47 | MacWorkerTasksPanel.jsx:5, 32-36 | Remaining / Queued / Active / Needs review / Other | tasks lists | yes | formatCount: non-finite → "—" | OK |
| 48 | DownloadStatusPanel.jsx:6, 44-47 | Ready / Queued or active / Manual / Not queued | lists | yes | formatCount | OK |
| 49 | DownloadStatusPanel.jsx:71 | tab counts `item.songs.length` | local | no (tab label only) | no | PROBLEM (minor) |
| 50 | PlaylistTile.jsx:11, 38 | "N songs" | `playlist.count ?? songKeys.length ?? 0` | yes | missing → "0 songs" | PROBLEM (minor) |
| 51 | SongInfoPanel.jsx:141 | Play count | song.playCount | yes | non-finite → "—" | OK |
| 52 | SongReviewPanel.jsx:142, 208 | N to review; match % | local; score guarded `> 0` | yes | guarded | OK |
| 53 | QueuePanel.jsx:58, 225 | queue counts | local | yes | no | OK |
| 54 | RecommendationsModal.jsx:86 | similar % | score; null → "—" (RecommendationsModal.jsx:82-86) | yes ("% similar") | guarded | OK |
| 55 | studioDisplay.js:45 | bpm | Math.round guarded | yes | null | OK |
| 56 | ExploreView.jsx:203, 212 | facet counts | local | no (facet label only) | no | PROBLEM (minor) |
| 57 | ExploreView.jsx:248-261, 309, 317 | matching songs, shown/total, mix songs, genre shelf | local | yes | no | OK |
| 58 | VirtualSongGrid.jsx:212 | Show more (N remaining) | remainingCount | yes | default 0, hidden when 0 | OK |
| 59 | Turntable.jsx:128, 741, 822 | pitch % | `(pitchModifier-1)*100`.toFixed(1) | yes ("Pitch") | NaN if pitchModifier undefined (not verified) | NOT VERIFIED (minor) |
| 60 | Turntable.jsx:770, 793; ImportStatusPanel aria | aria-valuenow | displayedProgress | aria only | not guarded | NOT VERIFIED |
| 61 | ProgressSlider.jsx:50 | aria-valuetext seconds | duration | aria only | NaN possible if duration NaN | NOT VERIFIED (minor) |
| 62 | componentUtils.jsx:10; Turntable.jsx:48 | mm:ss | guarded | n/a | "0:00" for missing | OK (time, not a stat) |
| 63 | EqualizerModal.jsx:36, 152 | gain / headroom dB | real settings | yes | n/a | OK |

## Remaining PROBLEMS and concrete fixes

1. **Account free shows "0 B" when usage is unknown** (App.jsx:3150). Fix: require `Number.isFinite(Number(driveQuota?.usageBytes))` as the guard, else show `'Unknown'` like "Account used" on line 3149.
2. **Progress bars show 0% for missing progress** (ImportStatusPanel.jsx:37, 38, 51, 52). Fix: compute `const pct = Number.isFinite(job.progress) ? Math.round(job.progress * 100) : null`; when null, omit `aria-valuenow` and the width style (or render indeterminate) and label "—".
3. **Taste cluster pct shows 0% for missing weight** (TasteDeckHud.jsx:341, render 488). Fix: `pct: Number.isFinite(interest.weight) ? Math.round(interest.weight * 100) : null`; at render show `'—'` when null.
4. **Second ready count on the Galaxy filter** (ConstellationView.jsx:426, 1323-1326). Fix: replace `readyCount` in the filter chip with `totalReadyCount` (libraryStats.ready) so every "ready" number on the screen is the same population; keep `songs.length` for "Loaded".
5. **Ready-count fallback 0 in TasteDeckHud pill** (TasteDeckHud.jsx:41, 52, 124). Fix: default `readyCount = null` and render `'—'` when `effectiveReadyCount` is null.
6. **Galaxy chips show a bare count** (ConstellationView.jsx:1418 category chip, 1447 cluster chip). Fix: visible text `label · N mapped` (or `N tracks`), so the population is in the label, not just the tooltip.
7. **Match % ceiling at 99** (galaxyService.js:559, 770, 772; matchCalibration.js:15). A real top match is shown as 99%, which is the symptom family the contract forbids. Fix: clamp to [0, 100] for soundMatchPct/seamMatchPct, and let calibrateMatchCosine clamp to [0, 100], or document the cap in the title. Add a test that cos=1 gives 100.
8. **Unnamed populations in Drive summary** (App.jsx:2813, 2817). Fix: `N playlist songs missing from Drive` and `N deleted songs`.
9. **"Remove duplicates (N)" uses a different population** (App.jsx:3105, list at 967). Fix: label `Remove N removable duplicates` or base the count on `libraryStats.duplicates` when all are removable, and state the subset in the label.
10. **"Ready loose" is an unnamed population** (App.jsx:3151). Fix: `Ready tracks not in a playlist`.
11. **Confidence % can be NaN** (App.jsx:1679). Fix: append the Confidence line only when `Number.isFinite(found.similarity.score)`.
12. **Playlist count falls back to 0** (PlaylistTile.jsx:11). Fix: when no count is known, hide the subtitle or show `'—'`.
13. **Visible counts without population on facets and download tabs** (ExploreView.jsx:203, 212; DownloadStatusPanel.jsx:71; ConstellationView.jsx:1447). Fix: add a title or sr-only text naming the population, e.g. "songs in this genre".
14. **Not verified, need a runtime or deeper read**: computeStats render site (App.jsx:256-304), Turntable pitchPercent when pitchModifier is missing (Turntable.jsx:128), ProgressSlider duration NaN (ProgressSlider.jsx:50), and whether the metadata-tag embedding (getSongEmbedding) is normalized, which decides whether the Tags-space dot is a true cosine.

## Tests

Existing tests that cover the fixes: `src/services/libraryStats.test.js`, `src/services/galaxyService.test.js:190-213` (energy null/zero, sound match > 90). No test covers the Duplicates title, the Galaxy header string, or the cluster chip text. The fixes above need tests (node:test) for the renders that are pure functions, e.g. a `formatPercentOrDash` helper.
