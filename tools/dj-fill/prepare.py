"""Turn the Groove MIDI Dataset into 16th-note drum-fill tensors.

Reads `info.csv` (style, bpm, beat_type, time_signature, split) and the MIDI files that sit
next to it, and writes one gzipped JSON of examples to `--out`.

An example is a (previous bar, next bar[s]) window: the previous bar is the groove context the
model sees, the next bar[s] are what it must predict. Only 4-4 files are kept, the official
split is preserved, and velocities are quantised to four levels.
"""

import argparse
import csv
import gzip
import json
from collections import Counter
from pathlib import Path

# Standard Groove / GrooVAE 9-class mapping of General MIDI percussion pitches.
CLASSES = ("kick", "snare", "hhClosed", "hhOpen", "tomLow", "tomMid", "tomHigh", "crash", "ride")
GM = {
    35: "kick", 36: "kick",
    37: "snare", 38: "snare", 40: "snare",
    22: "hhClosed", 42: "hhClosed", 44: "hhClosed",
    26: "hhOpen", 46: "hhOpen",
    41: "tomLow", 43: "tomLow", 58: "tomLow",
    45: "tomMid", 47: "tomMid",
    48: "tomHigh", 50: "tomHigh",
    49: "crash", 52: "crash", 55: "crash", 57: "crash",
    51: "ride", 53: "ride", 59: "ride",
}
CLS_INDEX = {name: i for i, name in enumerate(CLASSES)}
STEPS_PER_BAR = 16
VELOCITY_LEVELS = 4

# Tempo buckets used as a conditioning token (index 0..7).
TEMPO_EDGES = (70, 85, 100, 115, 130, 150, 175)


def tempo_bucket(bpm):
    for i, edge in enumerate(TEMPO_EDGES):
        if bpm < edge:
            return i
    return len(TEMPO_EDGES)


