#!/usr/bin/env python3
"""Offline macOS benchmark; only outputs beneath perf/. No third-party sampler deps."""
from __future__ import annotations
import argparse
import json
import math
import os
from pathlib import Path
import random
import re
import resource
import shutil
import statistics
import subprocess
import sys
import time
from datetime import datetime, timezone

PERF = Path(__file__).resolve().parent
ROOT = PERF.parent
STUDY = Path('/private/tmp/claude-501/-Users-sidslaptop--claude-spares-spare-6vAixV/220ec9d3-a12d-49bc-87d5-e0a6d6cc1e77/scratchpad/study')
VENV = STUDY / 'venv/bin/python'
MODEL = STUDY / 'models/discogs-effnet-bsdynamic-1.onnx'
MANIFEST = Path('/Volumes/Ultra Touch/Sisic Music Library/_manifest.json')
TMP = PERF / 'tmp'
LOGS = PERF / 'logs'
RESULT = PERF / 'results.json'


def stats(values):
    vals = sorted(x for x in values if x is not None)
    if not vals:
        return None
    return {'n': len(vals), 'median': statistics.median(vals), 'p95': vals[math.ceil(.95 * len(vals)) - 1],
            'mean': statistics.mean(vals), 'peak': max(vals), 'min': min(vals)}


def command(argv):
    try:
        p = subprocess.run(argv, capture_output=True, text=True, timeout=8)
        return {'argv': list(map(str, argv)), 'exit_code': p.returncode, 'stdout': p.stdout, 'stderr': p.stderr}
    except (OSError, subprocess.TimeoutExpired) as e:
        return {'argv': list(map(str, argv)), 'error': str(e)}


class Sampler:
    def __init__(self):
        # Probe once; never retry facilities the sandbox refuses.
        self.probes = {name: command(argv) for name, argv in {
            'ps': ['/bin/ps', '-A', '-o', 'pid=,ppid=,%cpu=,rss='],
            'top': ['/usr/bin/top', '-l', '1', '-n', '0'],
            'iostat': ['/usr/sbin/iostat', '-d', '-c', '1'],
        }.items()}
        # Successful probe outputs may be large; only failures need their diagnostics.
        for probe in self.probes.values():
            if probe.get('exit_code') == 0:
                probe['stdout'] = 'Available (probe output omitted)'
        self.ps_ok = self.probes['ps'].get('exit_code') == 0

    def sample(self, start, pid=None):
        point = {'elapsed_s': time.monotonic() - start, 'timestamp': datetime.now(timezone.utc).isoformat(),
                 'total_cpu_pct': None, 'tree_rss_bytes': None, 'external_disk_read_bytes_per_s': None}
        try:
            point['loadavg'] = list(os.getloadavg())
        except OSError as e:
            point['loadavg'] = None
            point['loadavg_error'] = str(e)
        vm = command(['/usr/bin/vm_stat'])
        if vm.get('exit_code') == 0:
            page = re.search(r'page size of (\d+) bytes', vm['stdout'])
            page_size = int(page.group(1)) if page else None
            counts = {k.strip().lower().replace(' ', '_').replace('"', ''): int(v)
                      for k, v in re.findall(r'^([^:\n]+):\s+(\d+)\.', vm['stdout'], re.M)}
            point['vm_stat'] = {'page_size_bytes': page_size, **counts}
            point['free_page_bytes'] = counts.get('pages_free', 0) * page_size if page_size else None
            point['compressor_bytes'] = counts.get('pages_occupied_by_compressor', 0) * page_size if page_size else None
        else:
            point['vm_stat_error'] = vm
        pressure = command(['/usr/bin/memory_pressure'])
        match = re.search(r'System-wide memory free percentage:\s+(\d+)%', pressure.get('stdout', ''))
        point['memory_free_pct'] = int(match.group(1)) if match else None
        # ps %CPU is process lifetime averaged; it is not an instantaneous system CPU reading.
        if self.ps_ok and pid:
            ps = command(['/bin/ps', '-A', '-o', 'pid=,ppid=,%cpu=,rss='])
            rows = [line.split() for line in ps.get('stdout', '').splitlines()]
            tree = {pid}
            while True:
                expanded = tree | {int(r[0]) for r in rows if len(r) == 4 and int(r[1]) in tree}
                if expanded == tree:
                    break
                tree = expanded
            point['tree_rss_bytes'] = sum(int(r[3]) * 1024 for r in rows if len(r) == 4 and int(r[0]) in tree)
        if self.probes['top'].get('exit_code') == 0:
            top = command(['/usr/bin/top', '-l', '1', '-n', '0'])
            m = re.search(r'CPU usage:\s+([\d.]+)% user,\s+([\d.]+)% sys', top.get('stdout', ''))
            if m:
                point['total_cpu_pct'] = float(m.group(1)) + float(m.group(2))
        return point


