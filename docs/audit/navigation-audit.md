# Navigation and linking audit (read-only)

Scope: `web-app/src`. No source files were edited. Line numbers were taken from the source during this audit. Items marked **unverified** were not checked against source and need a look before acting on them.

## 1. Summary: top 10 issues by user impact

1. **No URL or history routing.** Views are a `VIEWS` enum in `useState` (App.jsx:64, App.jsx:376). Browser Back, reload, and deep links do not return to a screen.
2. **Queue button hidden on phones.** `.player-buttons > button:nth-child(6) { display:none }` sits in the `max-width:768px` block at responsive-ui.css:827-834. The Queue button is the 6th child (PlayerBar.jsx:88). The only other queue entry on phones is the ExpandedPlayer "View queue" button (ExpandedPlayer.jsx:317, unverified on mobile).
3. **Sidebar hidden on phones.** `.sidebar { display:none }` at App.css:734, inside the `max-width:768px` block at App.css:724. Mobile navigation is a 60px bottom grid (responsive-ui.css:588, App.css:727-728). Import, playlists, and Storage reachability on phones are **unverified**.
4. **Song actions differ by surface.** The SongCard menu (SongCard.jsx:293-304), SongInfoPanel buttons (SongInfoPanel.jsx:65-73), ExpandedPlayer song actions (ExpandedPlayer.jsx:242-249), PlayerBar, Queue items, and Galaxy click/Shift-click each expose different subsets. Like and Similar appear in no panel (SongInfoPanel, ExpandedPlayer).
5. **Lyrics dead end.** ExpandedPlayer.jsx:266-270 shows a lyrics placeholder with no source or action.
6. **Album, Artist, and Genre are plain text.** ExpandedPlayer.jsx:279-300 renders them without links. Nothing lists songs by artist or album, and no playlist or search is offered from them.
7. **Galaxy is pointer-only.** ConstellationView draws on a canvas (ConstellationView.jsx:335) with click and Shift-click handling only (265-275). Cluster buttons (320) are the only keyboard-reachable items. The hint text is at 342.
8. **Storage is reachable from only two views.** The Storage button appears on Home and Drive Tasks (App.jsx:2097 area). Storage modal is at App.jsx:2332.
9. **Downloads and Mac worker rows do not link to songs.** DownloadStatusPanel.jsx rows have no link to the produced Ready song (**row-level check unverified**). Retry Mac (DownloadStatusPanel.jsx:92) and Queue (95) are the only actions. MacWorkerTasksPanel exposes Review sources (50) and Retry (51).
10. **Two services are built but unreachable.** `services/outboundLinks.js` (exports `buildOutboundLinks`, `ALLOWLISTED_HOSTS`, `AFFILIATE_DISCLOSURE`, `recordOutboundClick`) is imported only by its test. `services/audioFingerprint.js` is imported by nothing. Users cannot reach either feature.

Also noted (lower impact): six `window.confirm` calls (App.jsx:109, 1307, 1764, 1794, 1833, 1906) break the look of the other dialogs, which use `useDialogFocus`.

## 2. Navigation map

Views are switched with `setView(VIEWS.X)`. Panels and modals are opened by separate booleans or nullable objects (App.jsx:381-405).

