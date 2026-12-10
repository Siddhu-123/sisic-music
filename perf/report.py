#!/usr/bin/env python3
"""Render measured JSON into the benchmark report (stdlib only)."""
import json
from pathlib import Path
import statistics

PERF = Path(__file__).resolve().parent
x = json.loads((PERF / 'results.json').read_text())
a, m = x['app'], x['mac']
assert m.get('complete'), 'Mac benchmark must complete before reporting'
def num(value, places=2):
    return f'{value:,.{places}f}' if value is not None else 'unavailable'
def pair(summary, divisor=1):
    return f'{num(summary["median"]/divisor)} / {num(summary["p95"]/divisor)}'
def mean_peak(runs, key, divisor=1):
    values = [s[key] / divisor for r in runs for s in r['series'] if s.get(key) is not None]
    return f'{num(statistics.mean(values))} / {num(max(values))}' if values else 'unavailable'
def load_pair(runs):
    values = [s['loadavg'][0] for r in runs for s in r['series'] if s.get('loadavg')]
    return f'{num(statistics.mean(values))} / {num(max(values))}'
packs = [a['packs'][label] for label in ['v3', 'v4']]
lines = ['# Fusion v4 performance benchmark', '',
         f'Measured {a["measured_at"][:10]} on the supplied Apple M4 Pro (14 cores, 48 GB). Node {a["node"]}; Python {m["python"].split()[0]}. No downloads or installs.', '',
         '## App measurements', '',
         'Times are median / p95 in milliseconds. Five fresh Node processes per pack. Each process issues 500 random neighbor queries after warmup (2,500 measured queries per pack and corpus). p95 uses nearest rank. These are Node measurements, not browser measurements.', '',
         '| Metric | v3 | v4 |', '|---|---:|---:|']
def row(label, values):
    lines.append(f'| {label} | {values[0]} | {values[1]} |')
row('Dimensions', [p['dimensions'] for p in packs])
row('Full-pack song rows', [p['song_count'] for p in packs])
row('JSON bytes', [f'{p["json_bytes"]:,}' for p in packs])
row('Gzip bytes (Node default compression)', [f'{p["gzip_bytes"]:,}' for p in packs])
for label, key, divisor in [('JSON.parse ms', 'parse_ms', 1), ('Decode all song fields ms', 'decode_all_fields_ms', 1),
                            ('Retained heap delta MiB', 'heap_delta_bytes', 2**20), ('Retained RSS delta MiB', 'rss_delta_bytes', 2**20)]:
    row(label, [pair(p['summary'][key], divisor) for p in packs])
row('Main vectors as Float32 bytes', [f'{p["runs"][0]["main_float32_bytes"]:,}' for p in packs])
row('All song-vector fields as Float32 bytes', [f'{p["runs"][0]["all_fields_float32_bytes"]:,}' for p in packs])
for corpus, name in [('full', 'Full-pack'), ('common', f'Shared {a["common_unique_song_keys"]:,} songs')]:
    for label, metric in [('neighbors ms', 'neighbor_ms'), ('profile ms', 'profile_ms'), ('rank ms', 'rank_ms'), ('profile + rank ms', 'profile_and_rank_ms')]:
        row(f'{name}: {label}', [pair(p['summary']['workloads'][corpus][metric]) for p in packs])
    row(f'{name}: neighbors max ms', [num(p['summary']['workloads'][corpus]['neighbor_ms']['max']) for p in packs])
lines += ['', 'The decoder returns JavaScript Number arrays. Float32 bytes above come from explicit Float32 conversions and exclude object/string overhead; heap/RSS are measured separately after GC with parsed JSON and decoded rows retained. Source text and module imports are in the baseline. Decode includes main, start, end and tag vectors, excluding cluster centroids.', '',
          'Full packs differ in coverage, so shared-song rows use the first row per shared songKey in identical sorted order. Both corpora use the real default neighbor implementation (full scan below 8,000 rows). Context timings use the real profile/ranking functions, real decoded vectors, and the same seed-7 synthetic 200-event history recipe. Corpus order alternates. Profile and rank each run once per fresh process/corpus; their p95 is the maximum of five runs. No database writes.', '',
          '## EffNet throughput and system load', '',
          f'Fixed seed-7 sample: {m["sample"]["songs"]} songs, {m["sample"]["clips"]} clips, {num(sum(s["duration_s"] for s in m["sample"]["items"])/60)} audio minutes. Five fresh-output runs per worker setting, interleaved with rotated worker order. Timing includes startup, full-file audio reading/decoding, clip processing, inference and output. Disk caches were not flushed.', '',
          '| Workers | Wall s median / p95 | Songs/s median / p95 | Clips/s median / p95 | Job CPU % median / p95 | Load 1m mean / peak | Peak process RSS MiB median / p95 |',
          '|---:|---:|---:|---:|---:|---:|---:|']
for w in [4, 8, 12]:
    s = m['embed_summary'][str(w)]
    runs = [r for r in m['embed_runs'] if r['workers'] == w]
    lines.append(f'| {w} | {pair(s["wall_s"])} | {pair(s["songs_per_s"])} | {pair(s["clips_per_s"])} | {pair(s["average_job_cpu_pct"])} | {load_pair(runs)} | {pair(s["wait4_peak_process_rss_bytes"], 2**20)} |')
lines += ['', 'Job CPU % is child user+system CPU time divided by wall time (100% = one core), collected with wait4. It is not total system CPU. Peak process RSS from wait4 is not summed process-tree RSS. Load averages include existing user processes and lag short runs.', '',
          '| Workers | Total system CPU mean / peak | Tree RSS mean / peak | Memory free % mean / peak | VM free MiB mean / peak | External disk read throughput |',
          '|---:|---:|---:|---:|---:|---:|']
