# Live site test report (`https://siddhu-123.github.io/sisic-music/`)

- **Tested at:** 2026-12-05 16:55–17:00 +10:30 (06:25–06:30 UTC)
- **Target commit:** `6f65a25` (`Merge origin/main (README, license, placeholder .env.example) into integrate/recs-memory`, committed `2026-12-05 16:54:36 +1030`)
- **Browser / method:** Shared Brave CDP endpoint (`http://127.0.0.1:9333`, new tabs only, signed-out state, no credentials entered, tabs closed after run) + `curl` bundle audit
- **Deployment verification:**
  - `GET https://siddhu-123.github.io/sisic-music/` -> `HTTP/2 200`, `last-modified: Sat, 05 Dec 2026 06:25:28 GMT` (52 s after `6f65a25`), `etag: "6b13ae58-7d7"`.
  - Served `index.html` references `./assets/index-B9p5KVFN.js`, `./assets/djBeatMath-Db4E9SxM.js`, `./assets/artworkService-DdB5aDLr.js`, `./assets/tasteEmbeddingService-Duo1n-ra.js`, and `./assets/index-B_SXbiG9.css`.
  - Confirmed `Intl.Collator` (introduced in `ce552cd`, merged into `6f65a25`) is present in `index-B9p5KVFN.js`.

## Summary (pass/fail)

| # | Check | Status | Summary |
|---|---|---|---|
| 1 | Page load, console errors, sign-in fonts/colours | **FAIL** (load/console/fonts **PASS**, colours **FAIL**) | Loads `HTTP 200` with 0 console errors, 0 `pageerror`s, 0 failed requests, and Inter 400/700/800 loaded. However, on the default light theme (`#e7e8ec`), `.setup-card` is hard-coded dark (`rgba(22, 24, 31, 0.82)`) while its eyebrow, `Ready` pill, and links use light-theme `--green` (`#4d58c8`), yielding ~1.78:1 contrast (WCAG AA fail). |
| 2 | Hash routes (`#/home`, `#/explore`, `#/library`, `#/galaxy`, `#/artist/Test`) + Back | **PASS** | All 5 routes render the sign-in gate with 0 console/page errors; `Back` returns cleanly in exact reverse order (`#/artist/Test` -> `#/galaxy` -> `#/library` -> `#/explore` -> `#/home`). Cold deep-link load to `#/artist/Test` also succeeds with 0 errors. |
| 3 | Mobile layout at `375x812` (no horizontal overflow) | **FAIL** | `documentElement.scrollWidth` and `body.scrollWidth` are `375` (masked by `body { overflow: hidden }`), **but** `.login-screen` (`overflow-y: auto` -> computed `overflow-x: auto`) has `scrollWidth: 448` vs `clientWidth: 375` due to `.login-glow` (`width: 520px`, extending to `right: 447.5px`), allowing `72.5px` of real horizontal scrolling inside `.login-screen`. |
| 4 | Service worker & PWA manifest | **PASS** | `manifest.webmanifest` (`HTTP 200`) and all declared icons (`favicon.svg`, `icon-192.png`, `icon-512.png`, `apple-touch-icon.png`) return `HTTP 200`. `stream-sw.js` (`HTTP 200`, 11,635 B) is registered, `activated`, and controlling the page; `sisic-offline-fallback-v1` cache is populated (`offline.html` `HTTP 200`). Legacy `sw.js` cleanup stub also serves `HTTP 200`. |
| 5 | Served JS bundle `"test-token"` / `VITE_AGENT_TEST_TOKEN` check | **PASS** | Scanned all 12 served JS chunks. `"test-token"` appears 6 times in `index-B9p5KVFN.js` solely as URL param/stripping logic. Both `VITE_AGENT_TEST_TOKEN` and `VITE_AGENT_TEST_TOKEN_SHA256` compile to empty strings (`_c="", vc=""` and `tc("","")`). Zero 32-hex-char or 64-hex-char tokens exist in any served JS file. |

---

## Detailed findings & evidence

### 1. Page load, console errors, and sign-in screen rendering

- **Screenshot:** `docs/audit/live/desktop-signin.png` (captured at `1280x800`, downscaled to 512px max dimension)
- **Console / network:**
  - `console.error`: `0`
  - `console.warn`: `0`
  - Uncaught `pageerror`: `0`
  - Failed requests / HTTP `>= 400`: `0`
