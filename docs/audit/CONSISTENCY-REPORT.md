# Sisic Music owner’s report

## 1. Totals

- **Sections agreed:** 23.
- **Section audits:** 8 reports, A–H. The related fix commits credit Gemini Hydrogen for A, B, D, E, F, G and H, and Haiku for C. A later review is credited to Codex gpt-6.1-terra. The audit files do not separately record each auditor’s identity.
- **Fix rounds:** 2, including the second number-consistency round.
- **Commits:** 19 in `fd63c0b..HEAD`.
- **Tests:** 552 passing at `fd63c0b` → 595 passing now (+43), 0 failing, 1 skipped. ESLint and `vite build` pass.
- **Bugs fixed, split UI vs pipeline/data:** The files do not give a deduplicated total or a UI/data split. Fix reports overlap in scope, so an exact split cannot be derived without inventing a count.

## 2. The 23 sections

| Section | What was inconsistent or wrong | What was fixed | Why it is consistent now |
|---|---|---|---|
| 1. Sign-in and setup | Setup copy could drift from the actual missing configuration. | Copy now derives from `setupStatus.missing`. | The text uses the configured missing-items list. |
| 2. Desktop sidebar / navigation rail | Duplicates count appeared twice as `Duplicates (4)4`. | Removed the count from the label; kept the badge. | The count is shown once from canonical `libraryStats.duplicates`. |
| 3. Mobile navigation / More menu | Counts and navigation needed alignment with the other views. | Wired duplicate, playlist and queue counts to shared values. | Uses `libraryStats.duplicates`, `visiblePlaylists.length` and `player.queue.length`. |
| 4. Top bar | Ready and analysed counts and shortcut text could differ across surfaces. | Wired shared stats, unified “analysed” spelling and made the shortcut platform-aware. | Ready and analysed use `libraryStats.ready` and `.analysed`. |
| 5. Sync banner / import status | Stale errors, misleading fallback text and truncated job lists could confuse status. | Cleared errors after success; added active-job counts and overflow hints; made missing progress indeterminate. | Status uses current action and job state; absent progress no longer appears as 0%. |
| 6. Home / Taste Deck / DJ | Deleted or duplicate tracks and unplayable tracks could enter ranking; missing taste or energy data could look real. | Filtered the eligible set, removed the all-songs fallback, added no-taste and energy-unavailable states, and aligned cluster calculations. | Ranking uses eligible library tracks; cluster shares use interest weights; energy stays distinct from engagement. |
| 7. Playlists drawer | Drawer count and displayed playlist counts needed to match other views. | Aligned its count and playlist song totals with shared values. | Uses `visiblePlaylists`; song counts use the canonical visible playlist population. |
| 8. Explore | Search hid results after 48; mixes could exceed the three-hour budget; cached rankings could go stale. | Added paging and honest totals, complete ranking cache signatures, duration limits and population labels. | Counts describe all matches or facet membership; mix duration excludes unknown-length tracks. |
| 9. Ready / Library / playlist / metadata views | Ready and library populations could differ; stale routes and playlist counts could mislead. | Centralized stats, filtered deleted/duplicate/missing tracks consistently, and added route-specific empty states. | Library uses the effective library; Ready uses unique Drive-ready song keys; playlist counts share the visible playlist set. |
| 10. Duplicates | Removal count and list scope could disagree; search and empty-state copy were unclear. | Moved removal to Duplicates, aligned it with removable tracks and improved filtering/copy. | Badge uses all `libraryStats.duplicates`; removal uses the removable Drive-stored subset and labels that scope. |
| 11. Galaxy | `1,839 of 2,899` mixed mapped and library populations; “unanalysed,” 99% ceilings, missing-energy 0%, zoom and cluster labels were misleading. | Scoped Galaxy to ready tracks, clarified map coverage and vector space, fixed similarity, null energy, zoom, cluster labels and artist display. | Mapped counts use Drive-ready tracks; missing means not mapped in the selected space; similarity uses percentile ranking up to 100; absent energy is hidden; cluster percentages are labelled average focus. |
| 12. Drive Tasks / Downloads | Repeated song keys inflated Ready; missing quota could look like zero; queue counts and status labels were unclear. | Deduplicated ready tracks, clarified labels and represented missing quota/progress as unavailable. | Ready uses unique song keys; queue counts describe songs/jobs; unknown quota does not become a real zero. |
| 13. Storage dashboard | Unloaded or unavailable Drive data could appear as zero; “Ready loose” lacked a clear population. | Added loading/unavailable states and renamed the metric “Ready tracks not in a playlist.” | Uses canonical Ready, duplicate and playlist-missing populations; unknown quota remains unknown. |
| 14. Taste Profile | Listening time could show 0 despite completed plays; cluster counts and artist listens could diverge. | Added real-time or labelled estimated listening duration, aligned taste space and corrected per-play counting. | Duration uses deduplicated listening positions or a clearly labelled completed-play estimate; taste shares use the selected compatible vector space. |
| 15. Queue panel | DJ selection could ignore a manual queue reorder. | Aligned manual queue order with the visible upcoming order. | Queue behavior follows the displayed queue sequence. |
| 16. Player bar | Missing duration/progress could produce invalid values. | Added safe defaults and omitted invalid slider text. | Elapsed and total time use the playback progress store; unavailable duration does not produce `NaN`. |
| 17. Expanded player / turntable | Missing pitch or duration inputs could produce `NaN` or `undefined`. | Added finite defaults and guards. | Readouts derive from valid controller settings and progress values. |
| 18. Equalizer | No number inconsistency was recorded; control styling needed alignment. | Unified modal and control styling. | Displayed gains and bands use the selected equalizer settings. |
| 19. Song info | Delete could be offered without a Drive file; song statistics needed consistent sourcing. | Gated Delete and close the panel after deleting the inspected track. | Play count uses the song’s `playCount`; deletion requires a Drive file and non-deleted state. |
| 20. Song review | Loading, missing scores and busy-close states could be unclear. | Added guarded score display and review-state handling. | Missing similarity is not rendered as a fabricated percentage; the displayed score uses the selected candidate. |
| 21. Recommendations / More Like This | Selected tracks could lack vectors in the chosen model; scores were labelled as match rates. | Passed the seed key to vector selection, added a loading state and labelled cosine scores “similar.” | Candidate vectors come from a model containing the seed; similarity is identified as cosine scaled to 0–100, not a calibrated match probability. |
| 22. Playlist picker | Create/save labels and duplicate names could cause confusion. | Distinguished Create from Save and blocked silent name collisions. | Labels reflect picker mode; an existing playlist name is checked before creating. |
| 23. Delete, confirmation, song actions and toast | Delete errors were not surfaced consistently; toast timers could outlive removed toasts. | Passed delete errors to the modal, aligned actions, and cleaned up timers. | Errors use the modal’s current action state; toast lifetime follows shared duration constants. |

