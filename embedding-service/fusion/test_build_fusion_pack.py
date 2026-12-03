"""Unit tests for fusion.build_fusion_pack using synthetic data."""
from __future__ import annotations

import base64
import io
import json
import math
import os
import tempfile
import unittest
from contextlib import redirect_stdout

import numpy as np

from fusion.build_fusion_pack import (
    PCA_MODEL_ID,
    VECTORS_MODEL_ID,
    build_fusion_pack,
    fit_pca,
    load_pca,
    main,
    project_effnet,
    quantize_int8,
)
from sisic_embed import core


class BuildFusionPackTests(unittest.TestCase):
    def setUp(self) -> None:
        self.rng = np.random.default_rng(42)
        self.num_pack = 52
        self.tag_dims = 5
        self.tag_vocab = ["chill", "electronic", "indie", "rock", "synth"]

    def _random_quantized(self, rows: int, dims: int) -> tuple[np.ndarray, np.ndarray]:
        raw = self.rng.normal(0.0, 1.0, size=(rows, dims)).astype(np.float32)
        raw = core.l2_normalize(raw, axis=-1)
        q_out = np.zeros((rows, dims), dtype=np.int8)
        s_out = np.zeros((rows,), dtype=np.float16)
        for i in range(rows):
            q, s = quantize_int8(raw[i])
            q_out[i] = q
            s_out[i] = np.float16(s)
        return q_out, s_out

    def _build_fixture(self, tmp_dir: str) -> dict[str, object]:
        # Pack has 52 rows:
        # - 0..39: exact match songs (has_clips=True)
        # - 40..44: fallback match songs (pack uses normalized core.song_key(artist, track), has_clips=True)
        # - 45..47: has_clips=False (even though effnet has matching keys for 45, 46, they must never be used)
        # - 48..51: usable pack rows that effnet never references (unmatched pack = 4)
        pack_song_keys = []
        pack_file_hashes = []
        pack_artists = []
        pack_albums = []
        pack_has_clips = []

        manifest_entries = []
        effnet_song_keys = []

        for i in range(40):
            artist = f"Artist {i}"
            track = f"Track {i}"
            sk = core.song_key(artist, track)
            pack_song_keys.append(sk)
            pack_file_hashes.append(f"hash_{i:04d}")
            pack_artists.append(artist)
            pack_albums.append(f"Album {i}")
            pack_has_clips.append(True)
            effnet_song_keys.append(sk)
            manifest_entries.append({"songKey": sk, "artist": artist, "track": track})

        for i in range(40, 45):
            artist = f"Feat & Co {i}"
            track = f"Song #{i} (Remastered)"
            canonical_sk = core.song_key(artist, track)
            legacy_effnet_sk = f"legacy-id-{i}"
            pack_song_keys.append(canonical_sk)
            pack_file_hashes.append(f"hash_{i:04d}")
            pack_artists.append(artist)
            pack_albums.append(f"Album {i}")
            pack_has_clips.append(True)
            effnet_song_keys.append(legacy_effnet_sk)
            manifest_entries.append({"songKey": legacy_effnet_sk, "artist": artist, "track": track})

        for i in range(45, 48):
            artist = f"NoClips Artist {i}"
            track = f"NoClips Track {i}"
            sk = core.song_key(artist, track)
            pack_song_keys.append(sk)
            pack_file_hashes.append(f"hash_{i:04d}")
            pack_artists.append(artist)
            pack_albums.append(f"Album {i}")
            pack_has_clips.append(False)
            if i < 47:
                # Present in effnet & manifest, but pack has_clips is False so must NOT match
                effnet_song_keys.append(sk)
                manifest_entries.append({"songKey": sk, "artist": artist, "track": track})

        for i in range(48, self.num_pack):
            artist = f"PackOnly Artist {i}"
            track = f"PackOnly Track {i}"
            sk = core.song_key(artist, track)
            pack_song_keys.append(sk)
            pack_file_hashes.append(f"hash_{i:04d}")
            pack_artists.append(artist)
            pack_albums.append(f"Album {i}")
            pack_has_clips.append(True)

        # Add 3 completely unmatched effnet rows -> total unmatched effnet = 2 (from has_clips=False) + 3 = 5
        # Total effnet rows = 40 + 5 + 2 + 3 = 50 songs.
        for j in range(3):
            effnet_song_keys.append(f"unmatched::song_{j}")

        wh128_q, wh128_s = self._random_quantized(self.num_pack, 128)
        start64_q, start64_s = self._random_quantized(self.num_pack, 64)
        end64_q, end64_s = self._random_quantized(self.num_pack, 64)
        tag_q, tag_s = self._random_quantized(self.num_pack, self.tag_dims)

        pack_path = os.path.join(tmp_dir, "pack.npz")
        np.savez(
            pack_path,
            song_keys=np.array(pack_song_keys, dtype=object),
            file_hashes=np.array(pack_file_hashes, dtype=object),
            artists=np.array(pack_artists, dtype=object),
            albums=np.array(pack_albums, dtype=object),
            has_clips=np.array(pack_has_clips, dtype=bool),
            wh128_q=wh128_q,
            wh128_s=wh128_s,
            start64_q=start64_q,
            start64_s=start64_s,
            end64_q=end64_q,
            end64_s=end64_s,
            tag_q=tag_q,
            tag_s=tag_s,
            tag_vocab=np.array(self.tag_vocab, dtype=object),
        )

        num_eff = len(effnet_song_keys)
        vec1280 = core.l2_normalize(
            self.rng.normal(0.0, 1.0, size=(num_eff, 1280)).astype(np.float32),
            axis=-1,
        )
        effnet_path = os.path.join(tmp_dir, "effnet.npz")
        np.savez(
            effnet_path,
            song_keys=np.array(effnet_song_keys, dtype=object),
            vec1280=vec1280,
            genre400=np.zeros((num_eff, 400), dtype=np.float32),
            genre_labels=np.array([f"g{k}" for k in range(400)], dtype=object),
        )

        manifest_path = os.path.join(tmp_dir, "library.json")
        with open(manifest_path, "w", encoding="utf-8") as f:
            json.dump(manifest_entries, f)

        return {
            "pack_path": pack_path,
            "effnet_path": effnet_path,
            "manifest_path": manifest_path,
            "wh128_q": wh128_q,
            "wh128_s": wh128_s,
            "vec1280": vec1280,
            "pack_file_hashes": pack_file_hashes,
        }

    def test_end_to_end_fusion_pack(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_dir:
            fx = self._build_fixture(tmp_dir)
            out_dir = os.path.join(tmp_dir, "out")
            pca_path = os.path.join(out_dir, "custom-pca128.npz")

            stdout_buf = io.StringIO()
            with redirect_stdout(stdout_buf):
                rc = main(
                    [
                        "--pack",
                        str(fx["pack_path"]),
                        "--effnet",
                        str(fx["effnet_path"]),
                        "--out-dir",
                        out_dir,
                        "--pca-out",
                        pca_path,
                        "--manifest",
                        str(fx["manifest_path"]),
                    ]
                )
            self.assertEqual(rc, 0)

            printed_manifest = json.loads(stdout_buf.getvalue())
            manifest_file = os.path.join(out_dir, "pack-v4-manifest.json")
            self.assertTrue(os.path.isfile(manifest_file))
            with open(manifest_file, "r", encoding="utf-8") as f:
                saved_manifest = json.load(f)
            self.assertEqual(printed_manifest, saved_manifest)

            # Verify join counts: 40 exact, 5 fallback, 5 unmatched effnet, 4 unmatched usable pack
            self.assertEqual(saved_manifest["exact"], 40)
            self.assertEqual(saved_manifest["fallback"], 5)
            self.assertEqual(saved_manifest["unmatchedEffnet"], 5)
            self.assertEqual(saved_manifest["unmatchedPack"], 4)
            self.assertEqual(saved_manifest["songsWritten"], 45)
            self.assertGreater(saved_manifest["meanQuantisationCosine"], 0.995)

            vectors_file = os.path.join(out_dir, "vectors-v4.json")
            self.assertTrue(os.path.isfile(vectors_file))
            self.assertEqual(saved_manifest["jsonBytes"], os.path.getsize(vectors_file))

            with open(vectors_file, "r", encoding="utf-8") as f:
                doc = json.load(f)

            # Exact top-level fields check
            expected_top_keys = {
                "model",
                "dimensions",
                "boundaryDimensions",
                "tagDimensions",
                "tagVocab",
                "generatedAt",
                "songs",
            }
            self.assertEqual(set(doc.keys()), expected_top_keys)
            self.assertEqual(doc["model"], VECTORS_MODEL_ID)
            self.assertEqual(doc["dimensions"], 256)
            self.assertEqual(doc["boundaryDimensions"], 64)
            self.assertEqual(doc["tagDimensions"], self.tag_dims)
            self.assertEqual(doc["tagVocab"], self.tag_vocab)
            self.assertEqual(len(doc["songs"]), 45)

            # Saved PCA reloads and gives an identical projection
            self.assertTrue(os.path.isfile(pca_path))
            with np.load(pca_path, allow_pickle=False) as pca_npz:
                self.assertEqual(str(pca_npz["model_id"].item()), PCA_MODEL_ID)
            mean_loaded, comp_loaded = load_pca(pca_path)
            mean_direct, comp_direct = fit_pca(fx["vec1280"])
            np.testing.assert_allclose(mean_loaded, mean_direct, atol=1e-6)
            np.testing.assert_allclose(comp_loaded, comp_direct, atol=1e-6)
            proj_loaded = project_effnet(fx["vec1280"], mean_loaded, comp_loaded)
            proj_direct = project_effnet(fx["vec1280"], mean_direct, comp_direct)
            np.testing.assert_allclose(proj_loaded, proj_direct, atol=1e-6)

            # Check that pack rows with has_clips=False (indices 45, 46, 47) are never used
            forbidden_hashes = {f"hash_{i:04d}" for i in range(45, 48)}
            written_keys = {s["songKey"] for s in doc["songs"]}
            for s in doc["songs"]:
                self.assertNotIn(s["fileHash"], forbidden_hashes)
            for j in range(3):
                self.assertNotIn(f"unmatched::song_{j}", written_keys)
            # Fallback matches are written under the pack's key, not the legacy effnet key
            for i in range(40, 45):
                self.assertNotIn(f"legacy-id-{i}", written_keys)
                self.assertIn(core.song_key(f"Feat & Co {i}", f"Song #{i} (Remastered)"), written_keys)

            # Check each written song's vectors, norms, base64 lengths, and round-trip accuracy
            cosines = []
            inv_sqrt2 = 1.0 / math.sqrt(2.0)
            for idx, song in enumerate(doc["songs"]):
                # effnet index & pack index both equal idx for 0..44 in our fixture
                a_deq = fx["wh128_q"][idx].astype(np.float32) * float(fx["wh128_s"][idx])
                a = core.l2_normalize(a_deq)
                b = project_effnet(fx["vec1280"][idx], mean_loaded, comp_loaded)
                fused = (np.concatenate([a, b]) * inv_sqrt2).astype(np.float32)

                # Fused vector has unit norm
                self.assertAlmostEqual(float(np.linalg.norm(fused)), 1.0, places=5)

                vec_bytes = base64.b64decode(song["vectorI8"])
                start_bytes = base64.b64decode(song["startI8"])
                end_bytes = base64.b64decode(song["endI8"])
                tag_bytes = base64.b64decode(song["tagI8"])

                self.assertEqual(len(vec_bytes), 256)
                self.assertEqual(len(start_bytes), 64)
                self.assertEqual(len(end_bytes), 64)
                self.assertEqual(len(tag_bytes), self.tag_dims)

                decoded_q = np.frombuffer(vec_bytes, dtype=np.int8).astype(np.float32)
                deq = decoded_q * float(song["vectorScale"])
                deq_norm = core.l2_normalize(deq)

                # Matches fused float vector within 1e-2 per component
                np.testing.assert_allclose(deq_norm, fused, atol=1e-2)

                cos = float(np.dot(fused, deq) / (np.linalg.norm(fused) * np.linalg.norm(deq)))
                cosines.append(cos)

            self.assertGreater(float(np.mean(cosines)), 0.995)

    def test_filename_tier_recovers_rows_with_different_keys(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_dir:
            fx = self._build_fixture(tmp_dir)
            # Row 0: manifest key and artist/track no longer match the pack, but the filename does.
            with open(fx["manifest_path"], encoding="utf-8") as f:
                man = json.load(f)
            man[0] = {"songKey": "legacy-file-0", "artist": "Nope", "track": "Nope", "path": "/x/Artist 0 - Track 0.mp3"}
            with open(fx["manifest_path"], "w", encoding="utf-8") as f:
                json.dump(man, f)
            with np.load(fx["effnet_path"], allow_pickle=True) as z:
                d = {k: z[k] for k in z.files}
            d["song_keys"] = d["song_keys"].copy()
            d["song_keys"][0] = "legacy-file-0"
            np.savez(fx["effnet_path"], **d)
            meta = os.path.join(tmp_dir, "meta.json")
            with open(meta, "w", encoding="utf-8") as f:
                json.dump({"songs": [{"fileHash": "hash_0000", "filename": "Artist 0 - Track 0.mp3"}]}, f)
            out = build_fusion_pack(fx["pack_path"], fx["effnet_path"], os.path.join(tmp_dir, "o"),
                                    manifest_path=fx["manifest_path"], meta_json_path=meta)
            self.assertEqual(out["filenameMatches"], 1)
            self.assertEqual(out["exact"], 39)


if __name__ == "__main__":
    unittest.main()
