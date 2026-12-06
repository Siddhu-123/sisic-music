# Offline replay evaluation

Run locally with exports from the same library:

```sh
node scripts/replay-eval.mjs --events events.json --songs songs.json \
  --vectors vectors.json --warmup 20 > replay-results.json
```

`--events` and `--songs` are required; `--vectors` and `--warmup` are optional. Standard output contains JSON; progress and a compact Markdown table go to standard error. Omit `--vectors` when vectors are already on song records. Keep the exports and results private: playback history can reveal personal listening habits.

## Inputs

- Events: a JSON array of IndexedDB `playbackEvents` rows. Playback rows need a `songKey`, an `eventType`, and a parseable `createdAt`; `recommendation-shown` rows can instead have a `songKeys` array. User-picked playback starts and playback completions are evaluation targets; skip events contribute to the prior listening history. Starts with no resolved picker are treated as user picks, including imported history where the picker is unknown; this can include auto-advance starts with incomplete provenance. Fields such as `pickedBy`, `startedBy`, `positionSeconds`, and `durationSeconds` affect interpretation of the events.
- Songs: a JSON array of library song records keyed by `songKey`. Song metadata and optional numeric `vector` arrays are used by the recommendation functions.
- Vectors: an optional JSON object mapping each `songKey` to a numeric array or an object with a `vector` array. Entries override vectors on matching songs. Use vectors from a consistent embedding space.

Events are processed in chronological order. The evaluator builds each prediction from earlier events only. The taste profile is refreshed every 20 processed events; listening memory and play counts update for every event. Rankings between profile refreshes are therefore an approximation of a full recalculation. For a completion paired with a start, it uses the prediction made before that start. A completion is not counted again when its start was already an eligible target. A completion without a recorded start is scored at the completion event. Warm-up is measured in events, so it should be large enough to provide useful listening history. Targets outside the candidate library are excluded from ranking metrics and counted as `skippedMissing`.

## Reading the results

Hit@10 and hit@60 are the fractions of evaluated targets whose song appears in the respective top ranks. MRR is the mean reciprocal rank of the target; targets outside the candidate library are excluded. Higher is better. Compare variants on the same inputs and warm-up, and check the sample counts before drawing conclusions.

Skip AUC measures how well the predicted skip risk at a start orders subsequent skips versus completions. It needs both outcome classes; a missing value means the available labels do not support the calculation, not that performance is zero.

The score distributions compare candidate scores for tracks with and without vectors using the mean and p10, p50, and p90. The vectored share of the top 10 shows whether that group dominates the recommendations; the unvectored share is its complement. Percentiles use up to 64 sampled scores per group per query, retained in a bounded sample; the JSON reports its size. Means use all candidate scores. These are calibration diagnostics, not measures of listening quality; catalog composition also affects them.

The baseline uses the current skip weighting. The split variant separates negative vectors by early, mid, and late skip kind, with weights 1, 0.6, and 0.25 respectively, so their effect on ranking can be compared against the baseline. Scores use the app’s contextual features and prior weights, ranked by raw score without stage-one filtering or artist/work diversification. The split sums are cumulative and do not apply forgiveness or time decay, so the variant changes more than the separation by skip kind. The split variant is an offline experiment and does not change the app’s production ranker.

Historical playback reflects what was available and previously chosen, not a randomized experiment. Catalog changes, missing vectors, imported histories with limited picker information, and the choice of warm-up all affect the results. Replay scores are useful for comparing changes on the same export, but they do not prove an online improvement.
