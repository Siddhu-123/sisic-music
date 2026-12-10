"""Train the tiny drum-fill transformer on the prepared Groove windows.

A decoder-only transformer sees four condition tokens (style, tempo bucket, beat/fill, bars),
then the previous bar as 16 pattern tokens, and predicts the fill bar(s) one 16th note at a
time. The 9-class hit pattern is a single token (a 9-bit mask, 512 values); velocities come
from a per-class head with four levels.

Usage: .venv/bin/python train.py [--steps 2000]
Writes `.data/djfill.pt` (float32 weights + config) and prints the test-split comparison with
two n-gram baselines.
"""

import argparse
import gzip
import json
import math
import time
from collections import Counter, defaultdict
from pathlib import Path

import torch
from torch import nn

HERE = Path(__file__).parent
VOCAB = 512
CLASSES = 9
VELOCITY_LEVELS = 4
COND = ("style", "tempo", "type", "bars")
STEPS_PER_BAR = 16
MAX_TARGET = 2 * STEPS_PER_BAR


def config_from_data(data):
    return {
        "dModel": 128,
        "nLayer": 5,
        "nHead": 4,
        "dFf": 384,
        "vocab": VOCAB,
        "classes": CLASSES,
        "velocityLevels": VELOCITY_LEVELS,
        "maxPos": 4 + STEPS_PER_BAR + MAX_TARGET,
        "styles": data["styles"],
        "tempoEdges": data["tempoEdges"],
        "condSizes": [len(data["styles"]) + 1, len(data["tempoEdges"]) + 1, 2, 2],
        "stepsPerBar": STEPS_PER_BAR,
        "dropout": 0.15,
    }


def tempo_bucket(bpm, edges):
    for i, edge in enumerate(edges):
        if bpm < edge:
            return i
    return len(edges)


def style_index(style, styles):
    return styles.index(style) + 1 if style in styles else 0


def encode(example, cfg):
    context = example["context"][0]
    targets, velocities = [], []
    bars = example["target"]
    for masks, sparse in ((bar[0], bar[1]) for bar in bars):
        targets.extend(masks)
        for step in range(STEPS_PER_BAR):
            # One 36-value row per step: 9 classes x 4 velocity levels (one-hot for hit classes).
            row = [0] * (CLASSES * VELOCITY_LEVELS)
            for hit_step, cls, level in sparse:
                if hit_step == step:
                    row[cls * VELOCITY_LEVELS + level - 1] = 1
            velocities.append(row)
    cond = [
        style_index(example["style"], cfg["styles"]),
        tempo_bucket(example["bpm"], cfg["tempoEdges"]),
        0 if example["type"] == "beat" else 1,
        example["bars"] - 1,
    ]
    return cond, context, targets, velocities


def batches(examples, cfg, batch_size, generator=None):
    order = torch.randperm(len(examples), generator=generator).tolist() if generator else list(range(len(examples)))
    for start in range(0, len(order), batch_size):
        chunk = [examples[i] for i in order[start:start + batch_size]]
        cond = torch.tensor([encode(e, cfg)[0] for e in chunk])
        context = torch.tensor([encode(e, cfg)[1] for e in chunk])
        targets = torch.zeros(len(chunk), MAX_TARGET, dtype=torch.long)
        vel = torch.zeros(len(chunk), MAX_TARGET, CLASSES * VELOCITY_LEVELS)
        mask = torch.zeros(len(chunk), MAX_TARGET)
        for row, example in enumerate(chunk):
            _, _, pattern, velocities = encode(example, cfg)
            length = len(pattern)
            targets[row, :length] = torch.tensor(pattern)
            vel[row, :length] = torch.tensor(velocities, dtype=torch.float32)
            mask[row, :length] = 1
        yield cond, context, targets, vel, mask


