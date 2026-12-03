"""Incremental Discogs-EffNet song embeddings for the Sisic fusion vector pack.

Embeds each song on the same 3 x 30 s clips the EmbeddingGemma pipeline uses first
(centred at 20/50/80 % of the song), mean-pools the 1280-D clip embeddings, L2-normalises,
and also keeps the mean of the 400 Discogs genre activations.

Only songs missing from --out are embedded, so re-running after new downloads is cheap.

    python embed.py --manifest "/Volumes/Ultra Touch/Sisic Music Library/_manifest.json" \
        --model models/discogs-effnet-bsdynamic-1.onnx --out effnet.npz [--workers 12]

The model (18 MB, CC BY-NC-SA 4.0, MTG/UPF) and its label file come from
https://essentia.upf.edu/models/feature-extractors/discogs-effnet/discogs-effnet-bsdynamic-1.onnx
and .../discogs-effnet-bsdynamic-1.json. Manifest: JSON list of {songKey, path, ...}.
"""
from __future__ import annotations

import argparse
import json
import multiprocessing as mp
import os
import time
from pathlib import Path

import numpy as np

SR, CLIP = 16000, 30.0
FRACS = (0.2, 0.5, 0.8)
PATCH, HOP = 128, 62  # Essentia TensorflowPredictEffnetDiscogs defaults
EMB_DIMS, GENRE_DIMS = 1280, 400


def clip_offsets(duration: float) -> list[float]:
    """Start offsets of the 30 s clips centred at 20/50/80 % (one clip for short songs)."""
    if duration <= CLIP:
        return [0.0]
    last = duration - CLIP
    return sorted({round(min(max(f * duration - CLIP / 2, 0.0), last), 2) for f in FRACS})


_sess = _mel = _es = None


def _init(model_path: str) -> None:
    global _sess, _mel, _es
    import essentia
    import essentia.standard as es
    import onnxruntime as ort

    essentia.log.warningActive = False
    opts = ort.SessionOptions()
    opts.intra_op_num_threads = 1
    opts.inter_op_num_threads = 1
    _sess = ort.InferenceSession(model_path, opts, providers=["CPUExecutionProvider"])
    _mel = es.TensorflowInputMusiCNN()
    _es = es


def _patches(audio: np.ndarray) -> np.ndarray:
    frames = [_mel(f) for f in _es.FrameGenerator(audio, frameSize=512, hopSize=256, startFromZero=True)]
    mel = np.asarray(frames, dtype=np.float32)  # [T, 96]
    if len(mel) < PATCH:
        mel = np.pad(mel, ((0, PATCH - len(mel)), (0, 0)))
    return np.stack([mel[s:s + PATCH] for s in range(0, len(mel) - PATCH + 1, HOP)])  # [P, 128, 96]


def _embed(item: tuple[str, str]):
    key, path = item
    try:
        audio = _es.MonoLoader(filename=path, sampleRate=SR, resampleQuality=1)()
    except Exception as error:  # unreadable or missing file: report, keep going
        return key, None, f"load failed: {error}"[:200]
    try:
        duration = len(audio) / SR
        if duration < 1.0:
            return key, None, "too short to embed"
        clips = []
        names = [o.name for o in _sess.get_outputs()]
        for off in clip_offsets(duration):
            seg = audio[int(off * SR): int((off + CLIP) * SR)]
            outs = dict(zip(names, _sess.run(None, {_sess.get_inputs()[0].name: _patches(seg)})))
            clips.append(np.concatenate([outs["embeddings"].mean(0), outs["activations"].mean(0)]))
        v = np.mean(clips, 0).astype(np.float32)
        if not np.all(np.isfinite(v)):
            return key, None, "non-finite embedding"
        emb = v[:EMB_DIMS] / (np.linalg.norm(v[:EMB_DIMS]) or 1.0)
        return key, np.concatenate([emb, v[EMB_DIMS:]]).astype(np.float32), None
    except Exception as error:  # one bad file must not kill the pool and lose the batch
        return key, None, f"embed failed: {error}"[:200]


def load_store(path: Path) -> tuple[list[str], np.ndarray, np.ndarray, list[str]]:
    if not path.exists():
        return [], np.zeros((0, EMB_DIMS), np.float32), np.zeros((0, GENRE_DIMS), np.float32), []
    z = np.load(path, allow_pickle=False)
    labels = [str(x) for x in z["genre_labels"]] if "genre_labels" in z.files else []
    return [str(k) for k in z["song_keys"]], z["vec1280"], z["genre400"], labels


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--manifest", required=True, type=Path)
    ap.add_argument("--model", required=True, type=Path)
    ap.add_argument("--out", required=True, type=Path)
    ap.add_argument("--workers", type=int, default=max(1, (os.cpu_count() or 4) - 2))
    args = ap.parse_args()

    keys, vecs, genres, labels = load_store(args.out)
    have = set(keys)
    manifest = json.loads(args.manifest.read_text())
    todo = [(m["songKey"], m["path"]) for m in manifest
            if m.get("songKey") and m["songKey"] not in have and Path(m.get("path", "")).exists()]
    if not labels:
        labels = json.loads(args.model.with_suffix(".json").read_text())["classes"]
    print(f"{len(have)} already embedded, {len(todo)} to embed with {args.workers} workers", flush=True)
    if not todo:
        return

    new_keys, new_rows, errors = [], [], []
    saved = 0

    def flush() -> None:
        """Atomically write the store with every row embedded so far (a crash never leaves a half-written file)."""
        nonlocal keys, vecs, genres, saved
        if saved == len(new_rows):
            return
        rows = np.stack(new_rows[saved:])
        keys = keys + new_keys[saved:]
        vecs = np.vstack([vecs, rows[:, :EMB_DIMS]])
        genres = np.vstack([genres, rows[:, EMB_DIMS:]])
        saved = len(new_rows)
        tmp = args.out.with_name(args.out.stem + ".tmp.npz")
        np.savez(tmp, song_keys=np.array(keys), vec1280=vecs, genre400=genres, genre_labels=np.array(labels))
        tmp.replace(args.out)

    t0 = time.time()
    try:
        with mp.get_context("spawn").Pool(args.workers, initializer=_init, initargs=(str(args.model),)) as pool:
            for i, (key, row, err) in enumerate(pool.imap_unordered(_embed, todo, chunksize=4), 1):
                if err:
                    errors.append((key, err))
                else:
                    new_keys.append(key)
                    new_rows.append(row)
                if i % 100 == 0 or i == len(todo):
                    print(f"  {i}/{len(todo)} ({time.time() - t0:.0f}s)", flush=True)
                if len(new_rows) - saved >= 200:
                    flush()  # checkpoint so an interrupted run keeps its progress
    finally:
        flush()
    print(json.dumps({"embedded": len(new_keys), "errors": len(errors), "total": len(keys),
                      "seconds": round(time.time() - t0, 1), "error_sample": errors[:5]}, indent=1))


if __name__ == "__main__":
    main()
