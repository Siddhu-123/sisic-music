"""Build a fused 256-D song vector pack (whitened Gemma 128D + EffNet PCA 128D)."""
from __future__ import annotations

import argparse
import base64
from datetime import datetime, timezone
import json
import math
import os
from typing import Any, Sequence

import numpy as np

from sisic_embed import core

PCA_MODEL_ID = "discogs-effnet-bsdynamic-1"
VECTORS_MODEL_ID = "sisic-recs-v4/fusion-wh128-effnet128-int8"
PCA_DIMS = 128
FUSED_DIMS = 256
BOUNDARY_DIMS = 64


def fit_pca(vec1280_rows: np.ndarray, n_components: int = PCA_DIMS) -> tuple[np.ndarray, np.ndarray]:
    """Fit PCA on all effnet rows via SVD of mean-centred matrix."""
    x = np.asarray(vec1280_rows, dtype=np.float32)
    if x.ndim != 2 or x.shape[0] == 0:
        raise ValueError(f"Expected non-empty 2D array for PCA fit, got shape {x.shape}")
    mean = x.mean(axis=0).astype(np.float32)
    centered = x - mean
    _, _, vt = np.linalg.svd(centered, full_matrices=False)
    if vt.shape[0] < n_components:
        pad = np.zeros((n_components - vt.shape[0], vt.shape[1]), dtype=vt.dtype)
        components = np.vstack([vt, pad])[:n_components].astype(np.float32)
    else:
        components = vt[:n_components].astype(np.float32)
    return mean, components


def project_effnet(
    vec1280_rows: np.ndarray,
    mean: np.ndarray,
    components: np.ndarray,
) -> np.ndarray:
    """Project effnet vector(s) with (X - mean) @ components.T, then L2-normalise."""
    x = np.asarray(vec1280_rows, dtype=np.float32)
    single = x.ndim == 1
    if single:
        x = x[None, :]
    mean_arr = np.asarray(mean, dtype=np.float32)
    comp_arr = np.asarray(components, dtype=np.float32)
    projected = (x - mean_arr) @ comp_arr.T
    normed = core.l2_normalize(projected, axis=-1)
    return normed[0] if single else normed


def save_pca(path: str, mean: np.ndarray, components: np.ndarray, model_id: str = PCA_MODEL_ID) -> None:
    """Save PCA mean, components, and model_id to an .npz file."""
    parent = os.path.dirname(os.path.abspath(path))
    if parent:
        os.makedirs(parent, exist_ok=True)
    np.savez(
        path,
        mean=np.asarray(mean, dtype=np.float32),
        components=np.asarray(components, dtype=np.float32),
        model_id=np.array(model_id),
    )


def load_pca(path: str) -> tuple[np.ndarray, np.ndarray]:
    """Load (mean, components) from a saved PCA .npz file."""
    with np.load(path, allow_pickle=False) as data:
        mean = np.asarray(data["mean"], dtype=np.float32)
        components = np.asarray(data["components"], dtype=np.float32)
    return mean, components


def quantize_int8(vec: np.ndarray) -> tuple[np.ndarray, float]:
    """Symmetric int8 quantisation: scale = max(abs(x))/127 (1.0 if ~0), q = clip(rint(x/scale), -127, 127)."""
    x = np.asarray(vec, dtype=np.float32)
    max_abs = float(np.max(np.abs(x))) if x.size else 0.0
    scale = max_abs / 127.0 if max_abs > 1e-12 else 1.0
    q = np.clip(np.rint(x / scale), -127, 127).astype(np.int8)
    return q, float(scale)


def encode_i8_b64(q: np.ndarray) -> str:
    """Encode a 1-D int8 array as standard base64 ASCII string."""
    arr = np.ascontiguousarray(q, dtype=np.int8)
    return base64.b64encode(arr.tobytes()).decode("ascii")


def cosine_similarity(a: np.ndarray, b: np.ndarray) -> float:
    """Cosine similarity between two 1-D vectors."""
    a64 = np.asarray(a, dtype=np.float64)
    b64 = np.asarray(b, dtype=np.float64)
    denom = float(np.linalg.norm(a64) * np.linalg.norm(b64))
    if denom <= 1e-12:
        return 0.0
    return float(np.dot(a64, b64) / denom)


def _load_manifest_map(manifest_path: str | None) -> dict[str, dict[str, Any]]:
    if not manifest_path:
        return {}
    with open(manifest_path, "r", encoding="utf-8") as f:
        items = json.load(f)
    by_key: dict[str, dict[str, Any]] = {}
    if isinstance(items, list):
        for entry in items:
            if isinstance(entry, dict) and entry.get("songKey") is not None:
                sk = str(entry["songKey"])
                if sk not in by_key:
                    by_key[sk] = entry
    return by_key


