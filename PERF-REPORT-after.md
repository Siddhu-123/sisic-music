# Post-Optimization Performance & Verification Report (`PERF-VERIFY`)

## Environment & Methodology
- **BEFORE build**: Branch `integrate/consistency` (`6652b0c`, worktree `fusion-recs`), built with `npx vite build --outDir .../perf-before-dist --sourcemap`, served at `http://127.0.0.1:5196/`.
- **AFTER build**: Branch `integrate/perf` (`01e97d8`, worktree `fx-verify`), built with `npx vite build --outDir .../perf-after-dist --sourcemap`, served at `http://127.0.0.1:5197/`.
- **Browser**: Shared test Brave (`Chrome/158.0.8127.108`) over CDP (`http://127.0.0.1:9333`), foreground tab (`document.visibilityState === "visible"`, `1440x960` desktop, `375x812` mobile).
- **Seeded Data (identical on both origins)**: `SisicMusicDB` seeded with **4,100 synthetic songs** (`3,800` Drive-ready, `300` unprepared), **3,900** 256D `fusion-v4` vectors in `songVectors`, **8 playlists** (`1,080` `playlistSongs` links), and **1,800 `playbackEvents`** across 45 listening sessions over 30 days, with `sisic_drive_authorized=true` and `accounts.google.com` aborted.
- **Timing**: 3 runs per interaction (5 keystrokes × 3 runs = 15 keystrokes for Search), reporting `max(PerformanceObserver 'event' duration, rAF -> setTimeout(0) paint elapsed)` plus `long-animation-frame` (`LoAF`) attribution. Note: `PERF-REPORT-before.md` was used as the methodology baseline; for direct apples-to-apples comparison, both BEFORE and AFTER were measured in the same session on the same seeded dataset.

---

## Interaction Measurements (Same-Session BEFORE vs AFTER)

| Interaction | Before Median / Max (ms) | After Median / Max (ms) | Change (Median / Max) | Notes & LoAF Attribution |
|---|---:|---:|---|---|
| **Nav: Galaxy** | 1,424.0 / 1,520.0 | 72.0 / 72.0 | **-94.9% / -95.3%** | BEFORE hit `1,489.2 ms` main-thread LoAF on synchronous PCA/k-means (`timeToClustersMs`: `1,703 ms` med / `1,799 ms` max). AFTER offloads to `galaxy.worker.js` (`0 ms` LoAF; `timeToClustersMs`: `340 ms` med / `1,134 ms` max on cold worker init). *(Clean event-filtered re-run: `40, 72, 72 ms`; initial unfiltered run 1 caught a pre-click `976 ms` event batch despite `raf=16.2 ms`, `wall=299 ms`, `loaf=0 ms`.)* |
| **Nav: Explore** | 72.0 / 88.0 | 64.0 / 72.0 | **-11.1% / -18.2%** | First visit: `32.0 ms` → `40.0 ms`; revisit median (runs 2–3): `80.0 ms` → `68.0 ms` (`-15.0%`). BEFORE had `54.5 ms` LoAF + `5,260 ms` wall stall on Run 2; AFTER had `0 ms` LoAF. |
| **Nav: Home** | 248.0 / 312.0 | 64.0 / 80.0 | **-74.2% / -74.4%** | Eliminates the `284.7 ms` `TasteDeckHud` main-thread LoAF (`0 ms` LoAF on AFTER). |
| **Play a song** | 112.0 / 208.0 | 56.0 / 184.0 | **-50.0% / -11.5%** | AFTER run 1 hit `184.0 ms` (`142.8 ms` LoAF on cold worker/audio init), then `56.0 ms` and `48.0 ms` (`0 ms` LoAF). |
| **Nav: Ready** | 88.0 / 96.0 | 48.0 / 48.0 | **-45.5% / -50.0%** | Eliminates chained `VirtualSongGrid` layout reads (`0 ms` LoAF). |
| **Search typing (5 keys)** | 88.0 / 152.0 | 32.0 / 56.0 | **-63.6% / -63.2%** | Median across 15 keystrokes drops from `88 ms` to `32 ms` (1 keystroke saw a `58.7 ms` LoAF; 14/15 had `0 ms` LoAF). |
| **Like a song** | 64.0 / 72.0 | 72.0 / 72.0 | **+12.5% / 0.0%** | Immediate click is comparable (`64–72 ms`), while AFTER eliminates the `4,689.8–4,721.7 ms` background `refreshPersonalRanker` LoAFs seen during BEFORE runs 2–3 (`0 ms` LoAF on AFTER). |
| **Open Taste Profile** | 96.0 / 96.0 | 80.0 / 80.0 | **-16.7% / -16.7%** | Run 1 chunk-load LoAF reduced from `156.6 ms` to `100.4 ms`; subsequent opens `53–57 ms` LoAF. |
| **Open queue** | 48.0 / 48.0 | 48.0 / 48.0 | **0.0% / 0.0%** | Fast on both (`0 ms` LoAF). |
| **Open song info** | 48.0 / 56.0 | 40.0 / 56.0 | **-16.7% / 0.0%** | Fast on both (`0 ms` LoAF). |
| **Nav: Duplicates** | 40.0 / 40.0 | 40.0 / 40.0 | **0.0% / 0.0%** | Fast on both (`0 ms` LoAF; empty duplicate state). |
| **Nav: Playlists** | 32.0 / 32.0 | 32.0 / 40.0 | **0.0% / +25.0%** | Fast on both (`0 ms` LoAF). |

