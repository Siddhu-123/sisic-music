## Section: 12 Drive Tasks / Downloads

### Numbers

- **Drive folder size** — `formatBytes(driveFolderUsedBytes)`, where `driveFolderUsedBytes` sums `Number(song.size) || 0` over `driveIndexSongs` ([App.jsx](src/App.jsx:1049), [App.jsx](src/App.jsx:2734)). This is the indexed audio-file total, not a fresh measurement of every item in the Drive folder. It can be stale until reconciliation; label it as indexed audio storage or refresh the folder listing when showing it.
- **Ready songs** — `driveReadySongs.length` ([App.jsx](src/App.jsx:978), [App.jsx](src/App.jsx:2740)). This is also the top-bar ready count’s source. The source is consistent, but the list does not deduplicate by `songKey`; multiple indexed files for one track can inflate the count unless every such duplicate is marked in the duplicate index.
- **Playlist coverage missing** — `missingRequiredSongs.length`; this counts local playlist songs whose keys are absent from `driveSongKeySet` and the deleted index ([App.jsx](src/App.jsx:1036), [App.jsx](src/App.jsx:2743)). It can undercount unavailable playlist tracks marked duplicate: their key remains in `driveSongKeySet`, while `driveReadySongs` excludes duplicate keys.
- **Deleted history** — `driveDeletedSongs.length` ([App.jsx](src/App.jsx:2747)). This is the total deleted index, distinct from Storage’s playlist-only “Deleted blocked” count.
- **Account free** — `max(0, limitBytes - usageBytes)` when the Drive quota limit is available ([GoogleDriveService.js](src/services/GoogleDriveService.js:683), [App.jsx](src/App.jsx:2751)). Formula is correct for those quota fields. The `—` fallback is unclear; use the same “Unknown” state as Storage.
- **Canonical queue records** — `jobBySongKey.size` ([App.jsx](src/App.jsx:876), [App.jsx](src/App.jsx:2862), [MacWorkerTasksPanel.jsx](src/components/MacWorkerTasksPanel.jsx:17)). The map keeps only the latest job per song, so this is a **song count**, not a record count. Either relabel it or count actual job records.
- **Remaining, queued, active, needs review, other attention** — `tasks.length`; status filters for `queued`, `downloading`, and `needs-review`; then `tasks.length - queuedCount - activeCount - reviewCount` ([App.jsx](src/App.jsx:952), [MacWorkerTasksPanel.jsx](src/components/MacWorkerTasksPanel.jsx:5)). These are consistent counts of the displayed latest-job-per-song task list. “Other attention” includes every remaining status.
- **Availability: Ready, Manual source, Not queued** — respectively `readyCount`, `manualSongs.length`, and `notQueuedSongs.length` ([DownloadStatusPanel.jsx](src/components/DownloadStatusPanel.jsx:40)). Ready is passed as `driveReadySongs.length`; manual counts failed/error/blocked songs without a Drive song key; not queued counts local unready songs with no active request ([App.jsx](src/App.jsx:1011), [App.jsx](src/App.jsx:1020)). These match their lists.
- **“Mac can try now” and its tab badge** — `queuedSongs.length`, including both queued **and downloading** jobs ([App.jsx](src/App.jsx:1003), [DownloadStatusPanel.jsx](src/components/DownloadStatusPanel.jsx:42), [DownloadStatusPanel.jsx](src/components/DownloadStatusPanel.jsx:68)). The count is correct for the tab’s list, but the label implies queued work only. Rename it to “Queued or active” or count only queued jobs.
- **Tab badges** — `item.songs.length` for queued, manual, and not queued ([DownloadStatusPanel.jsx](src/components/DownloadStatusPanel.jsx:18)). Each matches its tab list.

### Bugs (UI + pipeline)

- **Medium — playlist coverage can report a duplicate-excluded track as available.** `driveSongKeySet` includes duplicate keys, but `driveReadySongs` removes them; `missingRequiredSongs` checks the former and not the latter ([App.jsx](src/App.jsx:948), [App.jsx](src/App.jsx:978), [App.jsx](src/App.jsx:1036)). Derive playlist coverage from the same canonical playable set, with an explicit rule for duplicate-marked songs.
- **Medium — ready count can include repeated song keys.** `syncSongIndex` maps one entry per audio file and sorts without deduplicating song keys; `driveReadySongs` filters duplicates only through the separate duplicate index ([GoogleDriveService.js](src/services/GoogleDriveService.js:851), [App.jsx](src/App.jsx:978)). Deduplicate the canonical ready list by `songKey`, or ensure reconciliation reliably records every extra file as a duplicate.
- **Medium — zero can look like confirmed quota data.** If quota loading fails, `Account used` displays `formatBytes(0)` while `Account free` says “Unknown” ([App.jsx](src/App.jsx:2749); quota failure returns `null` in [GoogleDriveService.js](src/services/GoogleDriveService.js:697)). Show an unavailable state for both quota figures.

### Linking

- “Storage” opens the same storage panel. “Open in Ready” navigates to Ready with the song-info panel and selected song key; both worker and availability rows use the same handler ([App.jsx](src/App.jsx:495), [MacWorkerTasksPanel.jsx](src/components/MacWorkerTasksPanel.jsx:51), [DownloadStatusPanel.jsx](src/components/DownloadStatusPanel.jsx:96)). No broken target found.

### Consistency

