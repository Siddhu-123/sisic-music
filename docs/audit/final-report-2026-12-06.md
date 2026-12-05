# Final report: recommender, DJ and speed (2026-12-06)

Live build: commit 0e1b1d0, asset `index-2Ap-CaZd.js`. GitHub `main` = `integrate/perf` = 0e1b1d0.
Checks: 635 tests pass (1 skipped), eslint clean, build clean, deploy guard confirmed no test token in `dist`.

## Algorithm items from your prompts
| Item | Status |
|---|---|
| F8 recommender remembers what it already suggested | Done. Songs suggested and not played get a small penalty (max 0.12, half-life 12 h). Playing, liking or finishing a song resets it. The song panel says "suggested N× today, not played". |
| F14 no duplicate versions | Done. `workKey` (title without version/language tags + main artist) allows one version per list and none of the current or recent song, in recommendations, Up Next and mix ordering. |
| F15 context vectors | Already used; the docs were wrong and are fixed. |
| F16 / F17 skip model in DJ ranking | Done. The skip chance is now smoothed toward your overall skip rate, and capped while a song has under 4 plays. The DJ skips likely skips and follows the current session's mood (75/25 blend). |
| F3 DJ repeats | Fixed a real bug: the DJ could jump back to a song it played 2 tracks earlier. |
| F12 full-library DJ backfill | The code is ready (reads your local mirror first, writes to Drive in batches of 50: about 8.5k Drive calls instead of 28.7k). Not run yet: it needs the Ultra Touch drive plugged in and your OK, because it writes to Drive. |

## Speed (production build, 4,100 synthetic songs, same machine)
| Action | Before | After |
|---|---|---|
| Freeze after Like / Play (ranker retrain) | up to 11.4 s | none (0 freezes over 1 s) |
| Galaxy | 1,424 ms | 72 ms |
| Home | 248 ms | 64 ms |
| Search | 88 ms | 32 ms |
| Play | 112 ms | 56 ms |
| Ready | 88 ms | 48 ms |

How: the ranker now retrains in a background worker, only after 10 or more new outcomes, at idle time. Galaxy layout is computed in a worker. Results are cached. Cards re-render only when they change. Queue saves are smaller.

## Final review (Astra) — 7 bugs found, 7 fixed
1. Queue moved to a new storage key (v2). The old v1 key is imported once. A failed load can no longer erase a saved queue.
2. Queue edits are saved at once. A change from another tab can no longer drop a pending local edit.
3. DJ skip statistics are computed once per history snapshot, not once per candidate. At 50k plays, ranking 60 candidates took 759 ms.
4. The ranker retrains when the vector model or its size changes, or when the history shrinks.
5. If the background worker is missing or fails, the ranker still learns, at idle time.
6. Numeric and text song ids no longer collide in the saved queue.
7. The retrain trigger counts outcomes the same way the trainer does.
Also: the worker's library sync now uses an explicit revision number.

## Still open / not verified
- Numbers are from synthetic data. They have not been checked on your real signed-in library or on a phone.
- The F12 backfill run is waiting for the drive and your OK:
  `mac-app/.venv/bin/python mac-app/worker.py --backfill-dj-metadata --backfill-limit 0 --backfill-local-dir "/Volumes/Ultra Touch/Sisic Music Library" --backfill-batch-size 50`
- Older open items (TODO.md): real offline mode, gapless playback, lyrics, iPhone lock-screen playback.
