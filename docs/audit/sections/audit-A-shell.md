# Audit A: shell consistency (sections 1, 2, 3, 4, 5, 7)

Repo: /Users/sidslaptop/dev/sisic music/web-app/.claude/worktrees/fusion-recs (read-only; no edits, no commits)
Coverage: App.jsx (routing, nav, rail, drawer, More menu, top bar, sync/import), LoginScreen.jsx, ImportStatusPanel.jsx, TasteDeckHud.jsx (StudioTopBar), studioDisplay.js, SyncBanner.jsx, useAuth.js, db.js (syncLibraryToDb), useHashRoute.js, navigation.css. CSS: rule bodies read for .sync-banner, .sync-refresh-btn, .setup-card*, .import-status-*, .mobile-nav*, .sidebar__playlist-delete-btn (partial). Not fully read: .studio-playlists-drawer, .studio-pill, .sidebar__rail-badge rule bodies (located only; see Consistency).

## 1. Sign-in / setup (LoginScreen, useAuth setupStatus)
Numbers: setup card has no counts. Status pill text comes from setupStatus (useAuth.js:72-82).
Bugs:
- Copy is hardcoded in LoginScreen.jsx rather than derived from setupStatus missing list, so the "missing" text can drift from real config.
- Probable double Drive sync after login: login() (useAuth.js ~358-395) and the auto-sync effect (414-422) can both call syncLibrary. Needs one runtime check before fixing.
Linking: LoginScreen gate at App.jsx:2459.
Consistency: login-card and setup-card rules are duplicated across App.css (533-571, 1311-1332, 1409-1413, 2669-2698) and obsidian-studio.css (56-145, 1987-2058). Later overrides win, so the effective style depends on cascade order (App.css imported before obsidian-studio.css in App.jsx:90-94).

## 2. Desktop sidebar / rail (App.jsx 2456-2615)
Numbers:
- Duplicates rail badge and label both show the count (see 2.1).
- Ready count uses driveReadySongs; check it matches the library count shown elsewhere.
Bugs:
- 2.1 Duplicates count renders twice: label at App.jsx:2468 (`Duplicates (N)`) plus badge at App.jsx:2549 (`<span className="sidebar__rail-badge">{duplicateSongs.length}</span>`). Visible result: "Duplicates (4)4". Fix: keep one. Badge is the rail convention, so drop the label count (or hide the badge when the label has it).
Linking: navItems built at 2456-2473; rail 2523-2615.
Consistency: .sidebar__rail-badge defined at obsidian-studio.css:976; no App.css counterpart checked.

## 3. Mobile nav + More menu (App.jsx 3369-3430)
Numbers: none.
Bugs: none confirmed in this pass.
Consistency:
- .mobile-nav rules in App.css (719-777, 3069-3079), responsive-ui.css (518-670), obsidian-studio.css (1996 light theme), navigation.css (13-14 max-height 65dvh). The 65dvh is set in two places (navigation.css and obsidian-studio.css:1657) with different selectors. Pick one.
- Heights come from --mobile-nav-h (responsive-ui.css:518) but navigation.css hardcodes radius/padding elsewhere.

## 4. Top bar (StudioTopBar in TasteDeckHud.jsx 25-112, studioDisplay.js)
Numbers:
- Coverage pill text "N of M ready tracks" from getSoundMatchDisplay (studioDisplay.js). Check that M is the same total used by the library count.
- readyCount.toLocaleString() at TasteDeckHud.jsx:107 formats thousands; the other pills do not, so 1000+ shows as "1,234" here and "1234" elsewhere if those are not formatted.
Bugs:
- Pill set mixes a numeric count and a drive chip label (getDriveChipLabel) with different casing conventions.
Consistency:
- .studio-pill rules at obsidian-studio.css:389-453 with light-theme overrides at 407/451-453. Hover rule duplicated at 858 for mobile. Not fully read.
- navigation.css:18 .song-prototype-stage height 416px is a leftover prototype rule with no matching element in the audited shell.

