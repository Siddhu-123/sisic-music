# Fusion v4 performance benchmark

Measured 2026-11-16 on the supplied Apple M4 Pro (14 cores, 48 GB). Node v22.23.4; Python 3.12.11. No downloads or installs.

> **Main-session check (Claude, 2026-11-16): the EffNet throughput table below was measured inside the Codex sandbox and is not representative.** Rerun outside the sandbox on the same seed-7 60-song sample (one run each, warm file cache): `--workers 4` 23.4 s (2.6 songs/s), `--workers 8` 13.4 s (4.5 songs/s, ~13 clips/s), `--workers 12` 15.7 s. Use **`--workers 8`**, not 4. System CPU during the 8-worker run (`top`): ~70 % busy vs ~20 % idle baseline; external-disk reads ~0 MB/s because the sample was already in the page cache. The 2026-11-16 full-library run (12 workers, cold reads from Ultra Touch) averaged 2.95 songs/s. App-side numbers below were not affected.

## App measurements

Times are median / p95 in milliseconds. Five fresh Node processes per pack. Each process issues 500 random neighbor queries after warmup (2,500 measured queries per pack and corpus). p95 uses nearest rank. These are Node measurements, not browser measurements.

| Metric | v3 | v4 |
|---|---:|---:|
| Dimensions | 128 | 256 |
| Full-pack song rows | 4960 | 3937 |
| JSON bytes | 4,658,779 | 4,160,109 |
| Gzip bytes (Node default compression) | 2,364,900 | 2,312,476 |
| JSON.parse ms | 4.99 / 5.08 | 5.39 / 5.66 |
| Decode all song fields ms | 12.88 / 13.85 | 12.63 / 12.82 |
| Retained heap delta MiB | 18.59 / 18.59 | 19.19 / 19.19 |
| Retained RSS delta MiB | 43.99 / 44.16 | 43.91 / 44.16 |
| Main vectors as Float32 bytes | 2,539,520 | 4,031,488 |
| All song-vector fields as Float32 bytes | 6,328,960 | 7,039,356 |
| Full-pack: neighbors ms | 3.50 / 4.15 | 4.66 / 5.48 |
| Full-pack: profile ms | 7.46 / 7.78 | 10.40 / 10.74 |
| Full-pack: rank ms | 80.04 / 85.44 | 60.44 / 62.01 |
| Full-pack: profile + rank ms | 87.54 / 89.62 | 71.18 / 72.56 |
| Full-pack: neighbors max ms | 5.00 | 6.39 |
| Shared 3,937 songs: neighbors ms | 2.86 / 3.60 | 4.71 / 5.83 |
| Shared 3,937 songs: profile ms | 3.52 / 6.52 | 6.16 / 10.83 |
| Shared 3,937 songs: rank ms | 47.98 / 57.51 | 40.17 / 45.92 |
| Shared 3,937 songs: profile + rank ms | 51.41 / 63.94 | 46.34 / 56.07 |
| Shared 3,937 songs: neighbors max ms | 6.58 | 12.32 |

The decoder returns JavaScript Number arrays. Float32 bytes above come from explicit Float32 conversions and exclude object/string overhead; heap/RSS are measured separately after GC with parsed JSON and decoded rows retained. Source text and module imports are in the baseline. Decode includes main, start, end and tag vectors, excluding cluster centroids.

Full packs differ in coverage, so shared-song rows use the first row per shared songKey in identical sorted order. Both corpora use the real default neighbor implementation (full scan below 8,000 rows). Context timings use the real profile/ranking functions, real decoded vectors, and the same seed-7 synthetic 200-event history recipe. Corpus order alternates. Profile and rank each run once per fresh process/corpus; their p95 is the maximum of five runs. No database writes.

## EffNet throughput and system load

Fixed seed-7 sample: 60 songs, 180 clips, 211.54 audio minutes. Five fresh-output runs per worker setting, interleaved with rotated worker order. Timing includes startup, full-file audio reading/decoding, clip processing, inference and output. Disk caches were not flushed.

| Workers | Wall s median / p95 | Songs/s median / p95 | Clips/s median / p95 | Job CPU % median / p95 | Load 1m mean / peak | Peak process RSS MiB median / p95 |
|---:|---:|---:|---:|---:|---:|---:|
| 4 | 78.77 / 90.12 | 0.76 / 0.78 | 2.29 / 2.34 | 385.10 / 388.30 | 8.77 / 16.74 | 450.00 / 462.92 |
| 8 | 125.82 / 127.45 | 0.48 / 0.48 | 1.43 / 1.44 | 776.23 / 780.37 | 9.90 / 15.66 | 456.91 / 462.27 |
| 12 | 231.94 / 233.17 | 0.26 / 0.26 | 0.78 / 0.78 | 1,119.33 / 1,133.19 | 13.56 / 16.60 | 450.00 / 450.77 |