- **Captured visible page text (signed-out):**
  > `♪`
  > `Sisic Music`
  > `Your music. Everywhere. Streamed when you need it.`
  > `Sign in with Google`
  > `FIRST-TIME SETUP` / `Your site is configured` / `Ready`
  > `GitHub Pages hosts the interface only. Your music stays private in your Google Drive and is accessed after you authorize this site.`
  > `1. Create a Google Cloud OAuth web client and enable the Google Drive API.`
  > `2. Add this GitHub Pages address as an authorized JavaScript origin.`
  > `3. Build the site with the client ID, Drive folder ID, and library JSON file ID.`
  > `Google Cloud credentials` · `Enable Drive API`
  > `Session mode: Cloudflare Auth Relay active — background token refresh keeps you logged in across refreshes.`
  > `Automated: Google sign-in, Drive authorization, library sync, and Mac-worker source preparation. One-time manual step: Google Cloud OAuth and build variables.`
  > `Connect to your Google Drive music library`
- **Fonts & theme tokens:**
  - `document.documentElement.dataset.theme = "light"`, `<meta name="theme-color" content="#e7e8ec">`, `--bg: #e7e8ec`, `--text: #20232a`, `--green: #4d58c8`, `--radius: 14px`.
  - Loaded fonts: `Inter` (weights `400`, `700`, `800`), `0` failed font loads. Consistent `Inter, ui-sans-serif, -apple-system, "system-ui", "Segoe UI", sans-serif` across `body`, `h1` (`36px/800`), `h2` (`17px/700`), and `.btn-primary.login-btn` (`15px/700`, `rgb(255,255,255)` on `rgb(77,88,200)`).
- **Colour mismatch observed:**
  - Inside the light neumorphic `.login-card` (`rgb(231, 232, 236)`), `.setup-card` renders with hard-coded dark background `rgba(22, 24, 31, 0.82)` (composited ~`#3c3d44`) and white heading `rgb(255, 255, 255)`.
  - On top of that dark surface, `.setup-card__eyebrow` (`FIRST-TIME SETUP`), `.setup-card--ready .setup-card__status` (`Ready`), and `.setup-card__links a` (`Google Cloud credentials`, `Enable Drive API`) all compute to `color: rgb(77, 88, 200)` (`#4d58c8`, the light-theme accent), giving a ~`1.78:1` contrast ratio that is very hard to read.
  - No theme toggle is rendered on the sign-in screen.

### 2. Hash routes & browser Back button

| Step | Action | Expected hash | Actual hash | `#root` children | New `pageerror` / `console.error` |
|---|---|---|---|---|---|
| 1 | Navigate `#/home` | `#/home` | `#/home` | 1 | 0 / 0 |
| 2 | Navigate `#/explore` | `#/explore` | `#/explore` | 1 | 0 / 0 |
| 3 | Navigate `#/library` | `#/library` | `#/library` | 1 | 0 / 0 |
| 4 | Navigate `#/galaxy` | `#/galaxy` | `#/galaxy` | 1 | 0 / 0 |
| 5 | Navigate `#/artist/Test` | `#/artist/Test` | `#/artist/Test` | 1 | 0 / 0 |
| 6 | Back #1 | `#/galaxy` | `#/galaxy` | 1 | 0 / 0 |
| 7 | Back #2 | `#/library` | `#/library` | 1 | 0 / 0 |
| 8 | Back #3 | `#/explore` | `#/explore` | 1 | 0 / 0 |
| 9 | Back #4 | `#/home` | `#/home` | 1 | 0 / 0 |
| 10 | Fresh tab cold load `#/artist/Test` | `#/artist/Test` | `#/artist/Test` | 1 | 0 / 0 |

All routes cleanly display the signed-out login screen without crashing or rewriting the hash, and Back restores every prior route.

### 3. Mobile layout at `375x812`

- **Screenshot:** `docs/audit/live/mobile-signin-375x812.png` (captured at `375x812`, downscaled to 420px max dimension)
- **Measured widths & scroll state at `375x812`:**
  - `window.innerWidth`: `375`
  - `document.documentElement`: `clientWidth: 375`, `scrollWidth: 375`, `overflowX: visible`
  - `document.body`: `clientWidth: 375`, `scrollWidth: 375`, `overflowX: hidden`, `overflowY: hidden`
  - **`.login-screen`**: `clientWidth: 375`, **`scrollWidth: 448`**, `overflowX: auto`, `overflowY: auto`
  - **`.login-glow`**: `width: 520`, `left: -72.5`, `right: 447.5` (extends `72.5px` past the right edge of the `375px` viewport)
  - Programmatic scroll check (`ls.scrollLeft = 100`) resulted in `ls.scrollLeft === 72.5`, confirming real horizontal scroll inside `.login-screen`.
  - `.login-card` (`width: 305.1px`) and `.setup-card` (`width: 225.1px`, `clientWidth: 223px`) fit horizontally, though `.login-card`'s desktop `padding: 48px 40px 40px` leaves only ~`183px` of inner text width inside `.setup-card`, extending page height to `1241px`. Vertical scroll on `window` works (`window.scrollY` reached `400`).

### 4. Service worker & PWA manifest