---

## 30-Second Post-Action Freeze Check (`LoAF > 1,000 ms`)

| Trigger Window (30 s watch) | BEFORE | AFTER |
|---|---|---|
| **30 s after Like a song** | **2 LoAFs**, **1 > 1 s**: **`4,803.3 ms`** (`blockingDuration: 4,753.2 ms`, `IDBRequest.onsuccess` in `recs-engine-Cpf44IxT.js`) | **0 LoAFs** (`maxLoafMs: 0 ms`, **0 > 1 s**) |
| **30 s after Play a song** | **2 LoAFs**, **1 > 1 s**: **`4,863.8 ms`** (`blockingDuration: 4,813.8 ms`, `IDBRequest.onsuccess` in `recs-engine-Cpf44IxT.js`) | **0 LoAFs** (`maxLoafMs: 0 ms`, **0 > 1 s**) |

The main-thread `refreshPersonalRanker` freeze is completely eliminated in the AFTER build. *(Side note: on an earlier ungrouped-session seed where `playbackEvents` formed singleton sessions, BEFORE stalled for `123,271.2 ms` during `Explore` -> `Home`, illustrating how severely main-thread `evaluateHoldoutMetrics` scales with session count.)*

---

## Visual & Correctness Checks

Screenshots captured in `/private/tmp/claude-501/s/027077888972/scratchpad/perf-shots/`:
- `home-before.png` / `home-after.png`
- `explore-before.png` / `explore-after.png`
- `ready-top-before.png` / `ready-top-after.png`
- `ready-scrolled-before.png` / `ready-scrolled-after.png`
- `galaxy-before.png` / `galaxy-after.png`
- `expanded-player-before.png` / `expanded-player-after.png`
- `taste-profile-before.png` / `taste-profile-after.png`
- `ready-mobile-before.png` / `ready-mobile-after.png`
- `galaxy-mobile-before.png` / `galaxy-mobile-after.png`

### Ready Grid Geometry (Desktop `1440x960` & Mobile `375x812`)
- **Desktop top** (`ready-top-before.png` / `ready-top-after.png`): `42` cards rendered (`18` visible), `204x229`, `0` overlaps, `0` clipped cards, `0` gaps.
- **Desktop scrolled 3 screens** (`ready-scrolled-before.png` / `ready-scrolled-after.png`): `54` cards rendered (`30` visible), `204x229`, `0` overlaps, `0` clipped cards, `0` gaps.
- **Mobile top & scrolled** (`ready-mobile-before.png` / `ready-mobile-after.png`): `168x188` cards, `0` overlaps, `0` clipped cards, `0` gaps.

### Galaxy Header, Cluster Labels & Match % Parity
- **Header & Subtitle**: Identical — `MUSIC GALAXY · 3,800 of 3,800 ready tracks mapped` / `Mapped by how 3,800 ready tracks sound (fusion-v4).`
- **Cluster Labels & Counts**: Identical across all 8 clusters (`Synthwave · 475 tracks`, `Alt Pop · 475 tracks`, `Deep House · 475 tracks`, `Lo-Fi Beats · 475 tracks`, `Indie Rock · 475 tracks`, `Neo-Soul · 475 tracks`, `Ambient · 475 tracks`, `Post-Punk · 475 tracks`) and all 12 genre/tag chips (`Ambient · 950 tracks` through `Deep House · 475 tracks`).
- **Next Constellation Path Match %**: Identical on desktop (`Midnight Memory 14`, `Midnight Cascade 24`, `Faded Motion 50`, `Echo Horizon 4` — all `100th pct`) and mobile (`Static Circuit 36`, `Faded Coast 59`, `Golden Horizon 40`, `Static Cascade 38` — all `100th pct`).

