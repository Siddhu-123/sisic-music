<a id="readme-top"></a>

<div align="center">

<h1>Sisic Music</h1>

<p><b>A music streaming app for a library kept in Google Drive, played on a turntable you can touch.</b><br/>
React front end, Cloudflare Pages Functions and D1 behind it, and a recommender that learns from what gets played and skipped.</p>

<p>
  <a href="https://sisic-music.pages.dev/"><b>Live app</b></a> ·
  <a href="#features">Features</a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="#progress">Progress</a> ·
  <a href="#quick-start">Quick start</a>
</p>

<p>
  <img src="https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=white" alt="React 19" />
  <img src="https://img.shields.io/badge/Vite-8-646CFF?logo=vite&logoColor=white" alt="Vite 8" />
  <img src="https://img.shields.io/badge/Cloudflare-Pages%20%2B%20D1-F38020?logo=cloudflare&logoColor=white" alt="Cloudflare Pages and D1" />
  <img src="https://img.shields.io/badge/Google%20Drive-API%20v3-4285F4?logo=googledrive&logoColor=white" alt="Google Drive API v3" />
  <a href="https://github.com/Siddhu-123/sisic-music/actions/workflows/ci.yml"><img src="https://github.com/Siddhu-123/sisic-music/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI status" /></a>
  <img src="https://img.shields.io/badge/license-MIT-blue" alt="License MIT" />
</p>

</div>

<p align="center"><img src="docs/screenshots/player.png" alt="Sisic Music record player with a song playing and lyrics on the deck display" width="900" /></p>

> The live app is private to a small family group, so visitors see the sign-in screen. The screenshots use an invented library: songs, artists and lyrics are made up.

## Highlights

- **A record that behaves like one.** Each song is drawn as a real groove. Turn the record by hand to hear it forwards or backwards, lift the arm, or change speed and pitch.
- **Streaming without a media server.** A service worker reads songs from Drive 1 MB at a time and keeps the last 120 MB heard on the device.
- **Recommendations with a memory.** Plays, skips, likes, time of day and session feed the ranking, together with audio embeddings and song details.
- **Personal per user.** Listening history, playlists and likes are kept per account in D1, and the refresh token is stored encrypted on the server, never in the browser.
- **Tested.** 900+ unit tests run with lint and a production build on every push to `main`.

## Features

| Area | What it does |
|---|---|
| **Player** | Turntable with 33 and 45 rpm, pitch lever, hand-turned record, synced lyrics, queue drawer, media keys and lock-screen controls |
| **Home and Explore** | Mixes built from your taste, plus new releases, similar songs and charts from outside the library |
| **Library** | Songs, albums, artists, playlists, duplicates and deleted songs |
| **Galaxy** | A 3D map of the library where songs that sound alike sit close together |
| **Ask** | Plays, queues or builds playlists from a plain-language request |
| **Taste** | A profile of what you listen to, exportable as an open [Taste Passport](docs/TASTE_PASSPORT.md) file |
| **Sound** | Equalizer, room reverb, even loudness, sleep timer and crossfade |
| **Offline** | Save songs to the device and keep playing without a connection |

| Home | Galaxy |
|---|---|
| <img src="docs/screenshots/home.png" alt="Home with mixes and listening profile" width="430" /> | <img src="docs/screenshots/galaxy.png" alt="Galaxy map of songs grouped by sound" width="430" /> |

<p align="center"><img src="docs/screenshots/mobile-player.png" alt="Record player on a phone" width="260" /><br/><sub>The same deck on a phone</sub></p>

## How it works

```mermaid
flowchart LR
  A["React app"] --> B["Service worker: 1 MB pieces"]
  B --> C["Google Drive: audio and index files"]
  A --> D["IndexedDB: library cache"]
  A --> E["Pages Functions"]
  E --> F["D1: sessions, history, playlists"]
  E --> G["Discovery: charts, new and similar songs"]
  A --> H["Web workers: taste and ranking"]
  I["Mac worker, separate"] --> C
```

1. **Sign-in.** Pages Functions exchange the Google code, encrypt the refresh token into D1 and give the browser a session cookie.
2. **Library.** The app reads compact JSON indexes from Drive, caches them in IndexedDB and downloads them again only when they change.
3. **Playback.** The service worker turns each play or seek into small range requests. Steady playback uses a normal audio element; a short decoded window takes over while the record is turned by hand.
4. **Next song.** Web workers rank candidates from listening events, so the page stays responsive. The method is written up in [RECOMMENDER_ALGORITHM.md](docs/RECOMMENDER_ALGORITHM.md).
5. **Song data.** A separate Mac worker, not in this repository, prepares songs, lyrics, grooves and the Galaxy map and uploads them to Drive.