- **Manifest (`https://siddhu-123.github.io/sisic-music/manifest.webmanifest`):**
  - `HTTP 200`, `name: "Sisic Music"`, `display: "standalone"`, `start_url: "./"`, `scope: "./"`, `theme_color: "#e7e8ec"`, `background_color: "#e7e8ec"`.
  - Icons verified via `fetch` inside the page and `curl`:
    - `./favicon.svg` -> `HTTP 200` (`image/svg+xml`)
    - `./icon-192.png` -> `HTTP 200` (`image/png`)
    - `./icon-512.png` -> `HTTP 200` (`image/png`)
    - `./apple-touch-icon.png` -> `HTTP 200`
- **Service Worker:**
  - Active registration: `scriptURL: "https://siddhu-123.github.io/sisic-music/stream-sw.js"`, `scope: "https://siddhu-123.github.io/sisic-music/"`, `state: "activated"`.
  - `navigator.serviceWorker.controller`: active (`stream-sw.js`, `state: "activated"`).
  - Cache Storage: `["sisic-offline-fallback-v1"]` (`offline.html` served `HTTP 200`, 1,818 B).
  - Legacy `sw.js` (`HTTP 200`, 433 B) serves the self-unregistering cache-cleanup stub as expected.

### 5. Served JS bundle `"test-token"` & `VITE_AGENT_TEST_TOKEN` verification

Scanned all 12 served JS bundles (`index-B9p5KVFN.js`, `artworkService-DdB5aDLr.js`, `djBeatMath-Db4E9SxM.js`, `tasteEmbeddingService-Duo1n-ra.js`, `embeddingService-Bw-C4HPs.js`, `QueuePanel-ChE3JevU.js`, `ConstellationView-D1qy_0oa.js`, `galaxyService-9U6s1Vb5.js`, `EqualizerModal-SkpxEtrW.js`, `RecommendationsModal-DApvudA-.js`, `TasteProfileModal-BN4yrRto.js`, `devilMix.worker-BkzYumMn.js`):

- `"test-token"` matches: **6** (all in `index-B9p5KVFN.js`, purely param constant `Ws="test-token"`, URL query/hash parsing, and `n.delete("test-token")` stripping).
- `VITE_AGENT_TEST_TOKEN` literal occurrences: **0**.
- Inlined env constants verified in `index-B9p5KVFN.js`:
  - `useAuth`: `_c=``,vc=`` ... xc=tc(_c,vc)` (both token and SHA-256 hash are empty strings).
  - `playbackSource`: `e?.isTestTrack&&tc(``,``)` (both empty strings).
- Regex scan for 32-hex-char (`\b[0-9a-f]{32}\b`) and 64-hex-char (`\b[0-9a-f]{64}\b`) strings across all 12 JS files: **0 matches**.

---

## Bugs found (with likely source locations)

1. **Dark `.setup-card` on light sign-in screen + unreadable `#4d58c8` accent text (~1.78:1 contrast)** — *Severity: Medium (visual/accessibility)*
   - **Observed:** On the default `data-theme="light"` sign-in screen (`#e7e8ec` neumorphic `.login-card`), `.setup-card` is dark charcoal (`rgba(22, 24, 31, 0.82)`), while `FIRST-TIME SETUP`, the `Ready` badge, and both setup links inherit light-theme `--green` (`#4d58c8`), making them barely legible.
   - **File guess:** `src/App.css` lines 563–643 (`.setup-card` hard-codes `background: rgba(22, 24, 31, 0.82)` and `#f4f6fb` text while `.setup-card__eyebrow`, `.setup-card--ready .setup-card__status`, and `.setup-card__links a` use `var(--green)` without a light-surface `.setup-card` style or light-on-dark accent override). Component markup is in `src/components/LoginScreen.jsx` lines 18–46.

2. **Horizontal overflow (`+73px`) inside `.login-screen` on `375x812` mobile viewports** — *Severity: Low–Medium (mobile layout)*
   - **Observed:** `.login-screen` has `scrollWidth: 448px` vs `clientWidth: 375px` and scrolls horizontally to `scrollLeft: 72.5px` because decorative `.login-glow` is fixed at `width: 520px` while `.login-screen` sets `overflow-y: auto` without `overflow-x: hidden`.
   - **File guess:** `src/App.css` lines 1357–1378 (add `overflow-x: hidden` to `.login-screen` and/or clamp `.login-glow` with `max-width: 100vw`).

3. **Cramped `.login-card` horizontal padding on narrow (`375px`) phones (minor)** — *Severity: Low (mobile polish)*
   - **Observed:** `.login-card` keeps desktop `padding: 48px 40px 40px` at `375px` width, narrowing `.setup-card`'s inner content column to ~`183px` and inflating page height to `1241px`.
   - **File guess:** `src/App.css` line 1386 (or add a `@media (max-width: 480px)` rule in `src/responsive-ui.css` reducing `.login-card` horizontal padding to `18px–20px` and `.login-card` width to `100%`).