def summarize(series):
    summary = {key: stats([s.get(key) for s in series]) for key in
               ['total_cpu_pct', 'tree_rss_bytes', 'external_disk_read_bytes_per_s', 'free_page_bytes',
                'compressor_bytes', 'memory_free_pct']}
    for i, label in enumerate(['loadavg_1m', 'loadavg_5m', 'loadavg_15m']):
        summary[label] = stats([s['loadavg'][i] for s in series if s.get('loadavg')])
    if len(series) > 1 and all('vm_stat' in s for s in (series[0], series[-1])):
        for key in ['pageins', 'pageouts', 'swapins', 'swapouts', 'decompressions', 'compressions']:
            a, b = series[0]['vm_stat'].get(key), series[-1]['vm_stat'].get(key)
            summary[f'{key}_delta'] = b - a if a is not None and b is not None else None
    return summary


def save(mac):
    data = json.loads(RESULT.read_text()) if RESULT.exists() else {}
    data['mac'] = mac
    target = PERF / 'results.writing.json'
    target.write_text(json.dumps(data, indent=2) + '\n')
    target.replace(RESULT)


def run_sampled(argv, cwd, name, sampler, env):
    out, err = LOGS / f'{name}.stdout.log', LOGS / f'{name}.stderr.log'
    start = time.monotonic()
    with out.open('w') as stdout, err.open('w') as stderr:
        proc = subprocess.Popen(list(map(str, argv)), cwd=cwd, stdout=stdout, stderr=stderr, env=env)
        series = []
        next_sample = start
        try:
            while True:
                done, status, usage = os.wait4(proc.pid, os.WNOHANG)
                if done:
                    end = time.monotonic()
                    proc.returncode = os.waitstatus_to_exitcode(status)
                    break
                if time.monotonic() >= next_sample:
                    series.append(sampler.sample(start, proc.pid))
                    next_sample += 1
                time.sleep(min(.05, max(0, next_sample - time.monotonic())))
        except BaseException:
            proc.terminate()
            proc.wait()
            raise
    return {'argv': list(map(str, argv)), 'cwd': str(cwd), 'wall_s': end - start,
            'exit_code': proc.returncode, 'user_cpu_s': usage.ru_utime, 'system_cpu_s': usage.ru_stime,
            'average_job_cpu_pct': 100 * (usage.ru_utime + usage.ru_stime) / (end - start),
            'wait4_peak_process_rss_bytes': usage.ru_maxrss,
            'stdout_log': str(out.relative_to(ROOT)), 'stderr_log': str(err.relative_to(ROOT)),
            'series': series, 'system_summary': summarize(series)}



