# Fix Report: Canonical `libraryStats` & Shell / Home / Library / Drive / Taste Audits

## Canonical `libraryStats` & Shared Derivations

- Canonical contract -> `src/services/libraryStats.js:192-231` -> Created pure `computeLibraryStats` returning `{ library, ready, duplicates, analysed }`, plus `dedupeValidLibrarySongs`, `dedupeReadySongs`, `dedupeDuplicateSongs`, `resolveActiveAudioSpace`, and `computeListenedSeconds`.
- Canonical stats wiring -> `src/App.jsx:975-985` -> Derived `libraryStats` once from `exploreLibrarySongs`, `driveReadySongs`, `duplicateSongs`, `gemmaVectors`, `deletedSongKeySet`, `duplicateSongKeySet`, and `activeVectorModel`.
- Galaxy & Taste Profile parity -> `src/App.jsx:3121-3130`, `src/App.jsx:3437-3442` -> Passed `libraryStats` as a prop to both `ConstellationView` and `TasteProfileModal`; switched `ConstellationView` `songs` and `onPlaySong` queue input to `driveReadySongs`, and switched `TasteProfileModal` / `RecommendationsModal` `songs` to `exploreLibrarySongs`.

## Audit A (Shell Consistency)

- A.1 Sign-in / setup copy -> `src/components/LoginScreen.jsx:3-15,48` -> Derived build-step configuration copy dynamically from `setupStatus.missing` so setup text stays aligned with configured build variables.
- A.2.1 Duplicates count rendered twice -> `src/App.jsx:2589,2599-2615` -> Removed `(N)` from the `Duplicates` nav label while keeping `.sidebar__rail-badge` with `libraryStats.duplicates.toLocaleString()` (and count in `aria-label`/`title`).
- A.2 Ready / SYNCED counter -> `src/App.jsx:2701-2706` -> Bound sidebar SYNCED counter and `"ready tracks"` label/tooltip to `libraryStats.ready.toLocaleString()`.
- A.3 Mobile nav & More menu -> `src/App.jsx:3497-3513` -> Used `libraryStats.duplicates.toLocaleString()`, `visiblePlaylists.length.toLocaleString()`, and `player.queue.length.toLocaleString()` consistently.
- A.4 Top bar coverage & shortcut -> `src/App.jsx:2761-2769`, `src/components/TasteDeckHud.jsx:33-122`, `src/components/studioDisplay.js:22-30` -> Wired `libraryStats` (`analysed` and `ready`) into `StudioTopBar`, updated ready pill label to `ready track(s)`, replaced hardcoded `⌘K` with `getSearchShortcutLabel()`, and unified spelling to `analysed` in `studioDisplay.js`.
- A.5 Sticky `actionError` never cleared -> `src/App.jsx:504-516,766,1395-1575,2086-2474,2793` -> Cleared `actionError` when Drive sync completes cleanly (`wasSyncingRef` effect + `handleSyncLibrary`), and cleared `actionError` on successful imports, reconcile, queue/review actions, playlist actions, likes, duplicate actions, and song deletes.
- A.5 ImportStatusPanel `'Ready'` fallback & 5-row cap -> `src/components/ImportStatusPanel.jsx:12-56` -> Replaced `'Ready'` fallback with `${totalActive} active` and added `+N more import(s)` / `+N more embedding(s)` hints when lists exceed their visible cap.
- A.7 Playlists drawer count -> `src/App.jsx:2690,2715` -> Formatted drawer count with `visiblePlaylists.length.toLocaleString()`.

## Audit B (Home / Taste Deck)

