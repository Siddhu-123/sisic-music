# Fix report: Drive tasks / storage audit (fx-drive worktree)

## Fixes made
- Section 13 / 12 "Account used" shows zero when quota is missing; quota fields Drive omits (e.g. limit on unlimited accounts) were coerced to 0.
  - `src/services/GoogleDriveService.js` `fetchStorageQuota` -> now calls new exported `normalizeStorageQuota` (~line 683 and new helper above `escapeDriveQuery`). Omitted fields are `null`; real `0` stays `0`. Failure path still returns `null`.
  - App.jsx `limitBytes > 0` check still yields "—" for null, so existing consumers keep working. App.jsx "Account used" (~line 3048) still needs `null` -> "Unknown" (App.jsx, not mine).
- Medium: ready count can include repeated song keys.
  - `src/services/GoogleDriveService.js` new exported `uniqueSongsByKey(songs)` (keeps one entry per songKey, prefers the one with a driveFileId; unkeyed entries kept). App.jsx `driveReadySongs` selector (~line 978) must call it (App.jsx, not mine).
- Queue "record" count is a song count (`jobBySongKey.size`):
  - `src/components/MacWorkerTasksPanel.jsx` header now reads "N songs with a queue job"; `canonicalRecordCount` default `null` renders "—".
- "Mac can try now" label implies queued only but counts queued + downloading:
  - `src/components/DownloadStatusPanel.jsx` metric relabeled "Queued or active".
- Missing values rendered as real zeros in both panels:
  - `MacWorkerTasksPanel.jsx` and `DownloadStatusPanel.jsx`: new local `formatCount` renders non-finite values as "—"; `readyCount` default now `null`.

## Tests added
- `src/services/GoogleDriveService.test.js`:
  - `normalizeStorageQuota keeps omitted quota fields null and real zeros as 0`
  - `uniqueSongsByKey keeps one entry per songKey and prefers the entry with a Drive file`

Verification: `node --test src/services/*.test.js src/*.test.js tests/*.test.js src/hooks/*.test.js` -> 554 pass, 0 fail, 1 skipped (pre-existing). `npx eslint src` -> exit 0.

## Not fixed (out of my file list, or UI-only)
- App.jsx / db.js (other worker):
  - Playlist coverage (`missingRequiredSongs`, ~line 1036) should use the playable Ready set, not `driveSongKeySet`.
  - Call `uniqueSongsByKey` in the `driveReadySongs` selector (~line 978).
  - Account used/free unknown state (~lines 2749, 3048-3049); use `null` -> "Unknown".
  - Storage dashboard loading/unavailable states (~lines 3037-3046).
  - "Folder used" label should say indexed audio bytes, or trigger a folder refresh (~line 3047).
  - Pass `canonicalRecordCount` only as a song count (already true at line 2862).
  - Largest/Ready labels and libraryStats wiring.
- CSS (App.css, obsidian-studio.css; not in my file list):
  - Storage metric card radius/shadow vs worker/availability cards (App.css ~1832, ~2019; obsidian-studio.css ~2308).
  - `panel-action-btn` vs Drive row action styles (App.css ~2848; obsidian-studio.css ~2133).
  - Hardcoded blue/red worker status colors (App.css ~2067) should use semantic status tokens.
- Not done: no component render tests (the repo has no JSX test harness for these panels under node --test); verified by eslint and reading only. No browser check was run.
