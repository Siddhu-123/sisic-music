"""Learn the DJ judge's weights from A/B picks (Bradley-Terry / pairwise logistic regression).

Input: JSON lines exported by the DJ Lab page, one pick per line:
  {"chosen": {"style": "...", "features": {...}}, "rejected": {"style": "...", "features": {...}}}
A pick says cost(chosen) < cost(rejected). We fit weights w (and one bias per style) so that
P(chosen) = sigmoid(cost(rejected) - cost(chosen)), with an L2 pull towards the hand weights, so
a few picks nudge the judge and many picks override it.

Usage: python scripts/train-dj-judge.py picks.jsonl [--model src/services/djJudgeModel.json]
       [--out <path>] [--min-picks 100] [--prior 1.0]
Writes the model only with at least --min-picks picks (reports held-out accuracy either way).
"""
import argparse
import json
import random
from pathlib import Path

import numpy as np


def load(path):
    rows = []
    for line in Path(path).read_text().splitlines():
        line = line.strip()
        if line:
            row = json.loads(line)
            if row.get("chosen") and row.get("rejected"):
                rows.append(row)
    return rows


def vector(option, names, styles):
    feats = option.get("features", {})
    x = [float(feats.get(name, 0.0)) for name in names]
    x += [1.0 if option.get("style") == style else 0.0 for style in styles]
    return x


def fit(x_diff, prior, strength, steps=3000, lr=0.05):
    # x_diff = x_rejected - x_chosen; we want w . x_diff > 0.
    w = prior.copy()
    n = len(x_diff)
    for _ in range(steps):
        margin = x_diff @ w
        p = 1 / (1 + np.exp(-margin))
        grad = -x_diff.T @ (1 - p) / n + strength * (w - prior) / max(n, 1)
        w -= lr * grad
    return w


def accuracy(x_diff, w):
    return float(np.mean(x_diff @ w > 0)) if len(x_diff) else float("nan")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("picks")
    parser.add_argument("--model", default="src/services/djJudgeModel.json")
    parser.add_argument("--out")
    parser.add_argument("--min-picks", type=int, default=100)
    parser.add_argument("--prior", type=float, default=1.0, help="L2 strength towards the hand weights")
    args = parser.parse_args()

    model = json.loads(Path(args.model).read_text())
    rows = load(args.picks)
    names = sorted(set(model["weights"]) - {"styleBias"} | {k for r in rows for o in (r["chosen"], r["rejected"]) for k in o.get("features", {})})
    styles = sorted(model["styleBias"])
    style_scale = model["weights"].get("styleBias", 1.0)
    prior = np.array([model["weights"].get(n, 0.0) for n in names] + [model["styleBias"][s] * style_scale for s in styles])
    x_diff = np.array([np.subtract(vector(r["rejected"], names, styles), vector(r["chosen"], names, styles)) for r in rows]) if rows else np.zeros((0, len(prior)))

    random.seed(7)
    order = list(range(len(rows)))
    random.shuffle(order)
    cut = int(len(order) * 0.8)
    train, test = x_diff[order[:cut]], x_diff[order[cut:]]
    w_cv = fit(train, prior, args.prior) if len(train) else prior
    print(f"picks={len(rows)} train={len(train)} test={len(test)}")
    print(f"held-out accuracy: hand={accuracy(test, prior):.3f} learned={accuracy(test, w_cv):.3f}")

    if len(rows) < args.min_picks:
        print(f"not writing: {len(rows)} < {args.min_picks} picks")
        return
    w = fit(x_diff, prior, args.prior)
    out = dict(model)
    out["source"] = "picks"
    out["picks"] = len(rows)
    out["weights"] = {n: round(float(v), 4) for n, v in zip(names, w[: len(names)])}
    out["weights"]["styleBias"] = 1.0
    out["styleBias"] = {s: round(float(v), 4) for s, v in zip(styles, w[len(names):])}
    out["heldOutAccuracy"] = {"hand": round(accuracy(test, prior), 3), "learned": round(accuracy(test, w_cv), 3)}
    dest = Path(args.out or args.model)
    dest.write_text(json.dumps(out, indent=2) + "\n")
    print(f"wrote {dest}")


if __name__ == "__main__":
    main()
