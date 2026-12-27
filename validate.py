"""Score explicit research thresholds against a labeled, held-out corpus."""
import argparse
import json
import platform
from pathlib import Path

import numpy as np
import scipy
from PIL import __version__ as pillow_version

import forensics as fx


def ratio(numerator, denominator):
    return round(numerator / denominator, 6) if denominator else None


def counts(records):
    tp = sum(record["expected"] and record["flagged"] for record in records)
    tn = sum(not record["expected"] and not record["flagged"] for record in records)
    fp = sum(not record["expected"] and record["flagged"] for record in records)
    fn = sum(record["expected"] and not record["flagged"] for record in records)
    return {"TP": tp, "TN": tn, "FP": fp, "FN": fn,
            "false positive rate": ratio(fp, fp + tn), "recall": ratio(tp, tp + fn),
            "precision": ratio(tp, tp + fp), "accuracy": ratio(tp + tn, len(records))}


def evaluate(manifest, clone_threshold, ela_threshold, noise_threshold):
    corpus = json.loads(manifest.read_text(encoding="utf-8"))
    if not corpus:
        raise ValueError("The manifest must contain at least one labeled sample.")
    detectors = {
        "clone": (clone_threshold, lambda f: f["matches"], {"copy-move"}),
        "ela": (ela_threshold, lambda f: f["peak regional mean"]["value"], {"copy-move", "splice", "retouch"}),
        "noise": (noise_threshold, lambda f: f["robust sigma"], {"noise"}),
    }
    known_labels = {"genuine", "benign", "copy-move", "splice", "retouch", "noise"}
    results = {name: [] for name in detectors}
    skipped = []
    for sample in corpus:
        path = manifest.parent / sample["path"]
        label = sample["label"]
        if label not in known_labels or not sample["source"]:
            raise ValueError(f"Invalid ground truth or missing source for {path}")
        data, image = fx.inspect(path, path.read_bytes())
        for method, (threshold, score_fn, positive) in detectors.items():
            if label not in positive | {"genuine", "benign"}:
                skipped.append({"path": sample["path"], "method": method, "reason": "outside target label"})
                continue
            if method == "ela" and data["format"] != "JPEG":
                skipped.append({"path": sample["path"], "method": method, "reason": "JPEG required"})
                continue
            detail, _ = fx.analyze(image.copy(), method, subsampling=data["jpeg"].get("subsampling", -1))
            score = score_fn(detail)
            results[method].append({
                **sample, "sha256": data["sha256"], "score": score,
                "expected": label in positive, "flagged": score >= threshold,
                "algorithm": detail.get("algorithm", method),
            })
    return {
        "scope": "Dataset-specific research results. Thresholds apply only to this evaluation.",
        "environment": {"python": platform.python_version(), "pillow": pillow_version,
                        "numpy": np.__version__, "scipy": scipy.__version__},
        "methods": {
            method: {"threshold": detectors[method][0], "metrics": counts(records), "samples": records}
            for method, records in results.items()
        },
        "skipped": skipped,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("manifest", type=Path)
    parser.add_argument("--clone-threshold", type=int, required=True)
    parser.add_argument("--ela-threshold", type=float, required=True)
    parser.add_argument("--noise-threshold", type=float, required=True)
    args = parser.parse_args()
    print(json.dumps(evaluate(args.manifest, args.clone_threshold, args.ela_threshold, args.noise_threshold),
                     indent=2, ensure_ascii=True))


if __name__ == "__main__":
    main()
