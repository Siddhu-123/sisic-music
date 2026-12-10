# Tiny Drum-Fill Model (`djFillModel`)

Decoder-only transformer trained on the Groove MIDI Dataset to generate 1–2 bar drum fills for DJ tempo transitions in pure JavaScript (`src/services/djFillModel.js`).

## Dataset & Attribution

- **Source**: [Groove MIDI Dataset v1.0.0](https://magenta.tensorflow.org/datasets/groove) (MIDI-only), licensed under **Creative Commons Attribution 4.0 International (CC BY 4.0)** by Magenta / Google LLC.
- **Preprocessing** (`prepare.py`):
  - Keeps `4-4` time signature clips with BPM in `[40, 300]`, preserving the official `train` / `validation` / `test` split (`1063` files with prepared windows, `18` top-level styles).
  - Maps General MIDI percussion pitches (including Groove edge/rim pitches `22`, `26`, `58`) to 9 GrooVAE classes: `kick`, `snare`, `hhClosed`, `hhOpen`, `tomLow`, `tomMid`, `tomHigh`, `crash`, `ride`.
  - Quantises notes to 16th-note steps (`16` steps/bar) as 9-bit hit bitmasks (`512` vocab) and quantises velocities to `4` levels.
  - Pairs each 1–2 bar target window with the preceding bar as groove context (borrowing a real groove bar from the same drummer, style, and target split when a fill starts on bar 0).
  - Split counts: `1403` raw train (`2976` weighted with `--fill-weight 3` + 2-bar fill upweighting), `168` validation, `198` test (`50` fill windows).

## Architecture & Size

- **Model**: 5-layer causal decoder-only transformer (`dModel=128`, `nHead=4`, `dFf=384`, `dropout=0.15`, `maxPos=52`) with 4 conditioning tokens (`style`, `tempoBucket`, `beat/fill`, `bars`), 16 context tokens, and up to 32 generated 16th-note steps plus a 9×4 per-class velocity head.
- **Parameters**: `907,940` (`0.91M`).
- **Exported weights** (`src/services/djFillWeights.json`): `1,249,829` bytes (`1.19 MB`, `27/70` tensors quantised to `int8` with per-tensor scales; 1-D norms/biases in `float32`).

## Training & Evaluation

- **Device & Time**: Trained on Apple Silicon MPS (`torch 2.15.0`) for `1400` steps (`batch=64`, `lr=3e-4`, `style-dropout=0.15`, `fill-weight=3`, `bestStep=1000`) in **`70.9 s`**.

### Teacher-Forced Test-Split NLL & Perplexity vs. Baselines (`test`: 198 examples, `testFills`: 50 examples)

Scores below are teacher-forced NLL and perplexity before inference-time sampling adjustments:

| Model | Test NLL | Test Perplexity | Test Fill NLL | Test Fill Perplexity |
| --- | ---: | ---: | ---: | ---: |
| Unigram (most-frequent-pattern smoothed) | 2.5689 | 13.05 | 2.5636 | 12.98 |
| Per-position unigram (16-step) | 2.5153 | 12.37 | — | — |
| Bigram (`(step % 16, prev_token)`, Witten-Bell) | 2.1061 | 8.22 | 2.2617 | 9.60 |
| Transformer (`djFillModel`, 0.91M, **float32** checkpoint) | 1.4126 | 4.11 | 2.0498 | 7.77 |
| **Transformer (`djFillModel`, 0.91M, shipped `int8`)** | **1.4140** | **4.11** | **2.0660** | **7.89** |

- Test velocity-level accuracy (4 classes): `0.447` overall, `0.497` on `testFills` (`velocityNll=1.115`) for the shipped `int8` weights (`0.446` overall, `0.496` on `testFills`, `velocityNll=1.115` for the `float32` checkpoint).
- Inference (`src/services/djFillModel.js`): reusable scratch buffers, `8x4` unrolled `gemv`, fill-aware nucleus (`top-k=24`, `top-p=0.92`) sampling for `temperature > 0` with closing crash at `step = bars * 16`, and exact greedy argmax parity for `temperature = 0`.

## Scripts

```sh
.venv/bin/python prepare.py
.venv/bin/python train.py --steps 1400
.venv/bin/python export.py
node --test ../../src/services/djFillModel.test.js
```
