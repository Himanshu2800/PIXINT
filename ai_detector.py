"""Offline Community Forensics pixel inference with a pinned checkpoint."""
import hashlib
import math
import os
from functools import lru_cache
from pathlib import Path
from tempfile import NamedTemporaryFile
from urllib.request import urlopen

import numpy as np
from PIL import Image

MODEL = "OwensLab/commfor-model-224"
REVISION = "26afc31e6b40c312c3fd42c05a758be62446215b"
CHECKPOINT_HASH = "a6cc439d5a6d2dfadd60c77d27a2838ad55b34e601ecd30f46ad97266d6ac4e0"
URL = f"https://huggingface.co/{MODEL}/resolve/{REVISION}/model.safetensors"
MAX_CHECKPOINT_BYTES = 100 * 1024 * 1024
MEAN = (0.485, 0.456, 0.406)
STD = (0.229, 0.224, 0.225)


class DetectorUnavailable(Exception):
    pass


def checkpoint_path(root):
    return root / "models" / "commfor-224.safetensors"


def checkpoint_matches(data):
    return hashlib.sha256(data).hexdigest() == CHECKPOINT_HASH


def download_checkpoint(path):
    """Download only model weights and verify them before installing."""
    if path.is_file() and path.stat().st_size <= MAX_CHECKPOINT_BYTES:
        if checkpoint_matches(path.read_bytes()):
            return
    path.parent.mkdir(parents=True, exist_ok=True)
    with urlopen(URL, timeout=45) as response:
        data = response.read(MAX_CHECKPOINT_BYTES + 1)
    if len(data) > MAX_CHECKPOINT_BYTES or not checkpoint_matches(data):
        raise DetectorUnavailable("The downloaded checkpoint failed SHA-256 verification.")
    with NamedTemporaryFile(dir=path.parent, delete=False) as temporary:
        temp_path = Path(temporary.name)
        try:
            temporary.write(data)
            temporary.close()
            os.replace(temp_path, path)
        finally:
            temp_path.unlink(missing_ok=True)


def prepare(image):
    """Match the published 224-pixel evaluation preprocessing for RGB evidence."""
    width, height = image.size
    shortest = min(width, height)
    resized = (width * 256 // shortest, height * 256 // shortest)
    # Bound the intermediate allocation for very narrow images.
    left = round((resized[0] - 224) / 2)
    top = round((resized[1] - 224) / 2)
    if max(resized) <= 4096:
        crop = image.resize(resized, Image.Resampling.BILINEAR).crop((left, top, left + 224, top + 224))
    else:
        raise DetectorUnavailable("This image is too narrow for the detector's supported aspect ratio.")
    pixels = np.asarray(crop, dtype=np.float32) / np.float32(255)
    pixels = (pixels - np.asarray(MEAN, dtype=np.float32)) / np.asarray(STD, dtype=np.float32)
    return np.ascontiguousarray(pixels.transpose(2, 0, 1)[None, ...]), resized, (left, top, 224, 224)


@lru_cache(maxsize=1)
def load_model(path):
    try:
        with path.open("rb") as checkpoint:
            data = checkpoint.read(MAX_CHECKPOINT_BYTES + 1)
    except FileNotFoundError as error:
        raise DetectorUnavailable("Run the PIXINT AI detector setup before analyzing pixels.") from error
    except OSError as error:
        raise DetectorUnavailable("The AI detector checkpoint could not be read.") from error
    if len(data) > MAX_CHECKPOINT_BYTES or not checkpoint_matches(data):
        raise DetectorUnavailable("The AI detector checkpoint failed SHA-256 verification.")
    try:
        import timm
        import torch
        import torchvision
        import safetensors
        from safetensors.torch import load
    except (ImportError, OSError, RuntimeError) as error:
        raise DetectorUnavailable("The local AI runtime is unavailable. Run the PIXINT AI detector setup.") from error

    try:
        model = timm.create_model("vit_small_patch16_224.augreg_in21k_ft_in1k",
                                  pretrained=False, num_classes=1)
        weights = {key.removeprefix("vit."): value for key, value in load(data).items()}
        model.load_state_dict(weights, strict=True)
    except (RuntimeError, ValueError, safetensors.SafetensorError) as error:
        raise DetectorUnavailable("The installed AI runtime could not load the pinned checkpoint.") from error
    versions = {"torch": str(torch.__version__), "torchvision": torchvision.__version__,
                "timm": timm.__version__, "safetensors": safetensors.__version__, "numpy": np.__version__}
    return model.eval(), torch, versions


def analyze(image, path):
    pixels, resized, crop = prepare(image)
    model, torch, runtime = load_model(path)
    with torch.inference_mode():
        logit = model(torch.from_numpy(pixels)).item()
    if not math.isfinite(logit):
        raise DetectorUnavailable("The local classifier returned an invalid score.")
    score = 1 / (1 + math.exp(-logit)) if logit >= 0 else math.exp(logit) / (1 + math.exp(logit))
    return {
        "AI-generation model score": round(score, 6),
        "raw logit": logit,
        "interpretation": "Larger scores indicate a stronger learned signal for AI-generated imagery. "
                          "Treat the score as an uncalibrated lead and corroborate it with other evidence.",
        "limitations": "Only a center crop is scored. Cropping, compression, edits, and unfamiliar image "
                       "sources may change the score. This analysis does not locate synthetic regions.",
    }, {
        "model": MODEL, "revision": REVISION, "checkpoint SHA-256": CHECKPOINT_HASH,
        "implementation SHA-256": hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),
        "backend": "PyTorch CPU float32", "runtime": runtime,
        "input": "Original's working RGB image, first frame, EXIF orientation applied, transparency on white",
        "working dimensions": image.size, "bilinear resize": resized, "center crop (x, y, width, height)": crop,
        "normalization mean": MEAN, "normalization standard deviation": STD,
    }
