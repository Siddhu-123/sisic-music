# New functional bug candidates

Source review only. The UI steps below are proposed reproductions; no app or browser reproduction was performed.

## 1. Recreating a deleted playlist through “Add to playlist” prevents it from syncing

- **Location:** `src/App.jsx:1735-1738`; `src/db.js:550-558`, `src/db.js:762-777`.
- **UI steps:** With Drive connected, create a playlist named “QA Mix” containing a song. Delete it and wait for the success message. Open another song’s Playlist action, enter “QA Mix” under “Create a new playlist,” and save. Check the playlist on another synced device.
- **Predicted result:** The recreated playlist exists locally but is excluded from the Drive playlist index.
- **Why this is a defect:** Successful deletion retains a `playlist-delete` record (`src/App.jsx:1805-1809`). Adding a song recreates the playlist through `putPlaylistMembership` (`src/db.js:351-360`) without clearing that record. Export excludes every recorded deleted key, including completed deletions. The separate `createPlaylist` path explicitly clears these records (`src/db.js:598-606`), but this UI path bypasses it. A successful recreation should restore sync eligibility.

## 2. Newly created empty playlists never reach another device

- **Location:** `src/db.js:785`; creation caller: `src/App.jsx:1711-1714`.
- **UI steps:** With Drive connected, use Create playlist, enter “QA Empty,” and save without adding songs. Let another device sync the same library and inspect its playlists.
- **Predicted result:** “QA Empty” appears only on the device that created it.
- **Why this is a defect:** The creation handler explicitly persists the playlist index before reporting success, but the export removes every playlist with zero song keys. Thus the supported empty-playlist creation action cannot persist its result to Drive, despite having a valid playlist record. This is independent of deleted-playlist handling.

## 3. Universal search stays restricted to the selected playlist

- **Location:** `src/App.jsx:2223-2234`; filtering: `src/services/libraryViewModel.js:81-82`.
- **UI steps:** Choose a playlist that excludes a known library song. Type that song’s exact title in the top-bar search field and press Enter. Compare with searching from Home.
- **Predicted result:** The top-bar search cannot find the song while the playlist is selected, but finds it from Home.
- **Why this is a defect:** The top bar identifies itself as “Universal library search” (`src/components/TasteDeckHud.jsx:70`). Both change and submit handlers clear playlist selection only when outside Library/Duplicates. Opening a playlist sets the view to Library, so the selected playlist remains active and the search selector filters only its songs. The separate playlist Filter field already provides scoped search.

## 4. Saving EQ presets in two open tabs silently deletes a saved preset

- **Location:** `src/components/EqualizerModal.jsx:67`, `src/components/EqualizerModal.jsx:79-87`; storage write: `src/services/eqUserPresets.js:44`.
- **UI steps:** Open the app in two tabs of the same browser profile. Open Audio Equalizer in both before saving anything. In tab A, save a preset named “QA A.” In tab B, save a different preset named “QA B.” Close and reopen the equalizer in tab A.
- **Predicted result:** “QA A” disappears; only the preset saved by tab B survives alongside any presets that existed before both dialogs opened.
- **Why this is a defect:** Each dialog loads its preset array once. Saving upserts against that stale component array and overwrites the complete shared storage value. There is no storage-event reconciliation or fresh read before writing. Saving a distinct preset should not delete an already saved one.

## 5. Space on Playback settings toggles playback instead of opening settings

- **Location:** `src/hooks/useAudioPlayer.js:35-44`; affected control: `src/components/PlaybackSettings.jsx:6-9`.
- **UI steps:** Start a song. Tab to the Playback settings control in the player bar. Press Space to open it; repeat with the settings panel already open.
- **Predicted result:** Playback toggles, while the settings disclosure does not open or close with Space.
- **Why this is a defect:** The disclosure is a native `summary`. The global Space shortcut excludes buttons, inputs, and dialogs, but not `summary`. It handles the event and calls `preventDefault()`, suppressing the focused disclosure’s normal keyboard activation. Keyboard access to a playback setting must not unexpectedly pause or resume audio.