def enrich_reports(mac):
    """Keep child-reported timings/counts as well as external measurements."""
    for run in mac['embed_runs']:
        stdout = (ROOT / run['stdout_log']).read_text()
        marker = stdout.rfind('{')
        report = json.loads(stdout[marker:])
        assert report['embedded'] == 60 and report['errors'] == 0
        run['embed_report'] = report
    for run in mac['fusion_runs']:
        report = json.loads((ROOT / run['stdout_log']).read_text())
        assert report['songsWritten'] == run['output_song_count']
        run['build_report'] = report
        stderr = (ROOT / run['stderr_log']).read_text()
        match = re.search(r'([\d.]+)\s+real\s+([\d.]+)\s+user\s+([\d.]+)\s+sys', stderr)
        if match:
            run['time_l_wall_s'], run['time_l_user_s'], run['time_l_system_s'] = map(float, match.groups())
    mac['fusion_summary']['time_l_wall_s'] = stats([r.get('time_l_wall_s') for r in mac['fusion_runs']])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--embed-repeats', type=int, default=5)
    args = parser.parse_args()
    if args.embed_repeats < 5:
        parser.error('at least five embed repeats are required')
    if TMP.exists():
        raise SystemExit('perf/tmp already exists; inspect/remove it before rerunning')
    TMP.mkdir()
    LOGS.mkdir(exist_ok=True)
    env = {**os.environ, 'PYTHONDONTWRITEBYTECODE': '1', 'TMPDIR': str(TMP)}
    mac = {'started_at': datetime.now(timezone.utc).isoformat(), 'python': sys.version,
           'python_executable': sys.executable, 'logical_cpus': os.cpu_count(),
           'machine_user_supplied': 'Apple M4 Pro, 14 cores, 48 GB',
           'method': 'Sequential workloads, 1-second sampling; 10-second baseline before jobs. Five fresh-output runs per worker setting, order rotated per repeat. Wall includes interpreter/model startup, audio read/decode, inference and output. OS disk caches are not flushed. wait4 RSS is maximum process RSS, not summed tree RSS. average_job_cpu_pct is aggregated child CPU time / wall (100% = one core), not total system CPU. memory_free_pct is the percentage reported by memory_pressure, separate from VM free pages. Percentiles use nearest rank.',
           'embed_runs': [], 'fusion_runs': []}
    try:
        sampler = Sampler()
        mac['sampler_probes'] = sampler.probes
        mac['unavailable'] = {
            'total_cpu_pct': 'top blocked by sandbox' if sampler.probes['top'].get('exit_code') != 0 else None,
            'tree_rss_bytes': 'ps blocked by sandbox' if not sampler.ps_ok else None,
            'external_disk_read_bytes_per_s': 'iostat unavailable/blocked; external disk could not be resolved',
        }
        manifest = json.loads(MANIFEST.read_text())
        sample = random.Random(7).sample(manifest, 60)
        assert len({x['songKey'] for x in sample}) == 60
        assert all(Path(x['path']).is_file() for x in sample)
        sample_path = TMP / 'sample-manifest.json'
        sample_path.write_text(json.dumps(sample))
        sample_info = []
        for item in sample:
            p = command(['ffprobe', '-v', 'error', '-show_entries', 'format=duration', '-of', 'json', item['path']])
            if p.get('exit_code') != 0:
                raise RuntimeError(f'ffprobe failed: {p}')
            duration = float(json.loads(p['stdout'])['format']['duration'])
            offsets = [0.] if duration <= 30 else sorted({round(min(max(f * duration - 15, 0), duration - 30), 2) for f in (.2, .5, .8)})
            sample_info.append({**item, 'duration_s': duration, 'clip_offsets_s': offsets, 'clips': len(offsets)})
        mac['sample'] = {'seed': 7, 'manifest_count': len(manifest), 'items': sample_info,
                         'songs': len(sample), 'clips': sum(x['clips'] for x in sample_info),
                         'clip_count_method': 'ffprobe durations and unchanged embed.py clip_offsets rule'}
        # Record an otherwise idle benchmark interval; existing user processes remain running.
        start = time.monotonic()
        baseline = []
        for second in range(10):
            time.sleep(max(0, start + second - time.monotonic()))
            baseline.append(sampler.sample(start))
        time.sleep(max(0, start + 10 - time.monotonic()))
        mac['idle'] = {'wall_s': time.monotonic() - start, 'series': baseline, 'system_summary': summarize(baseline)}
        save(mac)
        print('Idle baseline complete', flush=True)
        import numpy as np
        for repeat in range(args.embed_repeats):
            workers = [4, 8, 12]
            workers = workers[repeat % 3:] + workers[:repeat % 3]
            for count in workers:
                name = f'embed-w{count}-r{repeat + 1}'
                output = TMP / f'{name}.npz'
                run = run_sampled([VENV, ROOT / 'embedding-service/effnet/embed.py', '--manifest', sample_path,
                                   '--model', MODEL, '--workers', str(count), '--out', output], ROOT, name, sampler, env)
                run.update(workers=count, repeat=repeat + 1)
                if run['exit_code'] != 0:
                    raise RuntimeError(f'{name} failed; see {run["stderr_log"]}')
                with np.load(output, allow_pickle=False) as z:
                    keys = set(z['song_keys'].tolist())
                    assert keys == {x['songKey'] for x in sample}, f'{name}: incomplete embedding output'
                    assert z['vec1280'].shape == (60, 1280)
                    assert np.isfinite(z['vec1280']).all()
                run.update(embedded_songs=len(keys), embedded_clips=mac['sample']['clips'],
                           songs_per_s=len(keys) / run['wall_s'], clips_per_s=mac['sample']['clips'] / run['wall_s'])
                mac['embed_runs'].append(run)
                save(mac)
                print(f'{name}: {run["wall_s"]:.2f}s, {run["songs_per_s"]:.3f} songs/s', flush=True)
                output.unlink()
        for repeat in range(1, 4):
            output = TMP / f'fusion-{repeat}'
            argv = ['/usr/bin/time', '-l', VENV, '-m', 'fusion.build_fusion_pack',
                    '--pack', '../../mac-app/.cache/embeddinggemma2/pack_v3.npz',
                    '--effnet', '../../studies/embedding-comparison-2026-11-16/effnet.npz',
                    '--out-dir', output, '--manifest', MANIFEST,
                    '--meta-json', '../../mac-app/.cache/embeddinggemma2/vectors-v3.json']
            run = run_sampled(argv, ROOT / 'embedding-service', f'fusion-r{repeat}', sampler, env)
            run['repeat'] = repeat
            stderr = (ROOT / run['stderr_log']).read_text()
            rss = re.search(r'(\d+)\s+maximum resident set size', stderr)
            run['time_l_peak_rss_bytes'] = int(rss.group(1)) if rss else None
            run['time_l_limitation'] = 'time -l detailed resource statistics blocked by kern.clockrate; wait4 fallback shown' if not rss else None
            # time may itself fail to report detailed stats after a successful child.
            vectors = output / 'vectors-v4.json'
            assert vectors.exists(), f'fusion build failed: {stderr[-1200:]}'
            payload = json.loads(vectors.read_text())
            assert payload['dimensions'] == 256 and len(payload['songs']) > 0
            run['output_song_count'] = len(payload['songs'])
            run['output_json_bytes'] = vectors.stat().st_size
            mac['fusion_runs'].append(run)
            save(mac)
            print(f'fusion-r{repeat}: {run["wall_s"]:.2f}s, peak process RSS {run["wait4_peak_process_rss_bytes"]} bytes', flush=True)
            shutil.rmtree(output)
        mac['embed_summary'] = {str(w): {metric: stats([r[metric] for r in mac['embed_runs'] if r['workers'] == w])
                                for metric in ['wall_s', 'songs_per_s', 'clips_per_s', 'average_job_cpu_pct', 'wait4_peak_process_rss_bytes']}
                                for w in [4, 8, 12]}
        mac['fusion_summary'] = {metric: stats([r[metric] for r in mac['fusion_runs']]) for metric in
                                 ['wall_s', 'wait4_peak_process_rss_bytes', 'time_l_peak_rss_bytes']}
        enrich_reports(mac)
        mac['finished_at'] = datetime.now(timezone.utc).isoformat()
        mac['complete'] = True
    except BaseException as e:
        mac['error'] = f'{type(e).__name__}: {e}'
        raise
    finally:
        shutil.rmtree(TMP)
        save(mac)


if __name__ == '__main__':
    main()
