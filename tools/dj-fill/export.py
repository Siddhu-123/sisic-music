"""Quantise the trained fill model to int8 with per-tensor scales and write the JS weights.

Also runs a greedy (temperature 0) generation on a fixed input using exactly the quantised
numbers, so the JS side can be checked against it token for token.

Usage: .venv/bin/python export.py [--out ../../src/services/djFillWeights.json]
"""

import argparse
import base64
import gzip
import json
import math
import struct
from pathlib import Path

import torch

from train import CLASSES, MAX_TARGET, STEPS_PER_BAR, VELOCITY_LEVELS, FillModel, evaluate

HERE = Path(__file__).parent

# Same default context the JS falls back to when no previous bar is supplied: a plain
# four-to-the-floor rock bar (kick 1/3, snare 2/4, closed hats on every 8th).
DEFAULT_CONTEXT = [
    ((1 << 0) if step in (0, 8) else 0)
    | ((1 << 1) if step in (4, 12) else 0)
    | ((1 << 2) if step % 2 == 0 else 0)
    for step in range(STEPS_PER_BAR)
]


def quantise(tensor):
    """int8 with a per-tensor scale; everything 1-D (norms, biases) stays float32."""
    if tensor.dim() > 1:
        scale = float(tensor.abs().max()) / 127 or 1.0
        q = torch.clamp(torch.round(tensor / scale), -127, 127).to(torch.int8)
        packed = bytes(int(v) & 0xFF for v in q.contiguous().view(-1).tolist())
        return {"dtype": "i8", "shape": list(tensor.shape), "scale": scale,
                "data": base64.b64encode(packed).decode()}, q.float() * scale
    data = struct.pack("<%df" % tensor.numel(), *tensor.float().view(-1).tolist())
    return {"dtype": "f32", "shape": list(tensor.shape), "data": base64.b64encode(data).decode()}, tensor.float()


def dequantised_state(state):
    """Rebuild the model weights from the exported int8 payload (what the JS sees)."""
    restored = {}
    for name, tensor in state.items():
        _, value = quantise(tensor)
        restored[name] = value
    return restored


