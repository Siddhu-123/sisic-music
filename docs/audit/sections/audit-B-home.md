# Sisic Music audit, section B: Home / Taste Deck / DJ

Repo: /Users/sidslaptop/dev/sisic music/web-app/.claude/worktrees/fusion-recs
Read-only audit. Files read: src/components/TasteDeckHud.jsx (full), src/App.jsx Home block and derivations, src/components/PlaylistTile.jsx, src/db.js playlist count queries, src/components/studioDisplay.js, src/services/contextualRecommendationService.js (profile and ranking), src/services/tasteInterests.js, src/services/matchCalibration.js, src/services/galaxyService.js (labels), src/services/libraryViewModel.js, src/obsidian-studio.css, src/App.css.
DJ controls are not on Home. They live in src/components/PlayerBar.jsx and PlaybackSettings.jsx (player section H).

## Section: Home / Taste Deck / DJ

### Numbers
- Match % (TasteDeckHud.jsx:210-218 calibratedMatchPct; :401 getMatchPercent). Uses calibrateMatchCosine (matchCalibration.js) which maps cosine to 1..99 per embedding model. Window is lo -0.30 / hi 0.955 for RECS_V4_MODEL, default -0.15 / 0.70. Correct for the model it is given. Canonical concept: the one calibrated match function. Confirm every match % on the site (search results, tiles, Taste Deck) calls the same function with the same model key.
- Cluster % (TasteDeckHud.jsx:299 `pct: Math.round((interest.weight || 0) * 100)`). Correct: tasteInterests.js:127-180 sets weight to share, so the sum is 1. Canonical concept: interest share.
- Active clusters count. Derived from interests list. Correct if it counts only interests above zero. Canonical concept: the interests list from buildContextualTasteProfile.
- Session counts. From sessionizePlaybackEvents, returned as sessionCount in buildContextualTasteProfile (contextualRecommendationService.js:287-482). Consistent with the profile. Canonical concept: sessionCount from profile only.
- Live Taste Model: energy and engagement shown. Fallback at TasteDeckHud.jsx:156 `energyNorm = energyCount > 0 ? ... : engagementNorm`. When no energy data exists, the engagement value is shown under the energy label. This mixes two quantities under one label. Should show "n/a" or a labelled fallback.
- Precision Tracklist (TasteDeckHud.jsx:220-259; studioDisplay.js:33-48). Slices 4 rows. Shows ranked songs. Its input is playableSongs or the full list (see Bug 2).
- Most Played (App.jsx:969-976 topPlayed). Built from allSongs with no deleted filter. Count shown is playCount from raw events. Canonical concept: effectiveAllSongs minus deletedSongKeySet.
- Ready to Play (App.jsx:2835-2843, slice 8). Count matches the top bar Ready count (App.jsx:2694-2715 StudioTopBar, 2634-2639 SYNCED). Consistent.
- Playlist tile count (PlaylistTile.jsx:11 `playlist.count ?? playlist.songKeys?.length ?? 0`). Uses db.js:835-843 and 923-925 raw link count. Playlist detail view uses librarySongs (App.jsx:1090-1102), which omits deletedSongKeySet. So tile and detail can disagree when a song is deleted.
- Recently added (App.jsx:1172-1184) sorts by updatedAt first. Sorting by createdAt would be the correct concept for "added". Unverified: depends on whether the import writes createdAt. Check before changing.
- Continue listening (App.jsx:1186-1192). Not checked for deleted or duplicate filtering.

### Bugs (UI + pipeline)
1. [high] TasteDeckHud.jsx:279 `if (song.driveFileId && !song.isDuplicate && !song.isDeleted) playableSongs.push(song);`
   The input list is effectiveAllSongs (App.jsx:917-919). That list never has isDuplicate or isDeleted set (libraryViewModel.js:26-33 resolveEffectiveLibrarySongs does not set isDuplicate). So the filter is a no-op. Duplicates and deleted songs can enter the taste ranking and the Precision Tracklist.
   Fix: filter with duplicateSongKeySet and deletedSongKeySet (App.jsx) before passing songs, or set the flags in resolveEffectiveLibrarySongs.

2. [high] TasteDeckHud.jsx:370 `rankContextualSongs(playableSongs.length ? playableSongs : songs, ...)`
   If playableSongs is empty, the ranker silently receives all songs, including songs with no driveFileId. Result: the Taste Deck ranks songs that cannot play.
   Fix: return an empty state when playableSongs is empty.

3. [med] TasteDeckHud.jsx:307 `if (!targetVec || !gemmaVectors?.size) return candidates.slice(0, maxCount);`
   Unranked fallback returns the first N candidates in library order. The UI still presents them as ranked with match %. Fix: show "no taste data yet" instead of match % when this branch runs.