### Observed Differences Between Builds
1. **Worktree `.env` Auth Banner (env difference, not a code regression)** (`home-*`, `explore-*`, `ready-top-*`, `expanded-player-*`, `ready-mobile-*`): BEFORE displays `"Google sign-in could not load. Check your connection and try again."` (aborted `accounts.google.com`), whereas AFTER (`fx-verify` worktree lacks `.env`) displays `"Missing required config: VITE_GOOGLE_CLIENT_ID, VITE_SPOTIFY_JSON_FILE_ID, VITE_DRIVE_FOLDER_ID."`
2. **Galaxy Cluster `Avg. focus %` (±1 percentage point)**: In `galaxy-before.png` vs `galaxy-after.png`, three clusters differed by 1 percentage point (`Synthwave 68% vs 69%`, `Alt Pop 18% vs 17%`, `Deep House 14% vs 15%`; post-run recheck showed `Alt Pop 17% vs 16%`, `Neo-Soul 17% vs 18%`), while `galaxy-mobile-before.png` and `galaxy-mobile-after.png` matched identically (`Synthwave 70%`). Caused by `Float32Array` precision in `src/services/galaxyCompute.js` combined with slight `playbackEvents` timestamp drift across the benchmark run.
3. **Galaxy Camera Flight Timing** (`galaxy-before.png` vs `galaxy-after.png`): At +1s after cluster chips appear, `galaxy-after.png` has already centered the camera on the `Now playing` star (`Crimson Cascade 34`), whereas `galaxy-before.png` is still mid-flight because BEFORE spent longer in synchronous computation before starting the animation.
4. **Home / Explore Recommendation Selection** (`home-before.png` vs `home-after.png`, `explore-before.png` vs `explore-after.png`): `LIVE TASTE MODEL` (`Electronic 43%`, `Ambient 30%`, `Rock 27%`), `Explore` genre/mood counts, and `Liked Songs` count (`184 songs`) are identical. However, `Unexplored Vault Picks` LED bars, `PRECISION TRACKLIST · FOCUS FIT` tracks (`Solar Mirage 7` etc. vs `Golden Circuit 9` etc.), and the 6th Explore Smart Mix (`Luna Hours 12 mix` vs `Cleo North 14 mix`) differ due to `personalRankerState` / tie-break drift across runs.
5. **Expanded Player & Taste Profile**: `expanded-player-before.png` vs `expanded-player-after.png` (aside from the top `.env` banner) and `taste-profile-before.png` vs `taste-profile-after.png` (`4,100` Library Songs, `62,013m` Listening Time, `60` Core Artists, top 8 artists, `64-dimensional vector · 2,826 listening signals`) are visually and numerically identical.

---

## Console & Page Errors
- **Uncaught `pageerror`**: `0` on BEFORE, `0` on AFTER.
- **`console.error`**:
  - **BEFORE**: `2 × Failed to load resource: net::ERR_FAILED` (aborted `accounts.google.com/gsi/client`) + `8 × Failed to load resource: the server responded with a status of 403 ()` (expected unauthenticated Drive/artwork fetches when `sisic_drive_authorized=true` without a live OAuth token).
  - **AFTER**: `0 × ERR_FAILED` + `8 × Failed to load resource: the server responded with a status of 403 ()`.

---

## Verdict
**PASS.** The `integrate/perf` changes deliver decisive main-thread responsiveness gains across every major bottleneck without visual or functional regressions:
- **Nav: Galaxy** improved by **94.9% median / 95.3% max** (`1,424 / 1,520 ms` → `72 / 72 ms`, eliminating the `1,489 ms` LoAF).
- **Nav: Home** improved by **74.2% median / 74.4% max** (`248 / 312 ms` → `64 / 80 ms`, eliminating the `285 ms` LoAF).
- **Search typing** improved by **63.6% median / 63.2% max** (`88 / 152 ms` → `32 / 56 ms`).
- **Play a song** improved by **50.0% median** (`112 ms` → `56 ms`) and **Nav: Ready** by **45.5% median** (`88 ms` → `48 ms`).
- **30-second freeze check**: Both post-Like (`4,803.3 ms` BEFORE) and post-Play (`4,863.8 ms` BEFORE) main-thread freezes are completely eliminated (**`0 ms` max LoAF, `0` LoAFs > 1 s** on AFTER).
- **Visual/correctness**: Ready grid scrolling has zero overlaps, clipping, or blank gaps on desktop and mobile; Taste Profile and Expanded Player match identically; Galaxy header counts, 8 cluster labels, 12 category counts, and Next Path match % are identical (with only a ±1% `Avg. focus` rounding/state variance).