class Block(nn.Module):
    def __init__(self, cfg):
        super().__init__()
        d = cfg["dModel"]
        self.ln1 = nn.LayerNorm(d)
        self.qkv = nn.Linear(d, 3 * d, bias=True)
        self.proj = nn.Linear(d, d)
        self.ln2 = nn.LayerNorm(d)
        self.mlp = nn.Sequential(nn.Linear(d, cfg["dFf"]), nn.GELU(approximate="tanh"), nn.Linear(cfg["dFf"], d))
        self.n_head = cfg["nHead"]

    def forward(self, x):
        b, t, d = x.shape
        h = self.ln1(x)
        q, k, v = self.qkv(h).split(d, dim=2)
        shape = (b, t, self.n_head, d // self.n_head)
        q, k, v = (z.view(shape).transpose(1, 2) for z in (q, k, v))
        a = torch.nn.functional.scaled_dot_product_attention(q, k, v, is_causal=True)
        x = x + self.proj(a.transpose(1, 2).reshape(b, t, d))
        return x + self.mlp(self.ln2(x))


class FillModel(nn.Module):
    def __init__(self, cfg):
        super().__init__()
        self.cfg = cfg
        self.tok_emb = nn.Embedding(cfg["vocab"], cfg["dModel"])
        self.pos_emb = nn.Embedding(cfg["maxPos"], cfg["dModel"])
        self.cond_emb = nn.ModuleList([nn.Embedding(size, cfg["dModel"]) for size in cfg["condSizes"]])
        self.blocks = nn.ModuleList([Block(cfg) for _ in range(cfg["nLayer"])])
        self.ln_f = nn.LayerNorm(cfg["dModel"])
        self.vel_head = nn.Linear(cfg["dModel"], CLASSES * VELOCITY_LEVELS)
        self.drop = nn.Dropout(cfg["dropout"])

    def forward(self, cond, context, targets):
        # Four condition tokens, the previous bar, then the bar(s) to predict.
        parts = [self.cond_emb[slot](cond[:, slot]).unsqueeze(1)
                 for slot in range(len(self.cfg["condSizes"]))]
        parts.append(self.tok_emb(context))
        parts.append(self.tok_emb(targets))
        x = torch.cat(parts, dim=1)
        positions = torch.arange(x.size(1), device=x.device)
        x = self.drop(x + self.pos_emb(positions).unsqueeze(0))
        for block in self.blocks:
            x = block(x)
        h = self.ln_f(x)[:, 4 + STEPS_PER_BAR - 1:]
        return h @ self.tok_emb.weight.t(), self.vel_head(h)


def pattern_loss(logits, targets, mask):
    logits = logits[:, :MAX_TARGET]
    loss = nn.functional.cross_entropy(
        logits.reshape(-1, VOCAB), targets.reshape(-1), reduction="none")
    return (loss * mask.reshape(-1)).sum() / mask.sum()


def velocity_loss(logits, vel, mask, present):
    logits = logits[:, :MAX_TARGET].reshape(-1, CLASSES, VELOCITY_LEVELS)
    present = present.reshape(-1, CLASSES)
    vel = vel[:, :MAX_TARGET].reshape(-1, CLASSES, VELOCITY_LEVELS)
    if present.sum() == 0:
        return logits.sum() * 0
    loss = nn.functional.cross_entropy(logits[present].float(), vel[present].float(), reduction="sum")
    return loss / present.sum()


def present_mask(targets):
    return torch.stack([(targets >> c) & 1 for c in range(CLASSES)], dim=2).bool()


def evaluate(model, examples, cfg, device):
    """Returns (pattern nll, velocity cross-entropy, velocity-level accuracy)."""
    model.eval()
    total, steps, velocity, hits, correct = 0.0, 0, 0.0, 0, 0
    with torch.no_grad():
        for cond, context, targets, vel, mask in batches(examples, cfg, 128):
            cond, context, targets, vel, mask = (z.to(device) for z in (cond, context, targets, vel, mask))
            logits, vlogits = model(cond, context, targets)
            present = present_mask(targets).to(device) & mask.unsqueeze(2).bool()
            total += pattern_loss(logits, targets, mask).item() * mask.sum().item()
            steps += int(mask.sum().item())
            velocity += velocity_loss(vlogits, vel, mask, present).item() * present.sum().item()
            levels = vlogits[:, :MAX_TARGET].reshape(-1, CLASSES, VELOCITY_LEVELS).argmax(-1)
            truth = vel[:, :MAX_TARGET].reshape(-1, CLASSES, VELOCITY_LEVELS).argmax(-1)
            flat = present.reshape(-1, CLASSES)
            correct += int((levels[flat] == truth[flat]).sum().item())
            hits += int(present.sum().item())
    model.train()
    return total / steps, (velocity / hits if hits else 0.0), (correct / hits if hits else 0.0)


def unigram_baseline(train_examples, cfg, test_examples, by_position=False):
    """Most-frequent-pattern baseline; optionally a per-step-position (16-gram) version."""
    counts = defaultdict(Counter)
    for example in train_examples:
        _, _, pattern, _ = encode(example, cfg)
        for index, token in enumerate(pattern):
            counts[index % STEPS_PER_BAR if by_position else 0][token] += 1
    total, steps = 0.0, 0
    for example in test_examples:
        _, _, pattern, _ = encode(example, cfg)
        for index, token in enumerate(pattern):
            counter = counts[index % STEPS_PER_BAR if by_position else 0]
            key = index % STEPS_PER_BAR if by_position else 0
            total -= math.log((counter[token] + 1) / (sum(counter.values()) + VOCAB))
            steps += 1
    return total / steps


def bigram_baseline(train_examples, cfg, test_examples):
    """Witten-Bell interpolated bigram baseline with verified probability normalisation."""
    counts = defaultdict(Counter)
    fallback = Counter()
    for example in train_examples:
        _, _, pattern, _ = encode(example, cfg)
        previous = -1
        for index, token in enumerate(pattern):
            counts[(index % STEPS_PER_BAR, previous)][token] += 1
            fallback[token] += 1
            previous = token
    fallback_total = sum(fallback.values())
    unigram_dist = [(fallback[t] + 1) / (fallback_total + VOCAB) for t in range(VOCAB)]
    assert abs(sum(unigram_dist) - 1.0) < 1e-9, "unigram fallback must sum to 1"

    dists = {}
    for key, counter in counts.items():
        n, v = sum(counter.values()), len(counter)
        lam = n / (n + v)
        dist = [lam * (counter[t] / n) + (1.0 - lam) * unigram_dist[t] for t in range(VOCAB)]
        assert abs(sum(dist) - 1.0) < 1e-9, f"bigram distribution for {key} does not sum to 1"
        dists[key] = dist

    total, steps = 0.0, 0
    for example in test_examples:
        _, _, pattern, _ = encode(example, cfg)
        previous = -1
        for index, token in enumerate(pattern):
            dist = dists.get((index % STEPS_PER_BAR, previous), unigram_dist)
            total -= math.log(dist[token])
            steps += 1
            previous = token
    return total / steps


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--dataset", type=Path, default=HERE / ".data" / "dataset.json.gz")
    parser.add_argument("--model", type=Path, default=HERE / ".data" / "djfill.pt")
    parser.add_argument("--steps", type=int, default=1400)
    parser.add_argument("--batch", type=int, default=64)
    parser.add_argument("--lr", type=float, default=3e-4)
    parser.add_argument("--seed", type=int, default=0)
    parser.add_argument("--fill-weight", type=int, default=3,
                        help="repeat each fill example this many times in the training set")
    parser.add_argument("--style-dropout", type=float, default=0.15,
                        help="probability of masking style condition to unknown during training")
    args = parser.parse_args()

    torch.manual_seed(args.seed)
    with gzip.open(args.dataset, "rt") as handle:
        data = json.load(handle)
    cfg = config_from_data(data)
    examples = data["examples"]
    train_raw = [e for e in examples if e["split"] == "train"]
    validation = [e for e in examples if e["split"] == "validation"]
    val_fills = [e for e in validation if e["type"] == "fill"]
    test = [e for e in examples if e["split"] == "test"]
    test_fills = [e for e in test if e["type"] == "fill"]
    train = list(train_raw)
    if args.fill_weight > 1:
        fills = [e for e in train_raw if e["type"] == "fill"]
        fills_2bar = [e for e in fills if e["bars"] == 2]
        train = train + fills * (args.fill_weight - 1) + fills_2bar
    print("examples: train %d (raw %d) validation %d test %d (fills in test %d)"
          % (len(train), len(train_raw), len(validation), len(test), len(test_fills)))

    device = torch.device("mps" if torch.backends.mps.is_available() else "cpu")
    model = FillModel(cfg).to(device)
    params = sum(p.numel() for p in model.parameters())
    print("parameters: %d (%.2fM)" % (params, params / 1e6))

    opt = torch.optim.AdamW(model.parameters(), lr=args.lr, weight_decay=0.05, betas=(0.9, 0.95))
    schedule = torch.optim.lr_scheduler.OneCycleLR(opt, max_lr=args.lr, total_steps=args.steps,
                                                   pct_start=0.1)
    started = time.time()
    best = (math.inf, math.inf, None)
    order, cursor = [], 0
    for step in range(1, args.steps + 1):
        if cursor + args.batch > len(order):
            order = torch.randperm(len(train)).tolist()
            cursor = 0
        chunk = [train[i] for i in order[cursor:cursor + args.batch]]
        cursor += args.batch
        cond = torch.tensor([encode(e, cfg)[0] for e in chunk], device=device)
        if args.style_dropout > 0:
            drop_style = torch.rand(len(chunk), device=device) < args.style_dropout
            cond[drop_style, 0] = 0
        context = torch.tensor([encode(e, cfg)[1] for e in chunk], device=device)
        targets = torch.zeros(len(chunk), MAX_TARGET, dtype=torch.long, device=device)
        vel = torch.zeros(len(chunk), MAX_TARGET, CLASSES * VELOCITY_LEVELS, device=device)
        for row, example in enumerate(chunk):
            _, _, pattern, velocities = encode(example, cfg)
            targets[row, :len(pattern)] = torch.tensor(pattern, device=device)
            vel[row, :len(pattern)] = torch.tensor(velocities, device=device)
        mask = (torch.arange(MAX_TARGET, device=device).unsqueeze(0) <
                torch.tensor([len(encode(e, cfg)[2]) for e in chunk], device=device).unsqueeze(1)).float()
        present = present_mask(targets) & mask.unsqueeze(2).bool()
        logits, vlogits = model(cond, context, targets)
        loss = pattern_loss(logits, targets, mask) + 0.5 * velocity_loss(vlogits, vel, mask, present)
        opt.zero_grad()
        loss.backward()
        nn.utils.clip_grad_norm_(model.parameters(), 1.0)
        opt.step()
        schedule.step()
        if step % 100 == 0 or step == args.steps:
            val_nll, _, val_acc = evaluate(model, validation, cfg, device)
            val_fill_nll, _, _ = evaluate(model, val_fills, cfg, device)
            score = 0.4 * val_nll + 0.6 * val_fill_nll
            if score < best[0]:
                best = (score, step, {k: v.clone() for k, v in model.state_dict().items()})
            print("step %4d loss %.4f val nll %.4f fill nll %.4f val velocity-acc %.3f (%.0fs)"
                  % (step, loss.item(), val_nll, val_fill_nll, val_acc, time.time() - started), flush=True)

    train_seconds = time.time() - started
    model.load_state_dict(best[2])
    test_nll, _, test_acc = evaluate(model, test, cfg, device)
    fill_nll, fill_vel, fill_acc = evaluate(model, test_fills, cfg, device)
    uni = unigram_baseline(train_raw, cfg, test)
    uni_pos = unigram_baseline(train_raw, cfg, test, by_position=True)
    bi = bigram_baseline(train_raw, cfg, test)
    uni_fill = unigram_baseline(train_raw, cfg, test_fills)
    bi_fill = bigram_baseline(train_raw, cfg, test_fills)

    results = {
        "params": params,
        "steps": args.steps,
        "bestStep": best[1],
        "trainSeconds": round(train_seconds, 1),
        "test": {"nll": test_nll, "perplexity": math.exp(test_nll), "velocityAccuracy": test_acc,
                 "examples": len(test)},
        "testFills": {"nll": fill_nll, "perplexity": math.exp(fill_nll), "velocityAccuracy": fill_acc,
                      "velocityNll": fill_vel, "examples": len(test_fills)},
        "baselines": {
            "unigramNll": uni, "unigramPerplexity": math.exp(uni),
            "perPositionNll": uni_pos, "perPositionPerplexity": math.exp(uni_pos),
            "bigramNll": bi, "bigramPerplexity": math.exp(bi),
            "unigramFillNll": uni_fill, "bigramFillNll": bi_fill,
        },
        "config": cfg,
    }
    torch.save({"state": model.state_dict(), "config": cfg, "results": results, "data": {
        "styles": data["styles"], "tempoEdges": data["tempoEdges"]}}, args.model)
    print(json.dumps(results, indent=2))


if __name__ == "__main__":
    main()