## 5. Sync banner / import status (SyncBanner.jsx, ImportStatusPanel.jsx, useAuth.syncLibrary, db.js)
Numbers:
- Sync success message: "Synced ${totalSongs} tracks across ${playlistLinks} playlist links (${added} new, ${updated} updated)" (useAuth.js 316-352).
- totalSongs is db.songs.count() (db.js:689-713), a DB total, not the number synced this run. added/updated are per-row counts, so playlist links double count songs in several playlists. The message reads as if the totals are per-run.
- ImportStatusPanel header count falls back to the literal 'Ready' (ImportStatusPanel.jsx:23), so it is not a count when the list is empty; rows capped at 5 (line 13) without a "+N more" hint.
Bugs:
- Sticky actionError (App.jsx:497) is never cleared on a later successful sync, so an old error can keep showing beside a success message.
- SyncBanner precedence: a Drive/auth error can hide a local DB error (SyncBanner.jsx 3-19), so the user sees the wrong failure.
- Refresh button role/disabled logic in SyncBanner.jsx differs from the CSS disabled state (App.css:2898).
- runImport (App.jsx 728-770) and the banner read different status sources.
Consistency:
- .sync-banner defined in App.css (614-631, 2793-2820) and obsidian-studio.css (235 dark, 2366-2384). Obsidian rule sets border-radius 12px; App.css 8px and 17px at 2793. Three radii for one component.
- .sync-banner--error colour set in four places (App.css 628/629/2807, obsidian 235); light and dark values disagree.
- .import-progress and .import-status-row styled in App.css (3376-3472) and obsidian-studio.css (2315-2325, 2395). Hardcoded inline styles remain in ImportStatusPanel.
- Analysed/analyzed spelling mismatch between user-facing text and the status key.

## 7. Playlists drawer (App.jsx 2644-2680)
Numbers: visiblePlaylists count drives the list; no total shown when filtered.
Bugs:
- .sidebar__playlist-delete-btn defined in App.css:6351-6373 and responsive-ui.css:1012. The mobile rule can override the desktop hover reveal, so the button may stay visible on touch or never show on desktop. Not confirmed at runtime.
Consistency:
- .studio-playlists-drawer in obsidian-studio.css 1082-1122 with mobile override at 1650. .sidebar__playlist-row only in App.css.
- Hardcoded ⌘K shortcut label in the drawer/top bar; the platform check should be used.

## Cross-cutting
- Hardcoded ⌘K label (not platform aware).
- Inline styles in ImportStatusPanel and the drawer.
- Route screens map (useHashRoute.js:3): `ready` and `galaxy` aliases both used in nav; confirm each nav target has one canonical hash.
- Duplicate CSS definitions across four stylesheets for the same classes; cascade order decides the result.

## Prioritised fixes
1. Remove the duplicate Duplicates count (App.jsx:2468 or 2549). Visible bug.
2. Clear actionError on successful sync (App.jsx:497 and runImport 728-770).
3. Fix sync summary wording or numbers: per-run added/updated, and DB total labelled as "in library" (useAuth.js 316-352, db.js 689-713).
4. SyncBanner precedence: show local DB error even when Drive error exists (SyncBanner.jsx 3-19).
5. Verify and fix double Drive sync after login (useAuth.js 358-395 vs 414-422).
6. Replace 'Ready' fallback in ImportStatusPanel header and add "+N more" for the 5-row cap (ImportStatusPanel.jsx 13, 23).
7. Consolidate .sync-banner, .sync-banner--error, .mobile-nav__more-menu and .setup-card rules to one stylesheet; unify radius (12 vs 8 vs 17px).
8. Remove .song-prototype-stage (navigation.css:18) if unused; grep first.
9. Platform-aware shortcut label instead of hardcoded ⌘K.
10. Spelling: analysed vs analyzed.

## Unverified
- Double login sync and playlist-delete hover behaviour need a runtime check (ui-preview branch or dev server, not run in this pass).
- Full rule bodies for .studio-playlists-drawer, .studio-pill, .sidebar__rail-badge were not read.
