"""Generate the controlled edits used by validation-smoke.json."""
import argparse
import json
import shutil
from pathlib import Path

import numpy as np
from PIL import Image, ImageOps


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("portrait", type=Path)
    parser.add_argument("pdftex", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=True)
    rng = np.random.default_rng(712)
    samples = []
    for identifier, source, label in (
        ("portrait", args.portrait, "genuine"),
        ("pdftex", args.pdftex, "benign"),
    ):
        original = args.output / f"{identifier}-reference.jpg"
        shutil.copyfile(source, original)
        samples.append({"path": original.name, "label": label, "source": identifier, "origin": str(source)})
        with Image.open(original) as decoded:
            image = ImageOps.exif_transpose(decoded).convert("RGB")
        width, height = image.size
        edited = image.copy()
        edited.paste(image.crop((8, 8, 56, 56)), ((width - 56) // 4 * 4, (height - 56) // 4 * 4))
        pixels = np.asarray(image, dtype=float)
        perturbed = Image.fromarray(np.clip(pixels + rng.normal(0, 16, pixels.shape), 0, 255).astype(np.uint8))
        for suffix, variant, variant_label, quality in [
            ("recompressed", image, "benign", 70),
            ("copy-move", edited, "copy-move", 90),
            ("noise", perturbed, "noise", 90),
        ]:
            path = args.output / f"{identifier}-{suffix}.jpg"
            variant.save(path, quality=quality)
            samples.append({"path": path.name, "label": variant_label, "source": identifier, "quality": quality})
    (args.output / "manifest.json").write_text(json.dumps(samples), encoding="utf-8")


if __name__ == "__main__":
    main()
