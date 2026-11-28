# Sisic Music

> A personal Spotify-style music library that streams from your own Google Drive and runs as a static React app.

![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=white)
![Vite](https://img.shields.io/badge/Vite-8-646CFF?logo=vite&logoColor=white)
![Google Drive](https://img.shields.io/badge/Google%20Drive-API%20v3-4285F4?logo=googledrive&logoColor=white)
![Status](https://img.shields.io/badge/status-active-brightgreen)
![License](https://img.shields.io/badge/license-MIT-blue)

[Live site](https://siddhu-123.github.io/sisic-music/) · [Quick start](#quick-start) · [How it works](#how-it-works)

![Sisic Music: vinyl turntable now-playing view](docs/screenshots/player.png)

> The live site signs in with Google and reads the owner's Drive, so visitors see a login screen unless they run their own copy with their own OAuth client. Screenshots use fictional sample tracks.

## At a glance

| | |
|---|---|
| **What** | Self-owned music player: Drive is the storage, IndexedDB is the cache |
| **Stack** | React 19, Vite, Dexie, Google Identity Services, Drive API v3 |
| **Status** | Active |
| **Run it** | `npm install && cp .env.example .env` then `npm run dev` |

## Features

- Streams from Drive with range requests; whole songs are never loaded into memory or device storage.
- Interactive vinyl turntable: 33⅓ / 45 RPM, tonearm follows progress, drag to scrub, lift the arm to pause, pitch control.
- Playback engine (`PlaybackController`): preloading, crossfade, sleep timer, drag-to-reorder queue, Media Session lock-screen controls.
- Library views: Home, Explore, Ready, Duplicates, Drive Tasks, Galaxy constellation, Taste Profile, Equalizer.
- Contextual recommender that uses session length, skips, time of day and device, with artist-diversity adjustments.
- Optional adaptive DJ mode: beat/key-aware transitions with early crossfades ([DJ_MODE.md](DJ_MODE.md)).
- Local import by drag and drop; files are identified by SHA-256 and metadata is kept in IndexedDB.
- Missing songs become jobs for a local Mac worker; ambiguous matches go to a review panel that remembers your choice.

## Progress

| Area / Feature | Status | Notes |
|---|---|---|
| Drive streaming playback | ✅ Done | Range requests, no full-file buffering |
| Vinyl turntable UI | ✅ Done | RPM, pitch, scrub, arm lift |
| Queue, crossfade, sleep timer | ✅ Done | Media Session controls included |
| Library views and Explore search | ✅ Done | Home, Ready, Duplicates, Galaxy, Taste |
| Local import and SHA-256 identity | ✅ Done | Metadata in IndexedDB |
| Contextual recommendations | ✅ Done | Session, skip and context signals |
| Adaptive DJ mode | ✅ Done | Opt-in; needs worker BPM/key backfill for full coverage |
| Real offline mode / gapless playback | 🚧 In progress | Not finished |
| Lyrics panel | 🚧 In progress | Placeholder only |
| Mac download worker | ⏳ Planned | Companion Python worker is not in this repo yet |
| Full-library DJ metadata backfill | ⏳ Planned | Backfill command exists; not run across a full library |

## Quick start

Requires Node 20+.

```bash
git clone https://github.com/Siddhu-123/sisic-music.git
cd sisic-music
npm install
cp .env.example .env   # fill in the values below
npm run dev
```

`.env`:

```bash
VITE_GOOGLE_CLIENT_ID="your OAuth web client id"
VITE_SPOTIFY_JSON_FILE_ID="Drive file id for spotify_data.json"
VITE_DRIVE_FOLDER_ID="Drive folder id for Sisic audio and JSON indexes"
VITE_AUTH_WORKER_URL=            # optional token-exchange worker URL
```

One-time Google Cloud setup: enable the Drive API, create a **Web** OAuth client, and add your dev origin (and the deployed Pages origin) as an authorized JavaScript origin. Keep `.env` out of version control; it is already in `.gitignore`.

### Scripts

| Command | What it does |
|---|---|
| `npm run dev` | Vite dev server |
| `npm run build` | Production bundle in `dist/` |
| `npm run lint` | ESLint |
| `npm test` | Unit tests (`node --test`) |
| `npm run test:browser` / `test:dj` | Browser verification scripts in `scripts/` |
| `npm run deploy` | Build and publish `dist/` to the `gh-pages` branch |

CI runs `lint`, `test` and `build` on pushes and pull requests.

## How it works

1. The app syncs `spotify_data.json` (a Spotify library export) from Drive into IndexedDB.
2. Songs are keyed by `normalize(artist) + "::" + normalize(track)`.
3. Ready audio is read from the compact index `sisic-songs.json`. A deeper Drive scan only happens when playback or validation fails, which keeps Drive API traffic low.
4. A song that is not on Drive appends one job to the canonical `sisic-queue.json`.
5. A local Mac worker (Python, `yt-dlp`, FFmpeg) claims queued jobs, validates the result, uploads the MP3 to Drive and updates the indexes. Downloads over 8 minutes need confirmation. The worker is a separate companion and is not part of this repository yet.
6. Playlist edits are written to `sisic-playlists.json`; playback events go to `sisic-playback-log.json` with an offline outbox.

### Drive metadata files

| File | Purpose |
|---|---|
| `sisic-songs.json` | Compact source of truth for ready Drive audio |
| `sisic-queue.json` | Browser-visible queue summary for worker job state |
| `sisic-deleted.json` | Songs intentionally offloaded from Drive (never re-downloaded) |
| `sisic-playlists.json` | App-owned playlist membership |
| `sisic-playback-log.json` | Starts, pauses, seeks, stops, completions, errors, skips |
| `sisic-imports.json` | Metadata-only manifest for local imports |

## Screenshots

| Home | Mobile player |
|---|---|
| ![Home](docs/screenshots/home.png) | ![Mobile player](docs/screenshots/mobile-player.png) |

## Project structure

```
src/
  App.jsx               app shell and routing between views
  components/           player bar, expanded player, turntable, queue, review panel, views
  hooks/                useAudioPlayer, useAuth, useAdaptiveDjMode, ...
  services/             Drive, playback, DJ, recommendation, explore, galaxy logic
  db.js                 Dexie schema
tests/browser/          browser-level fixture
scripts/                verify-*.mjs browser verification scripts
public/                 static assets, service workers (sw.js, stream-sw.js), song catalogue
docs/screenshots/       README images
DJ_MODE.md              adaptive DJ design notes
BUG_FIXES.md            log of notable fixes
```

## Tech stack

- React 19 + Vite
- Dexie / IndexedDB for the local cache
- Google Identity Services + Drive API v3
- lucide-react icons
- Node's built-in test runner and ESLint
- Deployed as static files to GitHub Pages

## Known limitations

- Needs your own Google Cloud project and Drive folder; there is no hosted backend and no anonymous demo.
- Real offline mode and gapless playback are not finished.
- Lyrics are not wired up yet (the panel shows a placeholder).
- Lock-screen playback is reliable on Android; iPhone Chrome stops playback when the screen locks.
- Adaptive DJ's BPM/key data needs the worker's analysis backfill, which has not been run across a full library.

## Contributing

Issues and pull requests are welcome. Please run `npm run lint && npm test && npm run build` before opening a PR.

## License

[MIT](LICENSE) © 2026 B S Siddhartha
