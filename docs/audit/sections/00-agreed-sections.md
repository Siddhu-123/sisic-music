# Round 2 findings

- **Ready count:** “SYNCED” and Home’s “tracks ready” use the same `driveReadySongs.length`. `App.jsx:2634–2639` renders SYNCED; `App.jsx:2701` passes that count to `TasteDeckHud`, which displays it at `TasteDeckHud.jsx:107`. Home’s `songs` prop is a different list (`effectiveAllSongs`, `App.jsx:2764–2766`), but it does not supply the ready count.
- **Missing energy:** Haiku is right for an explicit `null`: `Number(null)` is `0`, so the HUD shows `0%` (`galaxyService.js:607, 660`; `ConstellationView.jsx:1460`). `undefined` or a nonnumeric value becomes `NaN` and is hidden by the `energyPct !== null` check. Luna’s claim that `null` is hidden was incorrect.
- **Zoom at 101%:** The label rounds the zoom state to a whole percentage (`ConstellationView.jsx:1432–1434`). Wheel and pinch inputs clamp the zoom, then store the value rounded to two decimal places (`:681, 691–696, 1122–1138`); a stored value of `1.01` displays as `101%`. The source does not support Haiku’s stale-write explanation: zoom inputs are clamped (`:15–18, 1058–1062`).
- **Galaxy totals and cap:** Galaxy receives `galaxySongs`, a duplicate-filtered effective metadata library (`App.jsx:922–930, 3021–3023`), while Ready uses `driveReadySongs` (`:978–997`). Its “unanalysed” count is `songs.length - best.items.length` when audio mode is selected (`galaxyService.js:32–52`), and the view displays that value at `ConstellationView.jsx:1378–1379`. The 5,000-song cap exists (`:10`), but it does not affect a 2,899-song input.
- **Sections Haiku missed or left uninspected:** playlists drawer, top bar and sync/import status, Ready/library and metadata views, storage dashboard, playlist picker and delete/confirmation flows, Taste Profile, expanded player/turntable, song info/review, recommendations, and transient toast/actions. These are covered in the final inventory below.

# Final agreed section list

1. Sign-in and setup — `src/App.jsx:2458` (`LoginScreen`).
2. Desktop sidebar/navigation rail — `src/App.jsx:2464`.
3. Mobile navigation and More menu — `src/App.jsx:3369`.
4. Top bar — `src/App.jsx:2694` (`StudioTopBar`).
5. Sync banner and import status — `src/App.jsx:2720` (`SyncBanner`); `src/components/ImportStatusPanel.jsx:12`.
6. Home / Taste Deck / DJ — `src/App.jsx:2762` (`TasteDeckHud`).
7. Playlists drawer — `src/App.jsx:2644`.
8. Explore — `src/App.jsx:2882` (`ExploreView`).
9. Ready / Library / playlist and metadata views — `src/App.jsx:2900`; routes in `src/hooks/useHashRoute.js:1`.
10. Duplicates — `src/App.jsx:2981`.
11. Galaxy — `src/App.jsx:3018` (`ConstellationView`).
12. Drive Tasks / Downloads — `src/App.jsx:2853` (`MacWorkerTasksPanel`, `DownloadStatusPanel`).
13. Storage dashboard — `src/App.jsx:3037`.
14. Taste Profile — `src/App.jsx:3331` (`TasteProfileModal`).
15. Queue panel — `src/App.jsx:3224` (`QueuePanel`).
16. Player bar — `src/App.jsx:3270` (`PlayerBar`).
17. Expanded player / turntable — `src/components/ExpandedPlayer.jsx:1`; `src/components/Turntable.jsx:725`.
18. Equalizer — `src/App.jsx:3297` (`EqualizerModal`).
19. Song info — `src/App.jsx:3231` (`SongInfoPanel`).
20. Song review — `src/App.jsx:3257` (`SongReviewPanel`).
21. Recommendations / More Like This — `src/App.jsx:3315` (`RecommendationsModal`).
22. Playlist picker — `src/App.jsx:3095`.
23. Delete playlist, confirmation, song actions, and toast — `src/App.jsx:3294–3295, 3355`; `src/components/DeletePlaylistModal.jsx:1`.