| Screen | How opened (file:line) | How closed | Back / Escape / URL |
|---|---|---|---|
| Home | Sidebar Home (App.jsx ~2104) | Another view | Back: no. Escape: no. URL: no. |
| Explore | Sidebar (App.jsx ~2199); mix buttons (ExploreView.jsx:194-196) | Another view | No / no / no |
| Library | Sidebar (App.jsx ~2213); PlayerBar search (App.jsx ~2508, sets `view` to LIBRARY) | Another view | No / no / no |
| Ready | Sidebar section (App.jsx area near 2213) | Another view | No / no / no |
| Duplicates | App.jsx ~2275 | Another view | No / no / no |
| Downloads (Drive Tasks) | App.jsx ~2175; tabs DownloadStatusPanel.jsx:49 | Another view | No / no / no |
| Galaxy | App.jsx ~2319; ConstellationView.jsx | Another view | No / no / no; keyboard: none |
| Taste Profile (modal) | Sidebar (App.jsx ~1990); TasteProfileModal.jsx | Close button (TasteProfileModal.jsx ~198); Escape via `useDialogFocus` (line 44) | Escape: yes. Back: no. URL: no. |
| Equalizer (modal) | Sidebar (App.jsx ~1998); EqualizerModal.jsx | Close (EqualizerModal.jsx:130) | Escape: **unverified**. Back: no. |
| Recommendations (modal) | App.jsx ~2535; RecommendationsModal.jsx | Close (68, 127), play-and-close (101) | Escape: **unverified** |
| Storage (modal) | Storage button (App.jsx ~2097); App.jsx ~2332 | Modal close | Escape: **unverified** |
| Queue panel | PlayerBar Queue (PlayerBar.jsx:88); QueuePanel App.jsx ~2462 | Close (QueuePanel.jsx:152) | Escape: **unverified** |
| Song info panel | PlayerBar Info (PlayerBar.jsx:57); SongInfoPanel App.jsx ~2466 | Close (**unverified**) | Escape: **unverified** |
| Song review panel | Review action; SongReviewPanel App.jsx ~2483 | Backdrop mousedown (SongReviewPanel.jsx:92); `useDialogFocus` (80) | Escape: yes |
| Playlist picker | Add to playlist (SongCard menu, ExpandedPlayer.jsx:242-249); App.jsx ~2386 | **unverified** | **unverified** |
| Delete playlist | Sidebar delete; App.jsx ~2566 | Confirm (window.confirm, App.jsx:1906 area) | No |
| Expanded player | PlayerBar song open (PlayerBar.jsx:48); ExpandedPlayer.jsx | Close button (**unverified**); search form calls `onClose` (ExpandedPlayer.jsx:110-128) | Escape: **unverified** |
| Mobile More menu | Mobile nav More (App.jsx ~2586-2615) | Escape (App.jsx 417-428) | Escape: yes |
| Playlist view | Playlist tile (PlaylistTile.jsx:27-31, whole card is a button) | Another view | No / no / no |

Notes:
- The only Escape handling for the More menu is App.jsx:417-428.
- The global keydown handler and Media Session handlers are in `hooks/useAudioPlayer.js` (keyboard map 42-55, Media Session 58-95).
- `useDialogFocus` (hooks/useDialogFocus.js:40-70) provides Escape close, a focus trap, and a stack of open dialogs. Modals that use it get Escape. Those that do not, do not.

## 3. Unreachable code and dead code

- `services/outboundLinks.js`: imported only by `outboundLinks.test.js`. No UI call site.
- `services/audioFingerprint.js` (`fingerprintSamples`, `createFingerprintIndex`, `matchFingerprints`, `findDuplicates`): imported by nothing.
- `SongCard.jsx:178`: references `.song-card__actions`, which has no matching markup. Dead reference.
- `Components.jsx` barrel re-exports every component. All components have an importer (verified during the audit). No unreachable component files were found.
- ESLint (flat config, `eslint.config.js`) runs clean on App.jsx and the components. It does not catch unused exports, so the two services above were found by grep.

## 4. Dead-ends

- **Lyrics** (ExpandedPlayer.jsx:266-270): placeholder, no source, no action.
- **Album, Artist, Genre, Year** (ExpandedPlayer.jsx:279-300): static text, no link to a filtered Library view.
- **Galaxy** (ConstellationView.jsx:335, 265-275, 320, 342): no keyboard path to songs. Shift-click to queue has no visible hint beyond the text at 342.
- **Downloads rows** (DownloadStatusPanel.jsx): no link to the produced song in Ready or Library (**row-level check unverified**).
- **Explore mix** (ExploreView.jsx:212): "Clear mix" exists, but there is no way from a mix to its source song or to the Taste Profile that generated it.
- **Taste Profile** (TasteProfileModal.jsx:485-511, 522-530): export and import passport and mix buttons, but no link from a song or artist back to the profile.
- **Song info** (SongInfoPanel.jsx:43): Edit details only. No Like, Similar, Album, or Artist.
- **Review panel**: reached from SongCard, ExpandedPlayer, and MacWorkerTasksPanel. Once a choice is made there is no route back to the song in Ready.

## 5. Missing cross-links

| From | Missing link to |
|---|---|
| Song (any surface) | Artist (filtered Library), Album (filtered Library), Playlist membership |
| Song | Taste Profile (why this song is ranked), DJ/Up Next explanation |
| Song | Like and Similar (missing everywhere) |
| Downloads and Import rows | The produced song in Ready or Library |
| Mac worker tasks | The song and its source choice in Review (only a Review sources button, MacWorkerTasksPanel.jsx:50) |
| Explore mix | The Taste Profile that produced it |
| Galaxy node | Song info, Library |
| Storage modal | Downloads view (where queue progress is shown) |

## 6. Inconsistent action menus

