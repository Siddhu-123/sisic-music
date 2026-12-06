# Offline replay evaluation

Run strictly offline and locally on exported library and playback history files. The script never makes network calls or uploads any data; keep all exports and evaluation outputs private because playback logs reflect personal listening habits.

```sh
node scripts/replay-eval.mjs --events events.json --songs songs.json \
  --vectors vectors.json --warmup 20 > replay-results.json
```

## CLI usage

```sh
node scripts/replay-eval.mjs --events <path> [--songs <path>] [--vectors <path>] [options]
```

- `--events <path>` (required): playback history JSON.
- `--songs <path>` (required unless `--events` is an analytics export that already embeds `songs`): library song records.
- `--vectors <path>` (optional): external vectors JSON. Omit when vectors are already stored on song records or when evaluating metadata-only fallback.
- `--warmup <N>` (optional, default `20`): non-negative integer number of chronologically ordered events processed before scoring begins.
- `--profile-refresh <N>` (optional, default `20`): positive integer interval between contextual taste profile rebuilds; listening memory, play counts, likes, and session seed state still update on every event. Set `--profile-refresh 1` for exact per-event profile recalculation.
- `--quiet` (optional): suppresses `Replay X/Y events` progress lines on stderr while still printing the Markdown summary tables.
- `-h`, `--help`: prints usage and exits with status `0`.

Standard output receives JSON; progress and Markdown summary tables go to standard error. Bad CLI flags, unreadable files, invalid JSON, malformed shapes, empty song libraries, or event logs with no valid timestamped events exit with status `1` and an explanatory error on standard error.

## Supported input formats

- **Events (`--events`)**:
  - Plain JSON array of `playbackEvents` objects (`songKey`, `eventType`, parseable `createdAt`, plus optional `pickedBy`, `sourceType`, `positionSeconds`, `durationSeconds`, `sessionId`, `songKeys`).
  - Drive log format (`sisic-playback-log.json`): `{ schemaVersion, events, dailySummaries }` (or `playbackEvents` / `playbackSummaries`). Expanded with `driveLogToEvents` so `dailySummaries` extend history without double-counting events already present in `events`. Tracked `represented` summary entries with source timestamps are evaluated normally; coarse legacy daily summary counts (without per-event timestamps) update prior listening history only and are excluded from ranking/skip-risk targets (`syntheticHistoryEvents`).
  - Analytics export (`sisic-music-export-*.json`): `{ schemaVersion, songs, playbackEvents }`.
- **Songs (`--songs`)**:
  - Plain JSON array of library song records, or `{ songs: [...] }` (such as a Drive song index).
  - Deleted, duplicate, and keyless rows are excluded, and library order is canonicalised by `songKey`. Present-day aggregates (`playCount`, `playlistKeys`, `lastPlayedAt`, `vector`) are stripped so future state cannot leak into historical predictions.
- **Vectors (`--vectors`)**:
  - Object map `{ [songKey]: number[] | { vector, embeddingModel?, model? } }`.
  - Array of vector rows `[{ songKey, vector, embeddingModel? }]`.
  - Vector pack `{ model, dimensions, songs: [{ songKey, vector | vectorI8, vectorScale, ... }] }` (such as `vectors-v4.json`), matched via `matchExportToLibrary` and decoded with `decodeInt8Base64Unit`.
  - External vectors override vectors attached to song records. The active compatible vector space `(model, dimensions)` is selected deterministically (preferring pack metadata, then `GEMMA_MODEL_PREFERENCE`, then largest group). Songs lacking a valid vector in that active space are treated as unvectored (`vectorSpace.unvectoredSongs`) and use the metadata fallback.

## Chronological replay and leakage prevention

Events are sorted chronologically by `createdAt` with a deterministic tie-breaker (`eventType` phase, `songKey`, `eventType`, event id, input index) so permuted exports produce identical results. At each evaluated event `i >= warmup`:

- Predictions use only `previous` events strictly prior to `i` (never the target event, future events, or present-day song counts).
- The taste profile is first built at the start of post-warmup evaluation so warmup history is included immediately, and refreshes every `--profile-refresh` events thereafter.
- User-picked starts (including starts with unknown provenance) and completions whose start was not already an eligible target are scored as ranking queries. Plays whose start occurred before `warmup` are not scored on later completion.

## Reading the results

- **Ranking metrics** (per variant `current` and `split`):
  - `hitAt10`, `hitAt60`: fraction of evaluated queries whose target ranks in the top 10 or top 60.
  - `ndcgAt10`, `ndcgAt60`: normalised discounted cumulative gain ($1 / \log_2(\text{rank} + 1)$ when within cutoff, else `0`).
  - `mrr`: mean reciprocal rank ($1 / \text{rank}$) across all evaluated queries.
- **Calibration gap (`calibrationGap`, `byTargetVector`, `bySeedVector`)**:
  - `scoreDistribution` compares candidate score `mean`, `p10`, `p50`, and `p90` (deterministic Knuth-hashed bounded sample of up to 64 per query, 50,000 overall) between vectored and unvectored candidates.
  - `calibrationGap` reports `meanScoreGap`, `medianScoreGap`, `p90ScoreGap` (vectored minus unvectored), `catalogVectoredShare`, `top10VectoredShare`, and `top10ShareGap`.
  - `byTargetVector` splits ranking metrics by whether the evaluated target song has a compatible vector (`withVector` vs `withoutVector`, plus `gap`).
  - `bySeedVector` splits ranking metrics by whether the preceding track in the listening session (within the 20-minute session gap or matching `sessionId`) has a compatible vector (`withVector`, `withoutVector`, `noSeed`, plus `gap`).
- **Skip-risk reliability (`skipRiskAuc`, `skipRiskCalibration`)**:
  - Evaluates `predictSkip` predictions made at post-warmup starts against subsequent `user-skip` (`1`) vs completion (`0`) outcomes.
  - Reports ROC AUC (`skipRiskAuc`), Brier score (`brier`), 10-bin reliability table (`bins`), Expected Calibration Error (`ece`), and Maximum Calibration Error (`mce`).

The `split` variant separates negative skip vectors by early (`< 10s`), mid (`10s–60s`), and late (`>= 60s`) skip positions with weights `1`, `0.6`, and `0.25`. It is an offline diagnostic only and does not alter the production ranker. Replay metrics reflect historical choices rather than a randomized online test.
