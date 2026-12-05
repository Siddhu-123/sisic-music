# Fusion Port Visual Regression Audit

**Date:** 2026-12-05  
**Comparison:**
- **BEFORE:** `fusion-base` (`6adb4dd`, owner's live UI) — served on `http://127.0.0.1:5192`
- **AFTER:** `fusion-recs` (`integrate/fusion-recs`, `fd63c0b`) — served on `http://127.0.0.1:5193` *(Note: port `5191` was already occupied by an unrelated older Vite process from `web-app-integrate` started Dec 3, so AFTER was served on `5193` without disturbing that process.)*
- **Browser:** Shared Brave instance over CDP (`http://127.0.0.1:9333`), tabs only, authenticated via the agent test token (`#test-token=...`).
- **Screenshots:** `/private/tmp/claude-501/s/027077888972/scratchpad/fusion-port/<view>-before.png` and `-after.png` (1280×800 desktop; 375×812 mobile home).

---

## Global Style & Environment Baseline

- **Theme, fonts, and colours:** Identical across all 7 views (`data-theme="dark"`, same computed `body` font family/size/background/colour, same `h1` typography, same CSS custom properties `--bg`, `--surface`, `--text`, `--green`, `--accent`, zero horizontal overflow, zero broken `<img>` elements).
- **Non-code artwork note:** External album cover lookups (`https://itunes.apple.com/search?...`) returned intermittent HTTP `403` rate-limit responses during back-to-back captures. Where BEFORE had cached iTunes artwork in its origin IndexedDB and AFTER received `403`, AFTER rendered the built-in default cover SVGs. A follow-up probe confirmed identical artwork resolution (`useSongArtworkUrl.js` and `artworkService.js` are unchanged between `6adb4dd` and `HEAD`) and identical `mzstatic.com` URLs when served. This is external API rate-limiting, not a code regression.
- **Expected differences verified:** Hash routing (`#/explore`, `#/ready`, `#/galaxy`, `#/home?panel=...`), clickable artist/album metadata links (`.song-metadata-link`), resting memory note support in Song Info (`SongInfoPanel.jsx`), and in-app `ConfirmDialog` (`src/components/ConfirmDialog.jsx`).

---

## View Comparison

| view | same/different | details |
| --- | --- | --- |
| `home` (1280×800) | **different (regression)** | Main canvas (top bar, Live Taste Model, Precision Tracklist, Your Playlists, floating player bar) matches in layout, fonts, and colours. **Regression in left studio rail:** an unstyled `Storage` nav button renders raw text `"Storage"` overflowing/clipping the 60px icon rail, squeezing out its icon, clipping the `Import music` button at the bottom edge, and pushing the theme toggle (moon/sun switch) completely out of view. |
| `explore` (1280×800) | **different (regression)** | Explore hero, search box, Genre/Mood/Library filter chips, and "Made from your library" smart-mix cards match in layout, fonts, and colours (artwork fallback differences are iTunes `403` rate-limiting, not code). **Regression in left studio rail:** same broken `Storage` text overflow and clipped bottom footer / missing theme toggle as `home`. |
| `library` (1280×800) | **different (regression)** | Empty `Ready` state ("No songs — No Drive-ready songs yet"), header, Filter input, and player bar match in layout, fonts, and colours. **Regression in left studio rail:** same broken `Storage` text overflow and clipped bottom footer / missing theme toggle as `home`. *(Bonus check on populated `Focus & Beats` playlist: SongCards render cleanly with expected clickable artist/album links; an extra `Play all` button appears beside the song count.)* |
| `galaxy view` (1280×800) | **different (regression)** | WebGL canvas (`1174×500`) renders and animates on both sides: two screenshots taken 1 s apart after a 3 s settle differ across **506** scanlines on BEFORE (`126,986` vs `127,063` bytes) and **507** scanlines on AFTER (`124,707` vs `124,767` bytes). Header controls (`Focus`, `Shifts`, `All`, `First-person`, `Filter & GPU`) and zoom toolbar match. Cluster share badges shift slightly (`63% / 42%` vs `62% / 44%` from recommender weighting). **Regression in left studio rail:** same broken `Storage` text overflow and clipped bottom footer / missing theme toggle. |
| `expanded player / turntable` (1280×800) | **different (regression)** | Vinyl MK.II turntable, RPM/Pitch controls, transport controls, and Lyrics/Description cards preserve theme/fonts/colours; clickable artist and album links are expected navigation additions. **Regressions:** (1) `.expanded-player__actions` replaced 7 icon-equipped buttons in 2 rows with 12 buttons across 3 rows — the first 9 (`Play`, `Play next`, `Add to queue`, `Add to playlist`, `Unlike`, `Similar songs`, `Song info`, `Go to artist`, `Go to album`) have **no icons** while the last 3 (`Prepare on Drive`, `Review`, `Delete`) still have icons; (2) adds a redundant **`Play`** pill directly underneath the main Play/Pause transport button; (3) the extra button row pushes **`FROM YOUR CRATE` / `View queue →`** off the bottom of the 1280×800 viewport; (4) Lyrics empty-state copy changed (`"No lyrics available for this track."` → `"Lyrics are not available yet"`). |
| `taste profile` (1280×800) | **different (regression)** | Modal header, theme, and the 3 top metric cards (`LIBRARY SONGS`, `LISTENING TIME`, `CORE ARTISTS`) match. **Regression:** A large `LISTENING MEMORY` section (3 empty-state groups plus `<details class="how-picks" open>` expanded by default with a full recommender-constants table) is inserted *above* `TOP ARTIST AFFINITIES`, pushing **`TOP ARTIST AFFINITIES`**, **`YOUR SOUNDS`**, and **`Your Taste Vector`** (64-D chart + insights) completely off-screen below the fold. |
| `mobile 375x812 home` | **different (regression)** | Top search, status badges, Drive banner, Live Taste Model, Precision Tracklist, and bottom mobile navigation bar (`Home`, `Explore`, `Ready`, `Tasks`, `Galaxy`, `More`) match in layout, fonts, and colours. **Regression in floating mobile player bar:** an extra large dark circular `•••` button (using raw Unicode bullets rather than a Lucide icon) is inserted next to the settings button, crowding the mobile now-playing header. |
| `song info` *(bonus check, 1280×800)* | **different (regression)** | Expected artist/album links and `song-resting-note` support are present. **Regressions:** Action bar drops the `panel-action-btn--primary` highlight on `Play`, strips icons from the first 9 buttons while keeping icons on the last 4, and renders a redundant **`Song info`** button inside the Song Information modal itself. |

---

## Regressions List

1. **Broken `Storage` button overflows the desktop studio sidebar rail and clips the bottom footer & theme toggle**
   - **Affected views:** `home`, `explore`, `library`, `galaxy`, `playlist` (all desktop views)
   - **Details:** A new `<button className="sidebar__nav-item" onClick={() => setShowStoragePanel(true)}><BarChart3 size={20} />Storage</button>` was added inside `<nav className="sidebar__nav">` without wrapping `"Storage"` in `<span className="sidebar__rail-label">` and without `title` / `aria-label`. In the 60px collapsed studio rail (`sidebar--studio-rail`), the raw text `"Storage"` renders visibly and clips horizontally, squeezes out the icon, duplicates the existing `SYNCED` storage button in the sidebar footer, increases rail `scrollHeight` from `757px` to `812px` (inside a `650px` rail), clips the `Import music` button (`bottom: 684px` vs rail `bottom: 670px`), and pushes the moon/sun theme toggle completely out of view.
   - **Most likely responsible file:** `src/App.jsx` (line 2585)

2. **Taste Profile above-the-fold content displaced by `LISTENING MEMORY` and `<details open>`**
   - **Affected view:** `taste profile`
   - **Details:** Inserting `<section className="memory-section">` above `<section className="top-artists-section">` with `<details className="how-picks" open>` expanded by default fills the entire visible modal viewport with empty-state text and an internal tuning table, pushing `Top Artist Affinities`, `Your Sounds`, and `Your Taste Vector` completely below the fold. (Only the resting note in Song Info was listed as an expected memory UI difference.)
   - **Most likely responsible files:** `src/components/TasteProfileModal.jsx` (lines 331–389), `src/memory-ui.css`

3. **Expanded Player action buttons lose icons, add redundant `Play` button, and push `FROM YOUR CRATE` off-screen**
   - **Affected view:** `expanded player / turntable`
   - **Details:** Replacing the curated 7-button icon row with `songActions(...)` + 3 trailing icon buttons produces 12 inconsistently styled buttons across 3 rows (9 text-only pills + 3 icon pills), includes a redundant `Play` pill directly beneath the primary Play/Pause button, and increases vertical height enough to push the `FROM YOUR CRATE` / `View queue →` strip out of the 1280×800 viewport. Also alters empty lyrics text (`"No lyrics available for this track."` → `"Lyrics are not available yet"`).
   - **Most likely responsible files:** `src/components/ExpandedPlayer.jsx` (lines 81, 248–251, 269), `src/components/songActions.js`

4. **Mobile PlayerBar adds unstyled `•••` button crowding the compact 375px header**
   - **Affected view:** `mobile 375x812 home`
   - **Details:** `<button className="icon-btn player-actions-btn" aria-label="Song actions">•••</button>` renders raw Unicode bullets in a full-size circular button beside the settings button on the mobile player bar, crowding the track title area and departing from BEFORE's compact mobile player bar layout.
   - **Most likely responsible files:** `src/components/PlayerBar.jsx` (line 82), `src/navigation.css` (line 9)

5. **Song Info modal renders redundant `Song info` button and loses primary/icon styling on action buttons**
   - **Affected view:** `song info` modal (bonus check)
   - **Details:** Mapping `songActions(...)` directly inside `SongInfoPanel` removes `.panel-action-btn--primary` from `Play`, strips Lucide icons from `Play`, `Play next`, `Add to queue`, `Add to playlist` (leaving an inconsistent mix with the trailing icon buttons), and includes a self-referential `Song info` button inside the Song Information modal itself.
   - **Most likely responsible files:** `src/components/SongInfoPanel.jsx` (line 76), `src/components/songActions.js`

---

## Console Errors

### BEFORE (`fusion-base` @ `6adb4dd`, port `5192`)
- **Uncaught page errors (`pageerror`):** `0`
- **Failed network requests (`requestfailed`):** `0`
- **Console errors (`console.error`):** `3`
  - `3× Failed to load resource: the server responded with a status of 403 ()` — external iTunes Search API artwork lookups (`https://itunes.apple.com/search?term=...`), not local app errors.

### AFTER (`fusion-recs` @ `fd63c0b`, port `5193`)
- **Uncaught page errors (`pageerror`):** `0`
- **Failed network requests (`requestfailed`):** `0`
- **Console errors (`console.error`):** `2`
  - `2× Failed to load resource: the server responded with a status of 403 ()` — same external iTunes Search API artwork lookups (`https://itunes.apple.com/search?term=...`), not local app errors.


---

## Fix round

**Date:** 2026-12-05  
**Verification:** BEFORE (`fusion-base` @ `6adb4dd`, `127.0.0.1:5192`) vs AFTER (`integrate/fusion-recs`, `127.0.0.1:5193`) via shared test Brave over CDP (`http://127.0.0.1:9333`, tabs only, authenticated via `#test-token=...`).  
**Screenshots:** `/private/tmp/claude-501/s/027077888972/scratchpad/fusion-port/fix-<view>-before.png` and `-after.png` (`home`, `expanded-player`, `taste-profile`, `song-info`, `mobile-home`).

### Changes made

1. **Sidebar rail (`src/App.jsx`):** Removed the unstyled `Storage` button from `<nav className="sidebar__nav">` (storage remains accessible via the footer `SYNCED` counter button). Desktop rail matches BEFORE identically (`9` nav buttons, `scrollHeight: 757px` in `650px` rail, `Import music` bottom `629px`, theme toggle visible at `671px`).
2. **Taste Profile (`src/components/TasteProfileModal.jsx`, `src/memory-ui.css`):** Moved `<section className="memory-section">` below `Your Taste Vector` (above `Taste Passport`), removed the `open` attribute from `<details className="how-picks">` so it starts collapsed, and tightened `.memory-section` into a compact multi-column card (`169px` tall). Above-the-fold layout (`Top Artist Affinities`, `Your Sounds`, `Your Taste Vector`) matches BEFORE at identical vertical coordinates (`top: 259px`, `466px`, `551px`).
3. **Expanded Player (`src/components/ExpandedPlayer.jsx`):** Restored BEFORE's 7 icon buttons in 2 rows (`Add to playlist`, `Add to queue`, `Prepare on Drive`, `Play next`, `Info`, `Review`, `Delete`), removed the extra `Play` pill and un-iconed action list while keeping clickable artist/album/genre text links, and restored empty lyrics copy to `"No lyrics available for this track."`. `FROM YOUR CRATE` / `View queue →` is back in view at `top: 715px` (identical to BEFORE).
4. **Mobile PlayerBar (`src/components/PlayerBar.jsx`, `src/navigation.css`):** Removed the `•••` `.player-actions-btn` button and its CSS rule (actions stay reachable via long-press / song info; `?panel=actions` hash route portal preserved). Mobile `375×812` player bar matches BEFORE cleanly with `0` horizontal overflow.
5. **Song Info (`src/components/SongInfoPanel.jsx`):** Restored BEFORE's 8 icon-equipped action buttons with `panel-action-btn--primary` on `Play` and removed the self-referential `Song info` button, while retaining the resting memory note and clickable artist/album/genre metadata links.

### Fix round visual comparison

| view | BEFORE vs AFTER | key metrics |
| --- | --- | --- |
| `home` (1280×800) | **matches** | `navCount: 9/9`, `scrollH: 757/757`, `importBottom: 629/629`, `themeVisible: true/true` |
| `expanded-player` (1280×800) | **matches** *(+ clickable metadata links)* | `7/7` icon buttons in `2/2` rows, `crateTop: 715/715`, lyrics empty text matches |
| `taste-profile` (1280×800) | **matches above fold** *(+ compact Listening Memory below Taste Vector)* | `Top Artist Affinities` (`259px`), `Your Sounds` (`466px`), `Your Taste Vector` (`551px`) match; `how-picks` collapsed (`open: false`) |
| `song-info` (1280×800) | **matches** *(+ metadata links & resting note)* | `8/8` icon buttons, `Play` primary (`true/true`), `hasSelfSongInfo: false/false` |
| `mobile-home` (375×812) | **matches** | `hasActionsEllipsisBtn: false/false`, `overflowX: false/false` |

**Console / page errors:** `0` uncaught `pageerror` and `0` `requestfailed` on both BEFORE and AFTER (`2×` external iTunes `403` artwork rate-limit console errors on each side, unchanged).
