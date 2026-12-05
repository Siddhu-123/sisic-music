# Audit E: Library, playlists, duplicates, picker, delete, song actions, toast
Repo: /Users/sidslaptop/dev/sisic music/web-app/.claude/worktrees/fusion-recs (read-only audit)
Scope: sections 9, 10, 22, 23. Earlier findings in sections-luna*.md / sections-haiku*.md not repeated.

## Section: 9 Ready / Library / playlist / artist / album / genre views
- Numbers:
  - Library count line `filteredLibrarySongs.length` (App.jsx ~2895-2990). Source: `resolveLibrarySearchSongs` (libraryViewModel.js). Correct when no query. Should use the same canonical list as the Ready count.
  - Playlist tile count `PlaylistTile.jsx`: `playlist.count ?? playlist.songKeys?.length ?? 0`. `playlist.count` comes from `db.js:843/924`, which counts raw `playlistSongs` link rows. This includes duplicates, deleted songs and links to songs no longer in the library. **Inconsistent** with the playlist view (below).
  - Playlist view `librarySongs` (App.jsx:1099-1100): `allSongs.filter(playlistKeys includes key).filter(!duplicateSongKeySet)`. No deleted filter, unlike the route-filter branch (App.jsx:1088-1096).
  - Playlist preview mosaic `playlistPreviewSongs` (App.jsx ~900-913) reads `allSongsByKey` with no duplicate filter.
  - Canonical concept to use for all: one derived `playlistSongsVisible(key)` = links filtered by `!duplicate && !deleted && present`, used by tile count, preview, view header count and Play all.
- Bugs:
  - HIGH: Tile count (db.js:924) != view count (App.jsx:1099-1100) when a playlist contains duplicates, deleted or missing songs. Fix: compute the count in the derived layer from the same filter as the view, or drop `count` from db.js and derive it in App.jsx.
  - HIGH: Playlist view shows deleted songs (no `isDeleted` filter at App.jsx:1099-1100) while the route-filter branch excludes them. Fix: add the same deleted filter as App.jsx:1088-1096.
  - MED: Preview mosaic (App.jsx:900-913) shows duplicates that the playlist view hides. Fix: reuse the visible-list helper.
  - LOW: Stale `/library/playlist/<key>` for a deleted or missing playlist shows title "Ready" and empty text (App.jsx:2950 says "This playlist is empty" only if `selectedPlaylist` exists; otherwise "No Drive-ready songs yet"). Fix: explicit "Playlist not found" state with a link back to Library.
  - LOW: Empty-state text for artist/genre/album routes is "No Drive-ready songs yet" (App.jsx:2950) even when a filter is active. Fix: use the route-specific message.
- Linking:
  - SongCard subtitle links (SongCard.jsx:433-435) and ExpandedPlayer/SongInfoPanel use `songLinkProps`, which builds `buildRouteHash(metadataPath(type, song), undefined, hash)` (songActions.js:21). The third argument is ignored by `buildRouteHash(path, params)` (useHashRoute.js:38), so it is dead code and misleading. Target is correct: `/artist/<x>`, `/album/<artist>/<album>`, `/genre/<x>`.
  - Album link with empty album renders `/album/<artist>/` (metadataPath, useHashRoute.js:47). SongCard.jsx:434 guards with `song.album &&`, so safe there. SongInfoPanel.jsx:69 and ExpandedPlayer.jsx:290 guard too. OK.
  - Artist link with empty artist renders `/artist/` (useHashRoute.js:48). SongCard.jsx:433 has no guard. LOW: fallback to 'Unknown artist' text without link.
- Consistency:
  - Library "Remove duplicates" button uses `btn-primary` (App.jsx:2967) while "Play all" uses `panel-action-btn` in the same header. Fix: one header-action style.
  - Empty states: the Duplicates view uses `<p>` text (App.jsx:3004) and the library uses a different markup (App.jsx:2950). Fix: one shared empty-state component.
  - `.library-count` (App.css:846) has no token usage check; not verified beyond class existence.

## Section: 10 Duplicates
- Numbers:
  - "Remove duplicates (N)" uses `duplicateSongs.length` (App.jsx:2967). Handler `handleRemoveAllDuplicates` targets `duplicateSongs.filter(song => song.driveFileId)` (App.jsx:2330). The button count can be greater than the number actually removed when entries lack `driveFileId`. Toast/confirm use `targets.length`, so the confirm number and the button number disagree.
  - Duplicates count elsewhere (`duplicateSongs`, `driveDuplicateSongs`, App.jsx:1193-1198) is the canonical source. Should be `targets.length` everywhere.
- Bugs:
  - MED: Button label N != actioned N (App.jsx:2330 vs 2967). Fix: label with `targets.length`, or disable when 0 and show the same number in confirm.
  - MED: Remove-duplicates button shown in every library/playlist/artist/album view (App.jsx ~2966), not only Duplicates. Fix: show only in VIEWS.DUPLICATES, or scope the count to the visible view.
  - LOW: Duplicates search lowercases an untrimmed query (App.jsx ~2449-2453) while the empty-state text uses `trimmedDuplicatesQuery` (App.jsx:3004). Searching "abc " behaves differently from "abc". Fix: trim before matching.
  - LOW: Duplicates search does not match album (App.jsx ~2449-2453), while the library search does (`resolveLibrarySearchSongs`). Fix: same searchable fields.