def decode_tensors(tensors):
    """Decode the serialized base64 int8/float32 weight payloads into a torch state_dict."""
    restored = {}
    for name, entry in tensors.items():
        raw = base64.b64decode(entry["data"])
        shape = tuple(entry["shape"])
        if entry["dtype"] == "i8":
            vals = struct.unpack("<%db" % len(raw), raw)
            tensor = torch.tensor(vals, dtype=torch.float32).reshape(shape) * entry["scale"]
        else:
            vals = struct.unpack("<%df" % (len(raw) // 4), raw)
            tensor = torch.tensor(vals, dtype=torch.float32).reshape(shape)
        restored[name.replace("/", ".")] = tensor
    return restored


def greedy_generate(model, cfg, style, bpm_to, bars, context, bpm_from=92.0):
    """Reference generation: argmax token and argmax velocity per step (temperature 0)."""
    cond = torch.tensor([[cfg["styles"].index(style) + 1 if style in cfg["styles"] else 0,
                          next((i for i, edge in enumerate(cfg["tempoEdges"]) if bpm_to < edge),
                               len(cfg["tempoEdges"])),
                          1, bars - 1]])
    context_tokens = torch.tensor([context], dtype=torch.long)
    produced_tokens = []
    produced = []
    with torch.no_grad():
        for _ in range(bars * STEPS_PER_BAR):
            targets = torch.tensor([produced_tokens], dtype=torch.long).reshape(1, len(produced_tokens))
            logits, vlogits = model(cond, context_tokens, targets)
            # The hidden state of the last supplied token predicts the next one.
            token = int(torch.argmax(logits[:, -1], dim=-1).item())
            levels = vlogits[:, -1].reshape(CLASSES, VELOCITY_LEVELS).argmax(-1)
            produced.append({"token": token,
                             "vel": [[i, int(levels[i]) + 1] for i in range(CLASSES) if token >> i & 1]})
            produced_tokens.append(token)
    return produced


DRUM_CLASSES = ("kick", "snare", "hhClosed", "hhOpen", "tomLow", "tomMid", "tomHigh", "crash", "ride")


def context_to_masks(events):
    if events is None:
        return list(DEFAULT_CONTEXT)
    masks = [0] * STEPS_PER_BAR
    for event in events:
        masks[event["step"]] |= 1 << DRUM_CLASSES.index(event["cls"])
    return masks


def build_parity_fixtures(model, cfg):
    """Build compact 1- and 2-bar greedy parity fixtures with distinct contexts."""
    funk_context = [
        {"step": 0, "cls": "kick"}, {"step": 0, "cls": "hhClosed"},
        {"step": 2, "cls": "hhClosed"}, {"step": 3, "cls": "snare"},
        {"step": 4, "cls": "snare"}, {"step": 4, "cls": "hhClosed"},
        {"step": 6, "cls": "hhClosed"}, {"step": 7, "cls": "kick"},
        {"step": 8, "cls": "kick"}, {"step": 8, "cls": "hhClosed"},
        {"step": 10, "cls": "hhClosed"}, {"step": 11, "cls": "snare"},
        {"step": 12, "cls": "snare"}, {"step": 12, "cls": "hhClosed"},
        {"step": 14, "cls": "hhClosed"}, {"step": 15, "cls": "tomLow"},
    ]
    specs = [
        {"name": "1bar_rock_default", "bars": 1, "style": "rock", "bpmFrom": 92, "bpmTo": 128, "context": None},
        {"name": "1bar_sparse_tom", "bars": 1, "style": "rock", "bpmFrom": 88, "bpmTo": 96,
         "context": [{"step": 15, "cls": "tomLow"}]},
        {"name": "2bar_funk_custom", "bars": 2, "style": "funk", "bpmFrom": 98, "bpmTo": 112,
         "context": funk_context},
        {"name": "2bar_sparse_tom", "bars": 2, "style": "dance", "bpmFrom": 120, "bpmTo": 128,
         "context": [{"step": 15, "cls": "tomLow"}]},
    ]
    return [
        {**spec, "steps": greedy_generate(model, cfg, spec["style"], spec["bpmTo"], spec["bars"],
                                          context_to_masks(spec["context"]), spec["bpmFrom"])}
        for spec in specs
    ]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--model", type=Path, default=HERE / ".data" / "djfill.pt")
    parser.add_argument("--dataset", type=Path, default=HERE / ".data" / "dataset.json.gz")
    parser.add_argument("--out", type=Path, default=HERE.parent.parent / "src" / "services" / "djFillWeights.json")
    parser.add_argument("--reference", type=Path, default=HERE / ".data" / "reference.json")
    parser.add_argument("--parity", type=Path, default=HERE.parent.parent / "src" / "services" / "djFillParity.json")
    parser.add_argument("--parity-only", action="store_true",
                        help="Generate parity fixtures from --out weights without modifying weights")
    args = parser.parse_args()

    if args.parity_only:
        weights = json.loads(args.out.read_text())
        cfg = weights["config"]
        model = FillModel(cfg)
        model.load_state_dict(decode_tensors(weights["tensors"]))
        model.eval()
        fixtures = build_parity_fixtures(model, cfg)
        args.parity.parent.mkdir(parents=True, exist_ok=True)
        args.parity.write_text(json.dumps(fixtures, separators=(",", ":")) + "\n")
        print("wrote %d parity fixtures (%d bytes) to %s" % (len(fixtures), args.parity.stat().st_size, args.parity))
        return

    checkpoint = torch.load(args.model, map_location="cpu", weights_only=False)
    cfg = checkpoint["config"]
    state = checkpoint["state"]
    tensors = {}
    for name, tensor in state.items():
        payload, _ = quantise(tensor)
        tensors[name.replace(".", "/")] = payload

    model = FillModel(cfg)
    model.load_state_dict(decode_tensors(tensors))
    model.eval()

    reference = greedy_generate(model, cfg, "rock", 128, 1, DEFAULT_CONTEXT)
    args.reference.parent.mkdir(parents=True, exist_ok=True)
    args.reference.write_text(json.dumps(reference))

    fixtures = build_parity_fixtures(model, cfg)
    args.parity.parent.mkdir(parents=True, exist_ok=True)
    args.parity.write_text(json.dumps(fixtures, separators=(",", ":")) + "\n")

    checkpoint_results = checkpoint.get("results", {})
    results = dict(checkpoint_results)
    if "test" in checkpoint_results and "testFills" in checkpoint_results:
        results["float32"] = {
            "test": checkpoint_results["test"],
            "testFills": checkpoint_results["testFills"],
        }
    if args.dataset.exists():
        with gzip.open(args.dataset, "rt") as handle:
            examples = json.load(handle)["examples"]
        test = [e for e in examples if e["split"] == "test"]
        test_fills = [e for e in test if e["type"] == "fill"]
        cpu = torch.device("cpu")
        test_nll, _, test_acc = evaluate(model, test, cfg, cpu)
        fill_nll, fill_vel, fill_acc = evaluate(model, test_fills, cfg, cpu)
        shipped = {
            "test": {"nll": test_nll, "perplexity": math.exp(test_nll),
                     "velocityAccuracy": test_acc, "examples": len(test)},
            "testFills": {"nll": fill_nll, "perplexity": math.exp(fill_nll),
                          "velocityAccuracy": fill_acc, "velocityNll": fill_vel,
                          "examples": len(test_fills)},
        }
        results["shipped"] = shipped
        results["test"] = shipped["test"]
        results["testFills"] = shipped["testFills"]
        if "float32" in results:
            f32 = results["float32"]
            print("float32 test: nll %.4f ppl %.2f acc %.3f | fills: nll %.4f ppl %.2f acc %.3f velNll %.3f"
                  % (f32["test"]["nll"], f32["test"]["perplexity"], f32["test"]["velocityAccuracy"],
                     f32["testFills"]["nll"], f32["testFills"]["perplexity"],
                     f32["testFills"]["velocityAccuracy"], f32["testFills"]["velocityNll"]))
        print("shipped test: nll %.4f ppl %.2f acc %.3f | fills: nll %.4f ppl %.2f acc %.3f velNll %.3f"
              % (test_nll, math.exp(test_nll), test_acc, fill_nll, math.exp(fill_nll), fill_acc, fill_vel))

    payload = {
        "schema": 1,
        "source": "Groove MIDI Dataset v1.0.0 (CC BY 4.0), tools/dj-fill/train.py",
        "config": cfg,
        "results": results,
        "defaultContext": DEFAULT_CONTEXT,
        "tensors": tensors,
    }
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(payload, separators=(",", ":")))

    size = args.out.stat().st_size
    params = sum(t.numel() for t in state.values())
    i8 = sum(1 for t in tensors.values() if t["dtype"] == "i8")
    print("params %d, int8 tensors %d/%d, file %d bytes (%.2f MB)"
          % (params, i8, len(tensors), size, size / 2**20))
    densities = [sum(bin(step["token"]).count("1") for step in reference[:STEPS_PER_BAR])]
    print("greedy reference:", [step["token"] for step in reference], "bar density", densities)
    for index, step in enumerate(reference):
        print("step %2d token %3d %s" % (index, step["token"], step["vel"]))


if __name__ == "__main__":
    main()