def build_fusion_pack(
    pack_path: str,
    effnet_path: str,
    out_dir: str,
    pca_out: str | None = None,
    manifest_path: str | None = None,
    meta_json_path: str | None = None,
) -> dict[str, Any]:
    """Build fused vector pack and write vectors-v4.json, pack-v4-manifest.json, and PCA npz."""
    os.makedirs(out_dir, exist_ok=True)
    pca_target = pca_out or os.path.join(out_dir, "effnet-pca128.npz")

    with np.load(pack_path, allow_pickle=True) as pack:
        pack_song_keys = [str(x) for x in pack["song_keys"]]
        pack_file_hashes = [str(x) for x in pack["file_hashes"]]
        pack_artists = ["" if x is None else str(x) for x in pack["artists"]]
        pack_albums = ["" if x is None else str(x) for x in pack["albums"]]
        pack_has_clips = np.asarray(pack["has_clips"], dtype=bool)
        wh128_q = np.asarray(pack["wh128_q"], dtype=np.int8)
        wh128_s = np.asarray(pack["wh128_s"], dtype=np.float16)
        start64_q = np.asarray(pack["start64_q"], dtype=np.int8)
        start64_s = np.asarray(pack["start64_s"], dtype=np.float16)
        end64_q = np.asarray(pack["end64_q"], dtype=np.int8)
        end64_s = np.asarray(pack["end64_s"], dtype=np.float16)
        tag_q = np.asarray(pack["tag_q"], dtype=np.int8)
        tag_s = np.asarray(pack["tag_s"], dtype=np.float16)
        tag_vocab = [str(x) for x in pack["tag_vocab"].tolist()]

    with np.load(effnet_path, allow_pickle=True) as eff:
        eff_song_keys = [str(x) for x in eff["song_keys"]]
        vec1280 = np.asarray(eff["vec1280"], dtype=np.float32)

    manifest_by_key = _load_manifest_map(manifest_path)
    # Optional vectors-v3.json (or vectors.json): per-fileHash filename/title/album the app matcher uses.
    meta_by_hash: dict[str, dict[str, Any]] = {}
    if meta_json_path:
        with open(meta_json_path, "r", encoding="utf-8") as f:
            for r in json.load(f).get("songs", []):
                meta_by_hash.setdefault(str(r.get("fileHash") or ""), r)

    # Index usable pack rows (has_clips == True) in order so each row can be consumed at most once.
    usable_pack_indices: dict[str, list[int]] = {}
    total_usable_pack = 0
    for idx, (sk, usable) in enumerate(zip(pack_song_keys, pack_has_clips)):
        if usable:
            total_usable_pack += 1
            usable_pack_indices.setdefault(sk, []).append(idx)

    used_pack_rows: set[int] = set()

    # Tier 3 index: normalised filename stem -> usable pack rows (filenames come from the v3 metadata).
    def _stem(name: str) -> str:
        return os.path.splitext(os.path.basename(str(name or "")))[0].strip().lower()

    rows_by_stem: dict[str, list[int]] = {}
    for idx, usable in enumerate(pack_has_clips):
        if usable:
            st = _stem(meta_by_hash.get(pack_file_hashes[idx], {}).get("filename", ""))
            if st:
                rows_by_stem.setdefault(st, []).append(idx)

    def claim_pack_row(key: str) -> int | None:
        candidates = usable_pack_indices.get(key)
        if not candidates:
            return None
        for c in candidates:
            if c not in used_pack_rows:
                used_pack_rows.add(c)
                return c
        return None

    # Step 1: Join each effnet row to a pack row (exact first, then fallback via manifest artist/track).
    matched_pairs: list[tuple[int, int]] = []
    exact_matches = 0
    fallback_matches = 0
    filename_matches = 0
    unmatched_effnet = 0

    for eff_idx, eff_key in enumerate(eff_song_keys):
        pack_idx = claim_pack_row(eff_key)
        if pack_idx is not None:
            matched_pairs.append((eff_idx, pack_idx))
            exact_matches += 1
            continue

        m_entry = manifest_by_key.get(eff_key)
        if m_entry is not None and ("artist" in m_entry or "track" in m_entry):
            fb_key = core.song_key(m_entry.get("artist"), m_entry.get("track"))
            pack_idx = claim_pack_row(fb_key)
            if pack_idx is not None:
                matched_pairs.append((eff_idx, pack_idx))
                fallback_matches += 1
                continue

        if m_entry is not None:
            st = _stem(m_entry.get("path") or m_entry.get("filename") or "")
            for c in rows_by_stem.get(st, []):
                if c not in used_pack_rows:
                    used_pack_rows.add(c)
                    matched_pairs.append((eff_idx, c))
                    filename_matches += 1
                    break
            else:
                unmatched_effnet += 1
            continue

        unmatched_effnet += 1

    unmatched_pack = total_usable_pack - len(used_pack_rows)

    # Step 2: Fit PCA-128 on ALL effnet vec1280 rows and save to pca_target.
    mean, components = fit_pca(vec1280, n_components=PCA_DIMS)
    save_pca(pca_target, mean, components, model_id=PCA_MODEL_ID)

    # Step 3 & 4: Build fused vectors, quantise, and assemble output records.
    inv_sqrt2 = 1.0 / math.sqrt(2.0)
    songs_out: list[dict[str, Any]] = []
    cosines: list[float] = []

    for eff_idx, pack_idx in matched_pairs:
        eff_key = eff_song_keys[eff_idx]
        out_key = pack_song_keys[pack_idx]  # the key the app already matched for v3
        m_entry = manifest_by_key.get(eff_key)
        meta = meta_by_hash.get(pack_file_hashes[pack_idx], {})
        title = str(meta.get("title") or "")
        if not title and m_entry is not None and m_entry.get("track") is not None:
            title = str(m_entry["track"])

        # Dequantise wh128 and L2-normalise
        a_deq = wh128_q[pack_idx].astype(np.float32) * float(wh128_s[pack_idx])
        a = core.l2_normalize(a_deq)

        # Project effnet row to 128D L2-normalised
        b = project_effnet(vec1280[eff_idx], mean, components)

        # Fuse and scale by 1/sqrt(2) -> unit norm 256D
        fused = (np.concatenate([a, b]).astype(np.float32) * inv_sqrt2).astype(np.float32)

        q_fused, s_fused = quantize_int8(fused)
        deq_fused = q_fused.astype(np.float32) * s_fused
        cosines.append(cosine_similarity(fused, deq_fused))

        songs_out.append(
            {
                "songKey": out_key,
                "fileHash": pack_file_hashes[pack_idx],
                "filename": str(meta.get("filename") or ""),
                "artist": str(meta.get("artist") or pack_artists[pack_idx]),
                "album": str(meta.get("album") or pack_albums[pack_idx]),
                "title": title,
                "vectorI8": encode_i8_b64(q_fused),
                "vectorScale": float(s_fused),
                "startI8": encode_i8_b64(start64_q[pack_idx]),
                "startScale": float(start64_s[pack_idx]),
                "endI8": encode_i8_b64(end64_q[pack_idx]),
                "endScale": float(end64_s[pack_idx]),
                "tagI8": encode_i8_b64(tag_q[pack_idx]),
                "tagScale": float(tag_s[pack_idx]),
            }
        )

    vectors_doc = {
        "model": VECTORS_MODEL_ID,
        "dimensions": FUSED_DIMS,
        "boundaryDimensions": BOUNDARY_DIMS,
        "tagDimensions": int(len(tag_vocab)),
        "tagVocab": tag_vocab,
        "generatedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        "songs": songs_out,
    }

    vectors_json_path = os.path.join(out_dir, "vectors-v4.json")
    with open(vectors_json_path, "w", encoding="utf-8") as f:
        json.dump(vectors_doc, f, ensure_ascii=False, separators=(",", ":"))
    json_bytes = os.path.getsize(vectors_json_path)

    mean_cos = float(np.mean(cosines)) if cosines else 0.0
    manifest_doc = {
        "model": VECTORS_MODEL_ID,
        "pcaModelId": PCA_MODEL_ID,
        "exact": exact_matches,
        "fallback": fallback_matches,
        "unmatchedEffnet": unmatched_effnet,
        "unmatchedPack": unmatched_pack,
        "exactMatches": exact_matches,
        "fallbackMatches": fallback_matches,
        "filenameMatches": filename_matches,
        "songsWritten": len(songs_out),
        "meanQuantisationCosine": mean_cos,
        "jsonBytes": json_bytes,
    }

    manifest_json_path = os.path.join(out_dir, "pack-v4-manifest.json")
    with open(manifest_json_path, "w", encoding="utf-8") as f:
        json.dump(manifest_doc, f, indent=2)

    return manifest_doc


def parse_args(argv: Sequence[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Build fused 256-D song vector pack.")
    parser.add_argument("--pack", required=True, help="Path to input pack .npz")
    parser.add_argument("--effnet", required=True, help="Path to input effnet .npz")
    parser.add_argument("--out-dir", required=True, help="Output directory for JSON and PCA files")
    parser.add_argument("--pca-out", default=None, help="Output path for effnet PCA .npz (default: DIR/effnet-pca128.npz)")
    parser.add_argument("--manifest", default=None, help="Optional library manifest JSON path")
    parser.add_argument("--meta-json", default=None, help="Optional vectors-v3.json for filename/title/album per fileHash")
    return parser.parse_args(argv)


def main(argv: Sequence[str] | None = None) -> int:
    args = parse_args(argv)
    manifest = build_fusion_pack(
        pack_path=args.pack,
        effnet_path=args.effnet,
        out_dir=args.out_dir,
        pca_out=args.pca_out,
        manifest_path=args.manifest,
        meta_json_path=args.meta_json,
    )
    print(json.dumps(manifest, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