Job CPU % is child user+system CPU time divided by wall time (100% = one core), collected with wait4. It is not total system CPU. Peak process RSS from wait4 is not summed process-tree RSS. Load averages include existing user processes and lag short runs.

| Workers | Total system CPU mean / peak | Tree RSS mean / peak | Memory free % mean / peak | VM free MiB mean / peak | External disk read throughput |
|---:|---:|---:|---:|---:|---:|
| 4 | unavailable | unavailable | 90.76 / 92.00 | 2,880.48 / 4,784.64 | unavailable |
| 8 | unavailable | unavailable | 90.63 / 91.00 | 2,665.72 / 4,703.86 | unavailable |
| 12 | unavailable | unavailable | 90.71 / 92.00 | 2,317.72 / 4,088.19 | unavailable |

`ps`, `top` and `iostat` were blocked by the sandbox. Total CPU, summed process-tree RSS and disk throughput are therefore unavailable, recorded as null with diagnostics. Load average came from os.getloadavg; vm_stat and memory_pressure supplied memory readings. Memory free % is the percentage reported by memory_pressure, separate from VM free pages. Each run’s one-second series, CPU times, RSS fallback and memory counters are in results.json.

## Fusion build

Three builds use the supplied complete v3 pack and EffNet NPZ. Each writes a fresh directory. No thread limits were changed.

| Run | Wall s (time -l) | Peak process RSS MiB (wait4) | time -l peak RSS | Output songs |
|---:|---:|---:|---:|---:|
| 1 | 0.94 | 356.70 | unavailable | 3,937 |
| 2 | 0.54 | 356.52 | unavailable | 3,937 |
| 3 | 0.54 | 356.36 | unavailable | 3,937 |
| Median / p95 | 0.54 / 0.94 | 356.52 / 356.70 | unavailable | |

Each build was invoked through /usr/bin/time -l. Its detailed resource query failed on kern.clockrate after the build ran; wait4 supplied the peak-process RSS fallback. Three-run p95 is the maximum.

## Idle baseline

10.00 seconds, 10 samples before workloads; no benchmark job running. Existing user processes remained active.

| Metric | Mean | Peak |
|---|---:|---:|
| Load 1m | 2.25 | 2.31 |
| Memory free % | 91.60 | 92.00 |
| VM free MiB | 197.93 | 299.59 |
| Compressor MiB | 815.41 | 815.42 |
| Total CPU / tree RSS / disk reads | unavailable | unavailable |

## Findings

- Full-pack neighbor median is 3.50 ms (v3) versus 4.66 ms (v4); shared-song median is 2.86 versus 4.71 ms. Use the shared corpus to compare dimension cost.
- v4 has twice the main-vector dimensions. Its smaller full-pack payload reflects fewer songs and different metadata as well as vector size; payload size alone does not measure per-song cost.
- Recommend `--workers 4`: it has the fastest measured median wall time, 78.77 s.
- During embedding, the reported memory-free percentage ranged 87–92%; measured swapout deltas sum to 0. Peak process RSS does not describe total worker-tree memory.
- CPU time and scaling describe combined audio decode, feature extraction and inference. Disk throughput and stage timings are unavailable, so CPU-versus-disk and decode-versus-inference bottlenecks cannot be separated. The memory readings show no swapouts during the runs.

## Rerun

From the repository root, sequentially:

```sh
node perf/bench-app.mjs
PYTHONDONTWRITEBYTECODE=1 /private/tmp/claude-501/-Users-sidslaptop--claude-spares-spare-6vAixV/220ec9d3-a12d-49bc-87d5-e0a6d6cc1e77/scratchpad/study/venv/bin/python perf/bench_mac.py
python3 perf/report.py
```

The Mac script reproduces the fixed sample and fresh outputs, samples idle/each job, runs the embedder at 4/8/12 workers five times each, and runs the fusion builder three times. It cleans perf/tmp even on failure. Command argv/cwd and output logs for every run are recorded in results.json. Keep the supplied venv, model, manifest, vector packs and EffNet NPZ available at their original paths. No package installation or network access is used.

Acceptance:

```sh
test -s perf/RESULTS.md && python3 -c 'import json;json.load(open("perf/results.json"))' && test ! -d perf/tmp
```