- Linking:
  - Empty-state hint says "Use Song actions → Mark as duplicate" (App.jsx:3004), but the action label in SongCard is "Duplicate" (SongCard.jsx:157). Fix: match the label.
  - Restore links: SongCard.jsx:158 "Restore" and SongInfoPanel.jsx:82 "Restore to Ready". Same action, different labels. Fix: one label.
- Consistency:
  - Restore label differs between card (`Restore`) and panel (`Restore to Ready`).

## Section: 22 Playlist picker
- Numbers:
  - Save label "Save · N" (App.jsx ~3214 area) uses the selection count. Correct only if `getPlaylistPickerState` (libraryViewModel.js) counts the same set that is written. Not verified beyond the function signature; the `canSave` guard prevents no-op saves.
- Bugs:
  - LOW: Create mode and manage mode both label the button "Save" (App.jsx:3214). Fix: "Create" vs "Save" by mode.
  - LOW: A new playlist name matching an existing playlist merges into it silently. Fix: reject or confirm when name exists.
  - LOW: Toast logic (App.jsx ~2111-2116) does not distinguish "added N" from "already in". Verify against the picker result before claiming correctness.
- Linking: picker has no links; closes via backdrop (App.jsx:3096) unless `busy`.
- Consistency:
  - Modal shell `modal-backdrop` + `panel-header` (App.jsx:3096-3098) differs from DeletePlaylistModal's `modal-overlay` (see Section 23). Fix: one modal shell.
  - Picker styles are in App.css:886-1406 and the same rules repeated (App.css:1385-1406 override App.css:1017-1076 with different colours/radii). Two definitions of `.playlist-picker` (App.css:886, 1017, 1096, 1385). Fix: keep one block.
  - Picker uses `icon-btn` (responsive-ui.css:789 applies `.panel-action-btn` rules too). Mixed button families.

## Section: 23 Delete playlist, confirm, song actions, toast
- Numbers:
  - Toast timers: default 3000ms (useToast.js:29). Like-undo toast uses 6500ms (App.jsx:2163). Two hardcoded durations, no shared constant. Fix: one `TOAST_DURATION` constant.
- Bugs:
  - MED: `DeletePlaylistModal` error prop is never passed (App.jsx:3358-3365; prop at DeletePlaylistModal.jsx:11, error UI at :60-63). Failed deletes show no error. Fix: pass `error` from `handleDeletePlaylist`.
  - MED: `useToast` evicts with `prev.slice(-4)` (useToast.js:23) but does not clear the evicted toast's timer (useToast.js:29). Timers fire on removed IDs. Fix: clear timers on eviction.
  - LOW: Toast container has `aria-live="polite"` but no per-item role; undo actions are not announced as buttons with a name. Fix: `role="status"` per item, name the action.
  - LOW: `songActions` disables Go to artist/album when empty (songActions.js:13-16), but SongCard's `Delete` disables on `!song.driveFileId || song.isDeleted` (SongCard.jsx:160). The disabled reason is not shown. Fix: `title` explaining why.
  - LOW: `handleDeletePlaylist` sets `setView(VIEWS.LIBRARY)` (App.jsx ~2252) which maps to `/ready` (routing mismatch with library title). Verify on screen.
- Linking:
  - Delete playlist: after deletion, the view returns to `/ready`, not `/library`. Consistent with `setView` mapping, but the Library tab is the expected target. Fix: navigate to the library home.
  - ConfirmDialog (ConfirmDialog.jsx): generic heading "Confirm action" and closes on mousedown (no focus trap detail verified).
- Consistency:
  - Three modal shells: DeletePlaylistModal uses `modal-overlay` with `neumorphic-button` and `neumorphic-button--icon` (responsive-ui.css:135); ConfirmDialog uses `modal-backdrop navigation-confirm` with `panel-action-btn` (Cancel) and `btn-primary` (Confirm); picker uses `modal-backdrop` with `icon-btn` and `btn-primary playlist-picker__save`. Fix: one `Modal` shell and one button pair (`panel-action-btn` cancel, `btn-primary` confirm).
  - Delete button `delete-playlist-confirm-btn` is styled in responsive-ui.css:1021-1022 only (mobile block), not in App.css. Fix: move to the base sheet.
  - Toast tokens: `.toast` (App.css:1116) uses `btn-primary` tokens for `.toast__action` (App.css:1147); fine. Toast container has a second definition at App.css:1421 and responsive-ui.css:746. Fix: one definition.

## Fix list (prioritised)
1. HIGH: One canonical playlist visible-song list feeding tile count (db.js:924), preview (App.jsx:900-913), view (App.jsx:1099-1100), and header. Add deleted filter to playlist branch.
2. HIGH: Remove duplicates button count should equal the actioned count (App.jsx:2330 vs 2967). Show only in Duplicates view.
3. MED: Pass `error` to DeletePlaylistModal (App.jsx:3358-3365).
4. MED: Clear toast timers on eviction (useToast.js:23-29).
5. MED: One modal shell and one cancel/confirm button pair across DeletePlaylistModal, ConfirmDialog and playlist picker (see Section 22/23 consistency).
6. MED: Consolidate `.playlist-picker` and `.toast-container` CSS definitions (App.css:886-1406, 1421; responsive-ui.css:746).
7. LOW: Empty-state text per route (App.jsx:2950); stale playlist route state; picker Save/Create label; duplicate-name merge; Restore label; duplicates search trim and album match; dead third argument in songLinkProps (songActions.js:21); `setView(VIEWS.LIBRARY)` target.