- B.1 / B.5 Taste Deck excludes duplicates & deleted -> `src/App.jsx:2832-2834`, `src/components/TasteDeckHud.jsx:289-301` -> Passed `exploreLibrarySongs` (non-deleted, non-duplicate) to `TasteDeckHud` and filtered `!song.isDuplicate && !song.isDeleted` inside `TasteDeckHud` before computing `playableSongs`, `unexploredCandidates`, and `upNext`.
- B.2 Precision Tracklist unplayable fallback -> `src/components/TasteDeckHud.jsx:400-406` -> Removed fallback from `playableSongs` to all `songs`; returns `[]` when no playable tracks exist.
- B.3 Unranked fallback & missing taste signal -> `src/components/TasteDeckHud.jsx:239,340-351,430-434,544` -> Returned `[]` from `rankByVector` when no vector target/audio map exists, suppressed `calibratedMatchPct` when `!telemetry.hasSignal`, and displayed `"No taste data yet"` in `PrecisionTracklist` instead of match percentages.
- B.4 Energy fallback to engagement -> `src/components/TasteDeckHud.jsx:142-186,483-501` -> Stopped falling back `energyNorm` to `engagementNorm`; omitted buckets without finite `energy`, hid the amber polyline when fewer than 2 buckets have energy data, and annotated tooltip with `(energy n/a)`.
- B.6 Chill energy threshold & empty-string coercion -> `src/components/TasteDeckHud.jsx:20,378` -> Named `CHILL_ENERGY_THRESHOLD = 0.58` and guarded `song.energy != null && song.energy !== '' && Number.isFinite(Number(song.energy))`.
- B.7 Most Played excludes deleted -> `src/App.jsx:1039-1044` -> Derived `topPlayed` from `exploreLibrarySongs` (deduped, excluding deleted and duplicate songs).
- B.8 Playlist tile count = playlist view count = preview mosaic -> `src/services/libraryViewModel.js:83-135`, `src/db.js:831-857`, `src/App.jsx:991-1020,1143-1144` -> Built canonical `playlistVisibleSongs` excluding missing, deleted, and duplicate songs and fed it to `visiblePlaylists[].count`, `playlistPreviewSongs`, and `librarySongs`; updated `db.js` `buildLibraryRows` `countsByPlaylist` to also exclude missing, deleted, duplicate, and repeated link rows.
- B.9 Recently added sort order -> `src/App.jsx:1221` -> Sorted by `song.createdAt || song.dateAdded || song.updatedAt` instead of `updatedAt` first.
- B.10 Cluster & sparkline palette tokens -> `src/components/TasteDeckHud.jsx:14-19,465,494-496` -> Replaced hardcoded cluster/sparkline hex colors with CSS tokens (`--obsidian-cyan`, `--obsidian-amber`, `--accent-purple`, `--accent-emerald`) and `color-mix`.
- G.20 TasteDeckHud / TasteProfileModal space parity -> `src/components/TasteDeckHud.jsx:303-325` -> Selected taste space via `chooseGalaxySpace` + `packRevision` filtering matching `tastePassportService`.

## Audit E (Library, Playlists, Duplicates, Picker, Delete, Toast)

- E.9 Ready count label & stale/filtered empty states -> `src/App.jsx:2970-3056` -> Named Ready population (`ready track(s)`), added explicit `"Playlist not found"` title/state with `"Back to Ready"` button for stale playlist routes, and added route-specific empty messages for artist/album/genre filters.
- E.9 Dead 3rd argument in `songLinkProps` -> `src/components/songActions.js:17-26` -> Removed dead 3rd argument from `buildRouteHash(metadataPath(type, song))` and guarded null `song` in `songActions`.
- E.10 Remove duplicates count, scope, search, & copy -> `src/App.jsx:967-969,2394,2520-2524,3095-3111` -> Removed `"Remove duplicates"` from Ready/playlist/metadata views, moved it to `VIEWS.DUPLICATES` using `panel-action-btn` and `removableDuplicateSongs.length` (matching what `handleRemoveAllDuplicates` deletes), reused `substringMatchSongs` for trimmed track/artist/album duplicates filtering, and aligned empty-state copy (`"Use Song actions → Duplicate to move a song here."`).
- E.22 Playlist picker mode label & duplicate name guard -> `src/services/libraryViewModel.js:206-277`, `src/App.jsx:2077,3271-3279` -> Distinguished `"Create"` vs `"Save"` labels by mode and prevented silent merge when a new playlist name matches an existing playlist.
- E.23 DeletePlaylistModal error prop -> `src/App.jsx:499,2249-2315,3460-3471`, `src/components/DeletePlaylistModal.jsx:42-88` -> Tracked `deletePlaylistError` in `App.jsx` and passed `error={deletePlaylistError}` to `DeletePlaylistModal`; updated modal close/action buttons to `.icon-btn`, `.panel-action-btn`, and `.btn-primary`.
- E.23 Toast timer cleanup & shared duration constants -> `src/hooks/useToast.js:4-55`, `src/App.jsx:2216` -> Exported `TOAST_DURATIONS` (`default: 3000`, `undo: 6500`) and cleared timers when toasts are evicted via `slice(-4)`.

## Audit F (Drive Tasks / Storage — `App.jsx` items)