## Progress

| Area / Feature | Status | Notes |
|---|---|---|
| Drive streaming and offline songs | ✅ Done | Range requests, on-device cache |
| Record player, desktop and phone | ✅ Done | Rebuilt in December 2026 |
| Per-user accounts, history and playlists | ✅ Done | Pages Functions and D1 |
| Recommender and taste profile | ✅ Done | Context, skips and embeddings |
| Galaxy map | ✅ Done | Positions computed ahead of time |
| Synced lyrics | ✅ Done | Not every song has them |
| Discovery on Explore | ✅ Done | New releases, similar songs, charts |
| DJ mode | 🚧 In progress | Picks the next song; the change is a plain crossfade for now |
| iPhone playback | 🚧 In progress | Works; no crossfade between songs, and new player features need more testing on a real phone |
| Similarity data for new songs | ⏳ Planned | Needs a full embedding run over the library |

## Quick start

Requires Node 24, the version CI uses, and pnpm.

```bash
git clone https://github.com/Siddhu-123/sisic-music.git
cd sisic-music
pnpm install
pnpm test
pnpm dev
```

To run it against your own library you also need:

1. A Google Cloud project with the Drive API enabled and a **Web** OAuth client.
2. A `.env` file with your own values:

   ```bash
   VITE_GOOGLE_CLIENT_ID="your OAuth web client id"
   VITE_SPOTIFY_JSON_FILE_ID="Drive file id for spotify_data.json"
   VITE_DRIVE_FOLDER_ID="Drive folder id for the audio and JSON indexes"
   ```

3. A Cloudflare Pages project with a D1 database, using [`wrangler.toml`](wrangler.toml) and the files in [`migrations/`](migrations). Sign-in, history and discovery run there as Pages Functions, with `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` and `AUTH_ENC_KEY` set as secrets.

| Command | What it does |
|---|---|
| `pnpm dev` | Development server |
| `pnpm test` | Unit tests with Node's test runner |
| `pnpm lint` | ESLint |
| `pnpm build` | Production bundle in `dist/` |
| `pnpm budget` | Checks bundle sizes against the limits |
| `pnpm e2e` | Browser smoke test |

<details>
<summary><b>Project structure</b></summary>

```
src/
  App.jsx             app shell and views
  components/         player, record drawer, library, Galaxy, Ask, dialogs
  vinyl/              turntable physics, groove drawing, hand-turned sound
  services/           Drive, playback, recommender, lyrics, discovery, history
  hooks/, workers/    React hooks and background workers
  db.js               IndexedDB schema (Dexie)
functions/api/        Pages Functions: auth, me, discover, assistant
migrations/           D1 schema
public/stream-sw.js   streaming service worker
embedding-service/    FastAPI service for audio embeddings
docs/                 recommender, Taste Passport and audit notes
tests/                API, offline, security and browser tests
```

</details>

<details>
<summary><b>Drive index files</b></summary>

| File | Purpose |
|---|---|
| `sisic-songs.json` | Compact source of truth for ready Drive audio |
| `sisic-queue.json` | Queue summary for worker job state |
| `sisic-deleted.json` | Songs intentionally removed from Drive |
| `sisic-playlists.json` | Playlist membership |
| `sisic-playback-log.json` | Starts, pauses, seeks, completions, errors and skips |
| `sisic-imports.json` | Metadata-only list of locally imported tracks |

Imported files are identified by SHA-256, so the same file is skipped the second time. The worker owns `sisic-songs.json` and `sisic-queue.json`.

</details>

## Tech stack

| Layer | Technology |
|---|---|
| UI | React 19, Vite 8, plain CSS |
| On device | Dexie / IndexedDB, service workers, web workers, Web Audio |
| Server | Cloudflare Pages Functions, D1 |
| Storage and sign-in | Google Drive API v3, Google OAuth |
| Embeddings | Python, FastAPI, EmbeddingGemma |
| Tests | Node test runner, ESLint, GitHub Actions |

## License

[MIT](LICENSE) © 2026 B S Siddhartha

<p align="right"><a href="#readme-top">Back to top ↑</a></p>