| Surface | Where | Actions present |
|---|---|---|
| SongCard menu (long-press 480ms, right-click, keyboard context menu) | SongCard.jsx:160-186, 293-304, 357-362 | Play, Queue, Play next, Playlist, Info, Review, Delete |
| PlayerBar | PlayerBar.jsx:48, 57, 88 | Open, Info, Queue, transport |
| ExpandedPlayer | ExpandedPlayer.jsx:242-249 | Add to playlist, Add to queue, Prepare, Play next, Info, Review, Delete |
| SongInfoPanel | SongInfoPanel.jsx:65-73 | Subset; Edit details (43) |
| QueuePanel item | QueuePanel.jsx:160-210, 234-237 | Reorder, retry (112) |
| Galaxy node | ConstellationView.jsx:265-275 | Click plays, Shift-click queues |

Differences to fix: Like and Similar exist nowhere. Delete is missing from PlayerBar and Galaxy. Playlist add is missing from SongInfoPanel and Galaxy. Play next is missing from SongInfoPanel.

## 7. Shortcuts and conflicts

- Global keyboard map at `hooks/useAudioPlayer.js:42-55`. Single-key shortcuts run globally.
- `role="button"` items (QueuePanel.jsx:160-210, PlaylistTile.jsx:27-31) can receive Enter and Space. **Whether the global handler swallows these keys inside text inputs or dialogs is unverified.**
- `window.confirm` (App.jsx:109, 1307, 1764, 1794, 1833, 1906) is not keyboard-trapped the way `useDialogFocus` modals are.
- Escape is handled in several places (App.jsx:417-428, useDialogFocus 40-70, SongReviewPanel 80). Which one wins when two dialogs are open is **unverified**; `useDialogFocus` has a stack, which suggests it is handled.
- Media Session handlers (`useAudioPlayer.js:58-95`) run the same actions as the keyboard map, so the two should stay in sync. **Not checked.**

## 8. Mobile gaps (media queries)

| Rule | File:line | Effect |
|---|---|---|
| `@media (max-width:768px)` app-shell becomes one column, mobile-nav row added | App.css:724-735 | Sidebar hidden (App.css:734) |
| `.main-view` padding reduced | App.css:736-737 | None |
| Mobile nav grid | responsive-ui.css:588-591 | Bottom navigation |
| More menu styles | responsive-ui.css:~507-513 | Mobile More menu |
| `.turntable__crate` hidden at `max-width:900px` | responsive-ui.css:503 | Crate hidden on tablets |
| `.queue-item__num` hidden | responsive-ui.css:816 | Queue numbers hidden |
| `.player-buttons > button:nth-child(6)` hidden in `max-width:768px` | responsive-ui.css:827-834 | **Queue button hidden** |
| `.mobile-nav` hidden while expanded player open | responsive-ui.css:842 | Expected |
| `.queue-panel` width | responsive-ui.css:844 | Full width on phones |
| `.crate-card` fixed width | responsive-ui.css:~1040-1046 | Layout only |
| `.turntable__deck-slogan` hidden | responsive-ui.css:~1046 | Cosmetic |

Mobile dead-ends to verify on a device: Import music (sidebar only), playlists (sidebar only), Storage (Home and Drive Tasks only), Queue (hidden in PlayerBar).

## 9. Proposed information architecture with routes

Use hash or path routing so Back works and links can be shared. Minimal set:

| Route | Screen | Notes |
|---|---|---|
| `/` | Home | |
| `/explore` | Explore | `?mix=<id>` for a mix |
| `/library` | Library | `?artist=<name>` and `?album=<name>` filters; `?q=` search |
| `/ready` | Ready | |
| `/duplicates` | Duplicates | |
| `/downloads` | Downloads and Drive Tasks | `?tab=queue|import|mac` |
| `/galaxy` | Galaxy | Keyboard list view as a fallback for the canvas |
| `/taste` | Taste Profile | Modal becomes a route |
| `/playlists/:id` | Playlist | |
| `/song/:id` | Song info | Opens the info panel; shows artist, album, playlist, like, similar |
| `/review/:id` | Source review | |
| `/settings/equalizer` | Equalizer | |
| `/storage` | Storage | |

Cross-links to add: artist and album links on every song surface; "why this song" link to Taste Profile from Up Next and Explore; produced-song link on every Downloads and Import row; Like and Similar in SongInfoPanel and ExpandedPlayer; Queue entry on mobile (a drawer from the expanded player if the bar button stays hidden).

Keyboard and mobile fixes: make Galaxy keyboard reachable with a list fallback; replace `window.confirm` with the shared dialog; add Escape to modals that do not yet use `useDialogFocus`; restore the Queue button on phones (drop the nth-child rule or move it into the More menu).