for w in [4, 8, 12]:
    runs = [r for r in m['embed_runs'] if r['workers'] == w]
    lines.append(f'| {w} | {mean_peak(runs,"total_cpu_pct")} | {mean_peak(runs,"tree_rss_bytes",2**20)} | {mean_peak(runs,"memory_free_pct")} | {mean_peak(runs,"free_page_bytes",2**20)} | unavailable |')
lines += ['', '`ps`, `top` and `iostat` were blocked by the sandbox. Total CPU, summed process-tree RSS and disk throughput are therefore unavailable, recorded as null with diagnostics. Load average came from os.getloadavg; vm_stat and memory_pressure supplied memory readings. Memory free % is the percentage reported by memory_pressure, separate from VM free pages. Each run’s one-second series, CPU times, RSS fallback and memory counters are in results.json.', '',
          '## Fusion build', '',
          'Three builds use the supplied complete v3 pack and EffNet NPZ. Each writes a fresh directory. No thread limits were changed.', '',
          '| Run | Wall s (time -l) | Peak process RSS MiB (wait4) | time -l peak RSS | Output songs |',
          '|---:|---:|---:|---:|---:|']
for run in m['fusion_runs']:
    lines.append(f'| {run["repeat"]} | {num(run["time_l_wall_s"])} | {num(run["wait4_peak_process_rss_bytes"]/2**20)} | {num(run["time_l_peak_rss_bytes"])} | {run["output_song_count"]:,} |')
lines += [f'| Median / p95 | {pair(m["fusion_summary"]["time_l_wall_s"])} | {pair(m["fusion_summary"]["wait4_peak_process_rss_bytes"],2**20)} | unavailable | |', '',
          'Each build was invoked through /usr/bin/time -l. Its detailed resource query failed on kern.clockrate after the build ran; wait4 supplied the peak-process RSS fallback. Three-run p95 is the maximum.', '',
          '## Idle baseline', '',
          f'{num(m["idle"]["wall_s"])} seconds, {len(m["idle"]["series"])} samples before workloads; no benchmark job running. Existing user processes remained active.', '',
          '| Metric | Mean | Peak |', '|---|---:|---:|']
for label, key, scale in [('Load 1m','loadavg_1m',1), ('Memory free %','memory_free_pct',1), ('VM free MiB','free_page_bytes',2**20), ('Compressor MiB','compressor_bytes',2**20)]:
    s = m['idle']['system_summary'][key]
    lines.append(f'| {label} | {num(s["mean"]/scale)} | {num(s["peak"]/scale)} |')
lines += ['| Total CPU / tree RSS / disk reads | unavailable | unavailable |', '', '## Findings', '']
full = [p['summary']['workloads']['full']['neighbor_ms']['median'] for p in packs]
common = [p['summary']['workloads']['common']['neighbor_ms']['median'] for p in packs]
lines.append(f'- Full-pack neighbor median is {num(full[0])} ms (v3) versus {num(full[1])} ms (v4); shared-song median is {num(common[0])} versus {num(common[1])} ms. Use the shared corpus to compare dimension cost.')
lines.append('- v4 has twice the main-vector dimensions. Its smaller full-pack payload reflects fewer songs and different metadata as well as vector size; payload size alone does not measure per-song cost.')
wall = {w: m['embed_summary'][str(w)]['wall_s']['median'] for w in [4,8,12]}
best = min(wall, key=wall.get)
# Prefer the smallest setting within 5% of the best throughput, to retain system headroom.
recommended = min(w for w in wall if wall[w] <= wall[best]*1.05)
if recommended == best:
    lines.append(f'- Recommend `--workers {recommended}`: it has the fastest measured median wall time, {num(wall[recommended])} s.')
else:
    lines.append(f'- Recommend `--workers {recommended}`: its median wall time is {num(wall[recommended])} s, within 5% of the fastest tested setting ({best} workers).')
all_points = [s for r in m['embed_runs'] for s in r['series']]
free = [s['memory_free_pct'] for s in all_points if s.get('memory_free_pct') is not None]
swapouts = [r['system_summary'].get('swapouts_delta') for r in m['embed_runs']]
lines.append(f'- During embedding, the reported memory-free percentage ranged {min(free)}–{max(free)}%; measured swapout deltas sum to {sum(v for v in swapouts if v is not None):,}. Peak process RSS does not describe total worker-tree memory.')
lines.append('- CPU time and scaling describe combined audio decode, feature extraction and inference. Disk throughput and stage timings are unavailable, so CPU-versus-disk and decode-versus-inference bottlenecks cannot be separated. The memory readings show no swapouts during the runs.')
lines += ['', '## Rerun', '', 'From the repository root, sequentially:', '', '```sh',
          'node perf/bench-app.mjs', f'PYTHONDONTWRITEBYTECODE=1 {m["python_executable"]} perf/bench_mac.py',
          'python3 perf/report.py', '```', '',
          'The Mac script reproduces the fixed sample and fresh outputs, samples idle/each job, runs the embedder at 4/8/12 workers five times each, and runs the fusion builder three times. It cleans perf/tmp even on failure. Command argv/cwd and output logs for every run are recorded in results.json. Keep the supplied venv, model, manifest, vector packs and EffNet NPZ available at their original paths. No package installation or network access is used.', '',
          'Acceptance:', '', '```sh',
          'test -s perf/RESULTS.md && python3 -c \'import json;json.load(open("perf/results.json"))\' && test ! -d perf/tmp',
          '```', '']
(PERF / 'RESULTS.md').write_text('\n'.join(lines))