- F.12 / F.13 Unique Ready keys & playlist coverage -> `src/App.jsx:942-956,1081-1086,1614` -> Deduplicated `driveReadySongs` by `songKey` and checked `missingRequiredSongs` against `readySongKeySet` (so duplicate-excluded tracks count as missing from Ready while auto-queue skips `duplicateSongKeySet`).
- F.12 / F.13 Loading / unavailable Drive size & quota states -> `src/App.jsx:2803-2821,3147-3154` -> Labelled indexed folder bytes clearly and showed `"Loading…"` / `"Unknown"` instead of `0 MB` when `driveQuota` is unavailable or `driveIndexesLoaded` is false.
- F.12 Canonical queue record count -> `src/App.jsx:2929` -> Passed `(safeLibraryData.downloadJobs || []).length` as `canonicalRecordCount` to `MacWorkerTasksPanel`.

## Audit G (Taste Profile, Song Info, Song Review — `App.jsx` items)

- G.14 Listening Time & external history metrics -> `src/App.jsx:252-313,1110-1128` -> Included `externalHistoryPack?.events` in `librarySummary.metrics` and replaced cumulative event summing with `computeListenedSeconds` so paused plays are not double-counted; passed `libraryStats` and `exploreLibrarySongs` to `TasteProfileModal`.
- G.19 SongInfoPanel Delete gating & close on delete -> `src/App.jsx:1175-1176,2339,3345` -> Gated `onDelete` on `driveFileId` and non-deleted state, and closed `SongInfoPanel` (`setSongInfo(null)`) when deleting the currently inspected track.
- G.20 `reviewSong` deep-link hydration -> `src/App.jsx:496,1178-1185,3360-3362` -> Resolved `rawReviewSong` through `allSongsByKey` / `catalogueByKey` and `mergeJob(..., jobBySongKey)` so `?panel=review&review-songKey=...` deep links and live job refreshes populate full song/job/candidate state.

## Tests Added / Updated

- `src/services/libraryStats.test.js` -> Added tests for `computeLibraryStats`, `dedupeValidLibrarySongs`, `dedupeReadySongs`, `dedupeDuplicateSongs`, and `computeListenedSeconds` (pause + complete deduplication and replays).
- `src/services/libraryViewModel.test.js` -> Added tests for `buildPlaylistVisibleSongs`, `substringMatchSongs`, and duplicate playlist-name validation in `getPlaylistPickerState`.
- `src/db.test.js` -> Added test for `buildLibraryRows` verifying `playlist.count` excludes missing, deleted, duplicate, and repeated link rows.
- `src/components/studioDisplay.test.js` -> Updated `analysed` spelling assertion and added `getSearchShortcutLabel` tests across Apple vs non-Apple platforms.
- `src/components/songActions.test.js` -> Added tests for `songActions` disabled metadata handling and `songLinkProps` clean route hashes.

## Not Fixed & Why (Outside Allowed Files / Runtime Scope)

- `src/hooks/useAuth.js`, `src/components/SyncBanner.jsx`: Double Drive sync after login check, sync summary wording (`useAuth.js:316-352`), and `SyncBanner` precedence/disabled button tweaks were not edited because those files are outside the allowed file list.
- `src/components/views/ConstellationView.jsx`, `src/components/TasteProfileModal.jsx`, `src/services/tastePassportService.js`, `src/services/memoryView.js`, `src/components/EqualizerModal.jsx`, `src/services/audioGraph.js`, `src/components/SongInfoPanel.jsx`, `src/components/SongReviewPanel.jsx`, `src/components/SongCard.jsx`, `src/components/DownloadStatusPanel.jsx`, `src/components/MacWorkerTasksPanel.jsx`, `src/services/GoogleDriveService.js`, `src/hooks/useHashRoute.js`: Internal component/service updates (e.g., Taste Profile negative vector chart, Core Artists count, Fusion space copy, SongInfoPanel Prepare gating/edit-form reset/not-found state, SongReviewPanel busy close guard, DownloadStatusPanel `"Queued or active"` label, SongCard Delete tooltip / Restore label alignment, Drive quota loading inside panels, ConstellationView reading `libraryStats`) live in files outside our allowed file list (handled by parallel audit workers).
- `src/App.css`, `src/obsidian-studio.css`, `src/responsive-ui.css`, `src/navigation.css`: Duplicate CSS rule consolidations, theme token replacements inside CSS, `.song-prototype-stage`, and `.toast-container` / `.playlist-picker` / `.sync-banner` CSS consolidations are outside our allowed file list.