- The panels share the fusion colors at the outer surface, but their inner metric cards differ: Storage metrics resolve to 14px radius with a border and no shadow, while worker and availability metric cards retain 16px radius and inset/soft shadows ([obsidian-studio.css](src/obsidian-studio.css:2308), [App.css](src/App.css:1832), [App.css](src/App.css:2019)).
- Storage’s `panel-action-btn` retains a 15px radius and soft shadow; Drive row actions are reset to a 10px token border and no shadow ([App.css](src/App.css:2848), [obsidian-studio.css](src/obsidian-studio.css:2133)). Align these action styles to the shared fusion button treatment.
- Worker status colors use hardcoded blue/red values rather than theme tokens ([App.css](src/App.css:2067)). Use semantic status tokens so colors stay consistent across themes.
- Both task lists share the same empty-state class and message treatment. Storage shows zero-valued metrics without a distinct loading or empty state.

## Section: 13 Storage dashboard

### Numbers

- **Folder used** — `formatBytes(driveFolderUsedBytes)`, the indexed audio sizes described above ([App.jsx](src/App.jsx:1049), [App.jsx](src/App.jsx:3047)). It is not a live total of every Drive folder item.
- **Account used/free** — `usageBytes` and `max(0, limitBytes - usageBytes)` ([App.jsx](src/App.jsx:3048)). Free is correct when quota is present; used currently displays zero when quota is unavailable.
- **Ready loose** — `readyFolderSongs.length`: Ready songs with no membership in a visible playlist ([App.jsx](src/App.jsx:1032), [App.jsx](src/App.jsx:3050)). Correct for that definition, subject to ready-list duplicate inflation.
- **Missing playlists** — `missingRequiredSongs.length`: local playlist songs with no Drive song key and no deleted marker ([App.jsx](src/App.jsx:1036), [App.jsx](src/App.jsx:3051)). It has the duplicate-coverage issue described above.
- **Deleted blocked** — `deletedRequiredSongs.length`: playlist songs whose keys are in deleted history ([App.jsx](src/App.jsx:1043), [App.jsx](src/App.jsx:3052)). Correct for playlist-linked deleted songs.
- **Duplicates** — `duplicateSongs.length`, from the Drive duplicate index ([App.jsx](src/App.jsx:1193), [App.jsx](src/App.jsx:3053)). Counts marked duplicate song keys, not unmarked repeated Drive files.
- **Largest Ready Songs** — up to eight entries, sorted by byte size ([App.jsx](src/App.jsx:1053), [App.jsx](src/App.jsx:3080)). The cap is intentional; displayed sizes come from the indexed song records.

### Bugs (UI + pipeline)

- **Medium — dashboard can present unloaded values as real zeros.** Metrics render as soon as the panel opens, without checking whether Drive indexes and quota have loaded ([App.jsx](src/App.jsx:3037), [App.jsx](src/App.jsx:3046)). Add loading and unavailable states for index and quota data.
- **Medium — “Folder used” can be stale.** Normal panel loading reads the song index; only “Reconcile” lists current audio files from Drive and rebuilds the index ([GoogleDriveService.js](src/GoogleDriveService.js:1394), [GoogleDriveService.js](src/GoogleDriveService.js:851)). Refresh the folder listing before presenting it as current, or label it as indexed audio bytes.
- **Medium — quota failure displays “Account used” as zero.** Use “Unknown” for the used value when `driveQuota` is null; keep free/used fallback wording consistent.

### Linking

- Storage opens from the top-bar handler, the SYNCED button, and the Drive Tasks summary; the panel closes by its close button or backdrop click. “Reconcile” calls Drive index sync. The largest-song rows open song info. No broken target found.

### Consistency

- The panel shares the fusion modal surface and tokenized text colors. Its metric tiles and action buttons retain different radii/shadows from the task panels; see the consistency findings in Section 12. It has no dedicated zero-data or loading message.

## Drive data pipeline

- `GoogleDriveService.loadDriveIndexes` reads the Drive song, queue, deleted, duplicate, playlist, playback, and quota data. `readSongIndex` normalizes indexed songs; `syncSongIndex` refreshes the index from non-trashed audio files ([GoogleDriveService.js](src/services/GoogleDriveService.js:873), [GoogleDriveService.js](src/services/GoogleDriveService.js:1394)).
- Drive queue jobs are copied into Dexie by `syncDownloadJobsToDb`; the UI selects the latest job per song key ([db.js](src/db.js:778), [App.jsx](src/App.jsx:876)). Worker “record” count should either count raw jobs or be relabeled as a song count.
- `resolveEffectiveLibrarySongs` chooses the larger Drive index only in development; production library analytics use Dexie ([libraryViewModel.js](src/services/libraryViewModel.js:26)). Ready counts use a separate `effectiveDriveSongs` selector in App. This is intentional for Drive-ready playback, but it means library size and ready count describe different populations.
- Dexie’s `buildLibraryRows` joins song rows with playlist membership, the latest job, and embeddings; it also clears a `driveFileId` if that ID matches a job file ([db.js](src/db.js:831)). The Drive-ready selector then merges indexed records with those local rows and filters marked duplicates ([App.jsx](src/App.jsx:978)).
- **Priority fixes:**
  1. Make Ready unique by `songKey`, and base playlist coverage on the playable Ready set.
  2. Add explicit loading/unavailable states for Drive size and quota; correct “Account used” when quota is missing.
  3. Rename or correct the queue “record” count and “Mac can try now” label.
  4. Align Storage and task metric/action styles to shared fusion tokens; replace hardcoded status colors.