## 3. The owner’s numbers and what changed

- **`SYNCED 4,108`** — This is the Drive-ready track count. It now shares the canonical `libraryStats.ready` source with the Ready count and Galaxy’s ready population.
- **`4,108 tracks ready`** — Same population and source as SYNCED, so the two should agree.
- **`MUSIC GALAXY 1,839 OF 2,899`** — Previously compared mapped audio vectors with the broader effective library. Galaxy now receives Drive-ready tracks and reports mapped tracks out of the canonical Ready total.
- **`1,060 unanalysed`** — This was the difference between 2,899 and 1,839, but tracks outside the selected audio-vector group might have vectors in another model or revision. The UI now describes tracks not mapped in the selected sound space.
- **`Duplicates (4)4`** — The count appeared in both the label and badge. The label count was removed; the badge uses `libraryStats.duplicates`.
- **`next-path 99% x4`** — The old cap compressed high similarity scores. Galaxy now percentile-ranks similarities across mapped candidates, with no 99% ceiling.
- **`Energy 0%`** — Explicit `null` had been coerced to zero. Missing energy is now hidden; a real numeric zero remains 0%.
- **`zoom 101%`** — The displayed percentage could diverge from the camera zoom. The readout is synchronized with the zoom state, and reset sets it to 100%.
- **`Arijit Singh (247)` while Vishal Mishra was playing** — Cluster labels could be mistaken for the current artist and count. Cluster labels now identify the cluster and track count; the playing track’s own artist is displayed separately.
- **`cluster %`** — The number lacked a clear population label and missing weights could appear as zero. It now describes average normalized taste focus across mapped tracks in the cluster; missing weights display as a dash.

## 4. Pipeline bugs fixed

- **Playback log:** Compaction now preserves legacy aggregate counts, DJ completions and picker provenance instead of losing earlier history when raw events coexist with summaries.
- **Listening memory:** Counts separate plays within one session; listening minutes deduplicate stop/resume snapshots by playback instance and retain elapsed positions through compaction.
- **Drive:** Ready tracks are deduplicated by song key; playlist coverage uses the Ready set; missing quota fields remain unknown instead of becoming zero.
- **Recommender:** Taste ranking excludes deleted, duplicate and unplayable tracks; selected-song vector lookup uses the seed key; Explore cache keys include ranking inputs; mix generation respects the duration budget.
- **Explore:** Search results page beyond the initial 48; facet and result totals identify their populations; missing energy stays null in flow data.

## 5. Known limits / not verified

- The 23-section verification used a synthetic 8-song library without Drive authentication. Ready was therefore **0** in that run. Those results do not establish the real library’s current counts.
- Real-library counts, including the cited 4,108, 2,899 and 1,839 values, were not confirmed by that verification.
- Galaxy now maps only Drive-ready tracks. Its mapped total may be lower than the full catalogue by design.
- Sign-in/setup was bypassed in the live section check. The possible duplicate Drive sync after login and some SyncBanner precedence behavior remained unverified or outside the fixes.
- The final test report records 595 passed, 1 skipped; the requested current comparison is 609. The reports also record that ESLint passed.