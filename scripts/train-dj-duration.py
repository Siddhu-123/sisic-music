"""Train and evaluate a compact overlap-length prior from Raveform alignments."""
import argparse
import gzip
import hashlib
import json
import math
import re
import zipfile
from pathlib import Path

import numpy as np

def partition(value):
    return int.from_bytes(hashlib.sha256(value.encode()).digest()[:4], "big") % 10 < 2

def rows(archive, member):
    with archive.open(member) as stream:
        for line in stream:
            if line.strip():
                yield json.loads(line)

def features(out_bpm, in_bpm, exit_fraction):
    gap = abs(math.log2(out_bpm / in_bpm))
    return [1., (out_bpm - 125) / 25, min(gap, abs(gap - 1), .5), exit_fraction]

def prepare(path):
    with zipfile.ZipFile(path) as archive:
        def member(ending):
            return next(name for name in archive.namelist() if name.endswith("/" + ending))
        tracks = {t["id"]: t for t in rows(archive, member("tracks.jsonl"))}
        mixes = {m["id"]: m for m in rows(archive, member("mixes.jsonl"))}
        def track_group(identifier):
            return re.sub(r"[^\w]", "", tracks[identifier]["title"].casefold()) or identifier
        def bpm(row):
            beats = row["mixout_beat_track"] - row["mixin_beat_track"]
            seconds = row["mixout_time_track"] - row["mixin_time_track"]
            return 60 * beats / seconds if beats > 0 and seconds > 0 else 0
        for name in sorted(archive.namelist()):
            if not name.endswith(".align.jsonl"):
                continue
            points = {a["track_id"]: a for a in rows(archive, name) if a.get("matched_beats", 0) >= 48 and a.get("match_rate", 0) >= .12}
            mix_id = Path(name).name.split(".")[0]
            timeline = [t["id"] for t in mixes.get(mix_id, {}).get("tracklist", [])]
            split = partition(mix_id)
            for left, right in zip(timeline, timeline[1:]):
                if not left or not right or left == right or left not in points or right not in points or left not in tracks or right not in tracks:
                    continue
                # Only pairs whose mix and both recording groups share a partition.
                if partition(track_group(left)) != split or partition(track_group(right)) != split:
                    continue
                out, incoming = points[left], points[right]
                start = incoming["mixin_time_mix"]
                overlap = out["mixout_time_mix"] - start
                duration = tracks[left].get("duration") or 0
                out_bpm, in_bpm = bpm(out), bpm(incoming)
                if not (4 <= overlap <= 42 and out["mixin_time_mix"] < start
                        and out["mixout_time_mix"] < incoming["mixout_time_mix"]
                        and 65 <= out_bpm <= 190 and 65 <= in_bpm <= 190 and duration > 0):
                    continue
                exit_at = out["mixout_time_track"] - overlap * (out["matched_time_track"] / out["matched_time_mix"])
                if not 0 <= exit_at <= duration:
                    continue
                target = math.log2(overlap * out_bpm / 240)
                yield {"m": mix_id, "a": left, "b": right, "split": "test" if split else "train",
                       "mixIn": round(start, 2), "seconds": round(overlap, 2),
                       "x": [round(x, 6) for x in features(out_bpm, in_bpm, exit_at / duration)], "y": round(target, 6)}

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("archive", type=Path)
    parser.add_argument("dataset", type=Path)
    parser.add_argument("model", type=Path)
    args = parser.parse_args()
    examples = list(prepare(args.archive))
    train = [r for r in examples if r["split"] == "train"]
    test = [r for r in examples if r["split"] == "test"]
    assert len(train) >= 100 and len(test) >= 30, (len(train), len(test))
    for key in ("a", "b", "m"):
        train_ids = {r["m"] for r in train} if key == "m" else {r[k] for r in train for k in ("a", "b")}
        assert not train_ids.intersection(r[key] for r in test)
    x = np.array([r["x"] for r in train])
    y = np.array([r["y"] for r in train])
    w = np.linalg.solve(x.T @ x + np.diag([0, 10, 10, 10]), x.T @ y)
    xt = np.array([r["x"] for r in test])
    yt = np.array([r["y"] for r in test])
    baseline = float(np.abs(yt - np.mean(y)).mean())
    error = float(np.abs(yt - xt @ w).mean())
    model = {"schema": 1, "source": "Raveform alignments", "usable": error < baseline,
             "weights": w.round(6).tolist(), "train": len(train), "test": len(test),
             "holdoutMaeLog2Bars": round(error, 5), "constantMaeLog2Bars": round(baseline, 5)}
    with gzip.open(args.dataset, "wt") as f:
        for example in examples:
            f.write(json.dumps(example, separators=(",", ":")) + "\n")
    args.model.write_text(json.dumps(model, separators=(",", ":")) + "\n")
    print(model)

if __name__ == "__main__":
    main()