4. [med] TasteDeckHud.jsx:156 energy fallback to engagement (see Numbers). Shows a mixed quantity under the energy label. Fix: label it or hide it.

5. [med] TasteDeckHud.jsx:351 unexplored filter `!(s.playCount > 0)`. Songs with no play count but a drive file are "unexplored". Songs that are duplicates or deleted are not excluded here either. Fix: use the same playable set as bug 1.

6. [med] TasteDeckHud.jsx:336 chill threshold 0.58 is a hardcoded magic number, and it is compared to a calibrated value that is on a 1..99 scale elsewhere. Check units. Fix: a named constant near MATCH_CALIBRATION, or compare to the calibrated percent.

7. [med] App.jsx:969-976 topPlayed uses allSongs, not effectiveAllSongs. Deleted songs can appear in Most Played. Fix: use effectiveAllSongs minus deletedSongKeySet.

8. [med] App.jsx:1090-1102 librarySongs (playlist branch) omits deletedSongKeySet. Playlist detail can show deleted songs, while PlaylistTile count (db raw link count) includes them. Fix: filter deleted in the playlist branch and compute the tile count from the same filtered set, or compute counts in one place.

9. [low] App.jsx:1172-1184 Recently added sorts by updatedAt first. Likely wrong for "added". Verify createdAt is written on import, then switch to createdAt.

10. [low] TasteDeckHud.jsx:12 `const CLUSTER_PALETTE = ['#4de2ff', '#ffb84d', '#a78bfa', '#74d99f'];` Hardcoded hex, should be tokens (see Consistency). The cluster labels from galaxyService.js:265 labelClusters and appendClusterDetail (galaxyService.js:218) use their own colours; two palettes for the same clusters.

11. [low] App.jsx:2777-2803 Your Playlists shows "See all" only when more than 12 playlists. Fine, but the threshold is hardcoded. Low.

### Linking
- Playlist tiles open the playlist via setSelectedPlaylistKey (App.jsx:2797). Route parsing is in useHashRoute.js (route.playlistKey). The route works. Verified by grep only; not clicked.
- Playlist drawer item (App.jsx:2664) and playlist picker (App.jsx:2086) use the same setter. Consistent.
- Home nav (App.jsx:2527) resets playlist key, search and drawer. Other nav items (App.jsx:2541) do the same. Consistent.
- Taste Deck song tiles call handlePlaySong(song, list) (App.jsx:1912-1925). The list passed is the ranked list, not the queue of the playable list. Check that the queue matches what is shown. Not verified in playback.
- Most Played and Continue listening tiles: no artist or album link checked in this pass. Not verified.
- Taste Deck "See all" and playlist "See all" targets: not verified.

### Consistency
- TasteDeckHud.jsx:12 hardcoded palette (see bug 10).
- Hardcoded hex and rgba across obsidian-studio.css (taste-deck 456-730, precision 605-723, focus-mix 1127-1270). Should use tokens defined at obsidian-studio.css:7-40 (--obsidian-cyan #4de2ff, --obsidian-amber #ffb84d, --accent-purple #a78bfa, --text-muted #8b9bb4).
- App.css has two .home-section rules (781 and 2455) and two .home-section__title rules (786 and 2459). The later rule wins. Keep one.
- obsidian-studio.css:2024-2025 light-theme selectors appear dead. Confirm and remove.
- TasteDeckHud.jsx:533 vs PrecisionTracklist empty states: different copy and markup. Use the shared empty-state component.
- inline style on TrendingUp icon in Most Played (App.jsx:2805-2815). Move to CSS class.

### Prioritised fix list
1. Make the playable set one source: filter duplicates and deleted before TasteDeckHud ranking (bug 1), remove the fallback to all songs (bug 2).
2. Use one deleted and duplicate filter for topPlayed, librarySongs, playlist tile counts, and Taste Deck (bugs 5, 7, 8).
3. Replace the energy-to-engagement fallback with an explicit label or n/a (bug 4).
4. Show a no-taste-data state instead of match % for the unranked fallback (bug 3).
5. Verify createdAt on import, then sort Recently added by createdAt (bug 9).
6. Move the chill threshold to a named constant on the calibrated scale (bug 6).
7. Replace CLUSTER_PALETTE and hardcoded hex with tokens, and merge the duplicate .home-section rules (bug 10 and Consistency).
8. Remove dead light-theme selectors (obsidian-studio.css:2024-2025).
9. Verify artist, album and genre links and Taste Deck "See all" targets in a live check. Not done in this pass.