def velocity_level(velocity):
    return max(1, min(VELOCITY_LEVELS, -(-velocity * VELOCITY_LEVELS // 127)))


def _vlq(data, pos):
    value = 0
    while True:
        byte = data[pos]
        pos += 1
        value = (value << 7) | (byte & 0x7F)
        if not byte & 0x80:
            return value, pos


def read_midi(path):
    """Minimal Standard MIDI File reader: returns (ppq, tempo_map, notes).

    `notes` is [(tick, pitch, velocity)], `tempo_map` is [(tick, microseconds_per_quarter)].
    """
    data = path.read_bytes()
    if data[:4] != b"MThd":
        raise ValueError(f"{path}: not a MIDI file")
    header_len = int.from_bytes(data[4:8], "big")
    ppq = int.from_bytes(data[12:14], "big")
    pos = 8 + header_len
    notes, tempo_map = [], []
    while pos + 8 <= len(data):
        if data[pos:pos + 4] != b"MTrk":
            break
        length = int.from_bytes(data[pos + 4:pos + 8], "big")
        end = pos + 8 + length
        pos += 8
        tick = 0
        status = None
        while pos < end:
            delta, pos = _vlq(data, pos)
            tick += delta
            byte = data[pos]
            if byte & 0x80:
                pos += 1
                status = byte
            elif status is None:
                raise ValueError(f"{path}: running status without a status byte")
            kind = status & 0xF0
            if status == 0xFF:
                meta = data[pos]
                size, pos = _vlq(data, pos + 1)
                if meta == 0x51 and size == 3:
                    tempo_map.append((tick, int.from_bytes(data[pos:pos + 3], "big")))
                pos += size
                if meta == 0x2F:
                    break
            elif status in (0xF0, 0xF7):
                size, pos = _vlq(data, pos)
                pos += size
            else:
                size = 1 if kind in (0xC0, 0xD0) else 2
                if kind == 0x90 and data[pos + 1] > 0:
                    notes.append((tick, data[pos], data[pos + 1]))
                pos += size
        pos = end
    tempo_map.sort()
    notes.sort()
    return ppq, tempo_map, notes


def note_step(tick, ppq, tempo_map, bpm):
    """Quantise a tick to a 16th-note step of the nominal `bpm` grid (handles tempo drift)."""
    seconds = 0.0
    previous_tick, previous_us = 0, 500000
    for change_tick, us in tempo_map:
        if change_tick >= tick:
            break
        seconds += (change_tick - previous_tick) * previous_us / 1e6 / ppq
        previous_tick, previous_us = change_tick, us
    seconds += (tick - previous_tick) * previous_us / 1e6 / ppq
    return int(round(seconds * bpm / 60.0 * 4))


def bar_of_step(step):
    return step // STEPS_PER_BAR


def read_bars(path, bpm, unmapped=None):
    """Returns a list of bars; each bar is {step: {cls: level}} plus the bar's hit count."""
    ppq, tempo_map, notes = read_midi(path)
    steps = {}
    for tick, pitch, velocity in notes:
        name = GM.get(pitch)
        if name is None:
            if unmapped is not None:
                unmapped[pitch] += 1
            continue
        cls = CLS_INDEX[name]
        step = note_step(tick, ppq, tempo_map, bpm)
        if step < 0:
            continue
        level = velocity_level(velocity)
        current = steps.setdefault(step, {})
        current[cls] = max(current.get(cls, 0), level)  # a re-hit keeps the louder velocity
    if not steps:
        return []
    bars = []
    for index in range(max(steps) // STEPS_PER_BAR + 1):
        bars.append({s - index * STEPS_PER_BAR: hits
                     for s, hits in steps.items() if s // STEPS_PER_BAR == index})
    return bars


def bar_hits(bar):
    return sum(len(hits) for hits in bar.values())


def encode_bar(bar):
    """Bar -> (16 bitmask tokens, [[offset, cls, level], ...] sparse velocities)."""
    patterns, velocities = [], []
    for step in range(STEPS_PER_BAR):
        hits = bar.get(step, {})
        mask = 0
        for cls, level in hits.items():
            mask |= 1 << cls
            velocities.append([step, cls, level])
        patterns.append(mask)
    return patterns, velocities


def style_of(row):
    return row["style"].split("/")[0]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--data", type=Path, default=Path(__file__).parent / ".data" / "groove")
    parser.add_argument("--out", type=Path, default=Path(__file__).parent / ".data" / "dataset.json.gz")
    args = parser.parse_args()

    rows = list(csv.DictReader((args.data / "info.csv").open()))
    styles = sorted({style_of(row) for row in rows})
    examples, skipped = [], Counter()

    # A fill clip is usually one or two bars, so its first bar has no groove bar in front of it.
    # Those are given a groove bar borrowed from a beat clip by the same drummer and style.
    parsed, unmapped = {}, Counter()
    for row in rows:
        if row["time_signature"] != "4-4":
            skipped["time signature"] += 1
            continue
        bpm = float(row["bpm"])
        if not 40 <= bpm <= 300:
            skipped["bpm"] += 1
            continue
        bars = read_bars(args.data / row["midi_filename"], bpm, unmapped)
        if not any(bar_hits(bar) >= 2 for bar in bars):
            skipped["empty"] += 1
            continue
        parsed[row["id"]] = (row, bars)
    assert not unmapped, f"unmapped MIDI pitches: {dict(unmapped)}"

    groove_pool = {}
    for row, bars in parsed.values():
        if row["beat_type"] != "beat":
            continue
        key = (row["drummer"], style_of(row), row["split"])
        # Prefer a real groove bar (skipping bar 0 count-ins) over a sparse pickup bar.
        candidates = bars[1:] + bars[:1]
        for min_hits in (6, 2):
            chosen = next((bar for bar in candidates if bar_hits(bar) >= min_hits), None)
            if chosen is not None:
                groove_pool.setdefault(key, (row["id"], encode_bar(chosen)))
                break

    for row, bars in parsed.values():
        hits = [bar_hits(bar) for bar in bars]
        split, style = row["split"], style_of(row)
        # Keep groove donors strictly inside the target split so no groove leaks across splits.
        borrowed = groove_pool.get((row["drummer"], style, split))
        # Beat clips contribute one continuation example each so the beat/fill token is trained
        # without drowning the (much scarcer) fills. Prefer bar 2 when bar 1 is a full groove bar.
        if row["beat_type"] == "beat":
            beat_start = 2 if len(bars) >= 4 and hits[1] >= 4 and hits[2] >= 4 else 1
            starts = [beat_start] if beat_start < len(bars) else []
        else:
            starts = range(len(bars))
        min_bar_hits = 4 if row["beat_type"] == "fill" else 2
        for start in starts:
            if hits[start] < min_bar_hits:
                continue
            if start and hits[start - 1] >= 4:
                context, context_file = encode_bar(bars[start - 1]), row["id"]
            elif row["beat_type"] == "fill" and borrowed:
                context_file, context = borrowed
                skipped["context borrowed"] += 1
            elif start and hits[start - 1] >= 2:
                context, context_file = encode_bar(bars[start - 1]), row["id"]
            else:
                continue
            for width in (1, 2):
                window = hits[start:start + width]
                if len(window) < width or any(h < min_bar_hits for h in window):
                    continue
                encoded = [encode_bar(bar) for bar in bars[start:start + width]]
                examples.append({
                    "file": row["id"],
                    "contextFile": context_file,
                    "style": style,
                    "bpm": float(row["bpm"]),
                    "type": row["beat_type"],
                    "split": split,
                    "bars": width,
                    "context": [context[0], context[1]],
                    "target": [[bar[0], bar[1]] for bar in encoded],
                })

    assert examples, "no examples were prepared"
    file_split = {row["id"]: row["split"] for row, _ in parsed.values()}
    for example in examples:
        assert file_split[example["file"]] == example["split"], f"target split mismatch: {example['file']}"
        assert file_split[example["contextFile"]] == example["split"], f"donor split mismatch: {example['contextFile']}"
    train_files = {e["file"] for e in examples if e["split"] == "train"} | {
        e["contextFile"] for e in examples if e["split"] == "train"}
    val_files = {e["file"] for e in examples if e["split"] == "validation"} | {
        e["contextFile"] for e in examples if e["split"] == "validation"}
    test_files = {e["file"] for e in examples if e["split"] == "test"} | {
        e["contextFile"] for e in examples if e["split"] == "test"}
    assert not (train_files & test_files or train_files & val_files or val_files & test_files), (
        "official split leaked between train, validation, and test files")

    payload = {
        "classes": list(CLASSES),
        "stepsPerBar": STEPS_PER_BAR,
        "velocityLevels": VELOCITY_LEVELS,
        "tempoEdges": list(TEMPO_EDGES),
        "styles": styles,
        "examples": examples,
    }
    args.out.parent.mkdir(parents=True, exist_ok=True)
    with gzip.open(args.out, "wt") as handle:
        json.dump(payload, handle)

    counts = Counter((e["split"], e["type"], e["bars"]) for e in examples)
    hits = [sum(bin(m).count("1") for m in e["target"][0][0]) for e in examples if e["type"] == "fill"]
    print("split/type/bars examples:", dict(sorted(counts.items())))
    print("files:", len({e['file'] for e in examples}), "styles:", len(styles), "skipped:", dict(skipped))
    print("fill hits per target bar: min %d mean %.1f max %d" % (min(hits), sum(hits) / len(hits), max(hits)))
    print("wrote", args.out, args.out.stat().st_size // 1024, "KiB")


if __name__ == "__main__":
    main()
