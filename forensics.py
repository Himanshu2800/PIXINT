"""Image processing on derived views, with original bytes reserved for evidence checks."""
import hashlib
import io
import json
import shutil
import re
import subprocess
from functools import lru_cache

import numpy as np
from PIL import ExifTags, Image, ImageChops, ImageOps, JpegImagePlugin
from scipy import fft, ndimage
from scipy.spatial import cKDTree

FORMATS = {"JPEG": "jpg", "PNG": "png", "TIFF": "tiff", "WEBP": "webp"}
METHODS = {
    "ela": ("Error level analysis", "Bright residuals can arise from edges, texture, or JPEG processing history."),
    "clone": ("Clone detection", "Repeated patterns can occur naturally. Highlighted matches warrant visual review."),
    "noise": ("Noise residual", "Fine texture and edges also contribute to the high-pass residual."),
    "pca": ("Principal components", "RGB principal components describe variation in color and brightness."),
    "gradient": ("Luminance gradients", "Sobel responses show local changes in brightness."),
    "thumbnail": ("Thumbnail analysis", "Compare the embedded preview with the working image."),
    "levels": ("Level sweep", "Pixels inside the selected intensity range are expanded to full contrast."),
}


# Slider specifications are shared by the examination form and server validation.
ANALYSIS_SETTINGS = {
    "ela": {"quality": ("JPEG quality", 1, 100, 90), "gain": ("Residual gain", 1, 64, 16),
            "opacity": ("Overlay opacity (%)", 0, 100, 100)},
    "clone": {"similarity": ("Match strictness", 50, 95, 75),
              "cluster": ("Minimum match cluster (0 = automatic)", 0, 20, 0),
              "detail": ("Minimum detail", 0, 40, 8),
              "clone_size": ("Maximum image dimension (px)", 320, 1600, 1600)},
    "noise": {"noise_radius": ("Gaussian sigma (tenths of a pixel)", 1, 50, 10),
              "amplitude": ("Residual amplitude (%)", 10, 300, 100),
              "opacity": ("Overlay opacity (%)", 0, 100, 100)},
    "thumbnail": {"opacity": ("Overlay opacity (%)", 0, 100, 100)},
    "pca": {"clip": ("Contrast clipping (%) per tail", 0, 10, 1)},
    "gradient": {"smoothing": ("Pre-smoothing (tenths of a pixel)", 0, 50, 0)},
    "levels": {"low": ("Low intensity", 0, 254, 0), "high": ("High intensity", 1, 255, 255),
               "opacity": ("Overlay opacity (%)", 0, 100, 100)},
}


ANALYSIS_FILTERS = {
    "clone": {
        "clone_view": ("Display", {"matches": "Matched regions", "quantized": "Quantized blocks"}),
        "block_power": ("Block size", {"4": "16 × 16", "3": "8 × 8", "5": "32 × 32"}),
    },
    "thumbnail": {"thumbnail_view": ("Display", {"overlay": "Thumbnail overlay",
                                                   "difference": "Show differences"})},
    "pca": {
        "mode": ("Mode", {"projection": "Projection", "difference": "Difference",
                          "distance": "Distance", "component": "Component"}),
        "color_space": ("Input color space", {"srgb": "sRGB", "linear": "Linear RGB"}),
        "invert": ("Display", {"normal": "Normal", "inverted": "Inverted"}),
    },
    "noise": {"enhance": ("Residual enhancement", {"contrast": "Auto contrast",
                                                    "equalize": "Histogram equalization",
                                                    "none": "None"})},
}


def overlay(original, layer, opacity):
    if opacity == 100:
        return layer
    return Image.blend(original.resize(layer.size, Image.Resampling.LANCZOS),
                       layer.convert("RGB"), opacity / 100)


def rgb(image):
    oriented = ImageOps.exif_transpose(image)
    if "A" in oriented.getbands() or "transparency" in oriented.info:
        rgba = oriented.convert("RGBA")
        background = Image.new("RGBA", rgba.size, "white")
        return Image.alpha_composite(background, rgba).convert("RGB")
    return oriented.convert("RGB")


def preview(path):
    with Image.open(path) as image:
        return rgb(image)


def perceptual_hash(image):
    pixels = np.asarray(image.convert("L").resize((32, 32), Image.Resampling.LANCZOS), float)
    coefficients = fft.dctn(pixels)[:8, :8]
    bits = (coefficients > np.median(coefficients)).flatten()
    return np.packbits(bits).tobytes().hex()


def metadata_value(value):
    if isinstance(value, bytes):
        return f"[{len(value)} bytes]"
    if isinstance(value, (tuple, list)):
        return [metadata_value(item) for item in value[:200]]
    if isinstance(value, (int, float, str)):
        return value
    return str(value)


def gps_coordinate(values, reference):
    if len(values) != 3 or reference not in ("N", "S", "E", "W"):
        raise ValueError("Invalid GPS coordinate")
    degrees, minutes, seconds = map(float, values)
    limit = 90 if reference in ("N", "S") else 180
    result = degrees + minutes / 60 + seconds / 3600
    if not (0 <= degrees and 0 <= minutes < 60 and 0 <= seconds < 60 and result <= limit):
        raise ValueError("Invalid GPS coordinate")
    return result * (-1 if reference in ("S", "W") else 1)


def inspect(path, raw):
    with Image.open(path) as image:
        if image.format not in FORMATS or image.width * image.height > 24_000_000:
            raise ValueError("Use a JPEG, PNG, TIFF, or WebP image up to 24 megapixels.")
        image.load()
        exif = image.getexif()
        tags = dict(exif)
        tags.update(exif.get_ifd(ExifTags.IFD.Exif))
        metadata = {
            ExifTags.TAGS.get(key, str(key)): metadata_value(value)
            for key, value in tags.items() if key not in (34665, 34853)
        }
        metadata.update({key: metadata_value(value) for key, value in image.info.items()})
        gps_tags = exif.get_ifd(ExifTags.IFD.GPSInfo)
        gps = {ExifTags.GPSTAGS.get(key, str(key)): metadata_value(value) for key, value in gps_tags.items()}
        try:
            gps["Latitude"] = gps_coordinate(gps_tags[2], gps_tags[1])
            gps["Longitude"] = gps_coordinate(gps_tags[4], gps_tags[3])
        except (ValueError, KeyError, TypeError, ZeroDivisionError, OverflowError):
            gps.pop("Latitude", None)
        if 6 in gps_tags:
            try:
                gps["Altitude (m)"] = float(gps_tags[6]) * (-1 if gps_tags.get(5) == b"\x01" or gps_tags.get(5) == 1 else 1)
            except (ValueError, TypeError, ZeroDivisionError, OverflowError):
                pass
        working = rgb(image)
        histogram = working.histogram()
        result = dict(
            format=image.format, width=image.width, height=image.height, mode=image.mode,
            frames=getattr(image, "n_frames", 1), size=len(raw), metadata=metadata, gps=gps,
            missing=[tag for tag in ("Make", "Model", "DateTimeOriginal", "Orientation") if tag not in metadata],
            sha256=hashlib.sha256(raw).hexdigest(), md5=hashlib.md5(raw, usedforsecurity=False).hexdigest(),
            phash=perceptual_hash(working),
            histogram=[histogram[:256], histogram[256:512], histogram[512:], working.convert("L").histogram()],
            jpeg=dict(quantization=image.quantization, layers=image.layer,
                      progressive=bool(image.info.get("progressive")),
                      **jpeg_structure(raw),
                      quality_match=jpeg_quality(image.quantization),
                      subsampling=JpegImagePlugin.get_sampling(image))
            if image.format == "JPEG" else {},
        )
    return result, working


@lru_cache(maxsize=1)
def reference_quantization():
    sample = Image.new("RGB", (8, 8))
    tables = {}
    for quality in range(1, 101):
        buffer = io.BytesIO()
        sample.save(buffer, "JPEG", quality=quality)
        with Image.open(buffer) as encoded:
            tables[quality] = encoded.quantization
    return tables


def jpeg_quality(tables):
    matches = [quality for quality, reference in reference_quantization().items()
               if tables and all(reference.get(key) == table for key, table in tables.items())]
    return {"reference": "Pillow JPEG encoder", "matching quality settings": matches}


def jpeg_structure(data):
    marker_names = JpegImagePlugin.MARKER
    markers, comments = [], []
    position = 0
    marker_pattern = re.compile(rb"\xff+([^\x00\xff])")
    while len(markers) < 2048 and (match := marker_pattern.search(data, position)):
        code = match.group(1)[0]
        position = match.end()
        if 0xD0 <= code <= 0xD7:
            continue  # Restart markers repeat inside scan data.
        entry = {"marker": marker_names.get(0xFF00 | code, (f"FF{code:02X}",))[0],
                 "offset": position - 2}
        markers.append(entry)
        if code == 0xD9:
            break
        if code in (0xD8, 0x01):
            continue
        size = int.from_bytes(data[position:position + 2], "big")
        if size < 2 or position + size > len(data):
            break
        entry["segment bytes"] = size
        if code == 0xFE and len(comments) < 32:
            comments.append(data[position + 2:position + size][:1024].decode("utf-8", errors="replace"))
        position += size
    return {"markers": markers, "comments": comments}


def embedded_thumbnail(path):
    try:
        with Image.open(path) as source:
            raw_exif = source.info.get("exif", b"").removeprefix(b"Exif\x00\x00")
            directory = source.getexif().get_ifd(-1) if raw_exif else {}
            offset, length = directory.get(513), directory.get(514)
            if (isinstance(offset, int) and isinstance(length, int)
                    and 0 <= offset < offset + length <= len(raw_exif)):
                with Image.open(io.BytesIO(raw_exif[offset:offset + length])) as image:
                    if image.width * image.height <= 4_000_000:
                        return rgb(image), None
    except (OSError, ValueError, Image.DecompressionBombError):
        pass
    if shutil.which("exiftool"):
        try:
            result = subprocess.run(["exiftool", "-b", "-ThumbnailImage", str(path)],
                                    capture_output=True, timeout=8, check=True)
            if result.stdout:
                with Image.open(io.BytesIO(result.stdout)) as image:
                    if image.width * image.height <= 4_000_000:
                        return rgb(image), None
        except (OSError, ValueError, subprocess.SubprocessError, Image.DecompressionBombError):
            return None, "Embedded thumbnail could not be decoded."
    return None, "No supported embedded thumbnail found."


def thumbnail_analysis(image, thumbnail, opacity, display):
    embedded_size = thumbnail.size
    aligned = thumbnail.resize(image.size, Image.Resampling.LANCZOS)
    layer = ImageChops.difference(image, aligned) if display == "difference" else aligned
    return {"embedded dimensions": embedded_size, "comparison dimensions": image.size,
            "display": display, "overlay opacity": opacity}, {"thumbnail comparison": overlay(image, layer, opacity)}


def extract_strings(path, limit=500):
    """Extract printable ASCII runs with byte offsets for locating file metadata."""
    data = path.read_bytes()
    strings = []
    for match in re.finditer(rb"[ -~]{8,}|[A-Za-z0-9]{5,}", data):
        if len(strings) == limit:
            return {"strings": strings, "limit reached": True}
        value = match.group()
        strings.append({"offset": match.start(), "text": value[:500].decode("ascii"),
                        "length": len(value)})
    return {"strings": strings, "limit reached": False}


def credentials(path):
    """Validate embedded Content Credentials using the SDK's bundled trust policy."""
    try:
        import c2pa
    except (ImportError, OSError):
        return {"status": "C2PA SDK unavailable"}
    policy = {
        "verify": {
            "verify_after_reading": True,
            "verify_trust": True,
            "remote_manifest_fetch": False,
            "ocsp_fetch": False,
        }
    }
    try:
        with c2pa.Context.from_dict(policy) as context, c2pa.Reader(str(path), context=context) as reader:
            manifest = json.loads(reader.json())
            state = manifest.get("validation_state")
            active = manifest.get("active_manifest")
            if not active:
                return {"status": "No embedded manifest found"}
            return {
                "status": state if state in ("Trusted", "Valid", "Invalid") else "Indeterminate",
                "active manifest": active,
                "trust policy": "SDK bundled trust anchors, offline; remote manifests and OCSP disabled",
                "interpretation": "Validation describes the signed manifest and its binding to the file. "
                                  "Review signer trust and validation findings when assessing provenance.",
                "manifest": manifest,
            }
    except c2pa.C2paError.ManifestNotFound:
        return {"status": "No embedded manifest found"}
    except c2pa.C2paError.RemoteManifest:
        return {"status": "Remote manifest unavailable in offline mode"}
    except (c2pa.C2paError, OSError, ValueError) as error:
        return {"status": "Credential inspection unavailable", "detail": str(error)}


def generation_provenance(path):
    """Read explicit source declarations from XMP and the active C2PA claim."""
    vocabulary = {
        "trainedAlgorithmicMedia": "AI-generated media",
        "compositeWithTrainedAlgorithmicMedia": "Composite with AI-generated content",
    }
    assertions = []
    with Image.open(path) as image:
        xmp = image.info.get("xmp", b"")
        if isinstance(xmp, str):
            xmp = xmp.encode("utf-8")
        for value, meaning in vocabulary.items():
            uri = rb"(?:https?://cv\.iptc\.org/newscodes/digitalsourcetype/)" + value.encode() + rb"(?=[\s<\"']|$)"
            if re.search(rb"(?:DigitalSourceType[\s\S]{0,64})" + uri, xmp):
                assertions.append({"source": "Embedded XMP", "type": value, "meaning": meaning,
                                   "verification": "Unsigned metadata"})
    c2pa = credentials(path)
    manifest = c2pa.get("manifest") or {}
    active = manifest.get("manifests", {}).get(manifest.get("active_manifest"), {})
    for assertion in active.get("assertions", []):
        if not assertion.get("label", "").startswith("c2pa.actions"):
            continue
        for action in assertion.get("data", {}).get("actions", []):
            value = str(action.get("digitalSourceType", "")).rsplit("/", 1)[-1]
            if value in vocabulary:
                assertions.append({"source": "Active C2PA action", "type": value,
                                   "meaning": vocabulary[value], "verification": c2pa["status"]})
    return {"declarations": assertions, "C2PA status": c2pa["status"],
            "interpretation": "Declarations describe claimed production history. Missing credentials "
                              "or declarations leave generation history undetermined."}

def scaled(values, clip=1):
    values = np.asarray(values, dtype=float)
    low, high = np.percentile(values, [clip, 100 - clip])
    intensity = np.clip((values - low) * 255 / (high - low), 0, 255) if high > low else np.zeros_like(values)
    return Image.fromarray(intensity.astype(np.uint8))


def detect_clones(image, similarity=75, cluster=0, detail=8, block_size=16, quantized=False):
    if quantized or block_size != 16:
        return detect_block_clones(image, similarity, cluster, detail, block_size, quantized)
    try:
        import cv2
    except ImportError:
        return detect_block_clones(image, similarity, cluster, detail, block_size)
    from PIL import ImageDraw

    pixels = np.asarray(image.convert("L"))
    points, descriptors = cv2.SIFT_create(nfeatures=3500, contrastThreshold=detail * .005).detectAndCompute(pixels, None)
    view = image.copy()
    draw = ImageDraw.Draw(view)
    groups = {}
    if descriptors is not None and len(descriptors) >= 3:
        matcher = cv2.BFMatcher(cv2.NORM_L2)
        for matches in matcher.knnMatch(descriptors, descriptors, k=min(8, len(descriptors))):
            distant = [match for match in matches if
                       np.linalg.norm(np.subtract(points[match.queryIdx].pt, points[match.trainIdx].pt)) >= 24]
            if len(distant) < 2 or distant[0].distance >= (1.5 - similarity / 100) * distant[1].distance:
                continue
            match = distant[0]
            a, b = sorted((match.queryIdx, match.trainIdx))
            x1, y1 = points[a].pt
            x2, y2 = points[b].pt
            if x1 > x2:
                x1, y1, x2, y2 = x2, y2, x1, y1
            offset = (round((x2 - x1) / 12), round((y2 - y1) / 12))
            groups.setdefault(offset, {})[(a, b)] = ((x1, y1), (x2, y2))
    matches = [pair for group in groups.values() if len(group) >= (cluster or 3) for pair in group.values()]
    for start, end in matches[:150]:
        draw.line((start, end), fill="#43f3c4", width=2)
        for x, y in (start, end):
            draw.ellipse((x - 5, y - 5, x + 5, y + 5), outline="#ffc678", width=2)
    return {"algorithm": "OpenCV SIFT", "matches": len(matches), "keypoints": len(points)}, {"matches": view}


def detect_block_clones(image, similarity=75, cluster=0, detail=8, block_size=16, quantized=False):
    """Match normalized textured blocks with consistent displacement."""
    from PIL import ImageDraw

    image.thumbnail((640, 640))
    view = image.copy()
    draw = ImageDraw.Draw(view)
    pixels = np.asarray(image.convert("L"), dtype=float)
    stride = max(2, block_size // 4)
    if min(pixels.shape) < block_size:
        if quantized:
            return {"algorithm": "DCT blocks", "textured blocks": 0}, {"quantized blocks": Image.new("L", image.size)}
        return {"algorithm": "DCT blocks", "matches": 0}, {"matches": view}
    blocks = np.lib.stride_tricks.sliding_window_view(pixels, (block_size, block_size))[::stride, ::stride]
    y, x = np.where(blocks.std(axis=(-2, -1)) >= detail)
    samples = blocks[y, x]
    if quantized:
        decoded = Image.new("L", image.size)
        if len(samples):
            for start in range(0, len(samples), 512):
                end = start + 512
                coefficients = fft.dctn(samples[start:end], axes=(-2, -1), norm="ortho")
                coefficients[:, 5:, :] = 0
                coefficients[:, :, 5:] = 0
                patches = fft.idctn(coefficients, axes=(-2, -1), norm="ortho")
                for left, top, patch in zip(x[start:end] * stride, y[start:end] * stride, patches):
                    decoded.paste(Image.fromarray(np.clip(patch, 0, 255).astype(np.uint8)), (int(left), int(top)))
        return {"algorithm": "DCT blocks", "textured blocks": len(samples)}, {"quantized blocks": decoded}
    if len(samples) < 2:
        return {"algorithm": "DCT blocks", "matches": 0}, {"matches": view}
    coefficients = fft.dctn(samples, axes=(-2, -1), norm="ortho")[:, :5, :5]
    features = coefficients.reshape(len(samples), 25)[:, 1:]
    features = features / np.maximum(np.linalg.norm(features, axis=1, keepdims=True), 1e-9)
    distances, neighbors = cKDTree(features).query(features, k=min(8, len(features)))
    groups = {}
    distance_limit = .12 * (1.5 - similarity / 100) / .75
    for a, (errors, matches) in enumerate(zip(distances, neighbors)):
        for error, b in zip(errors, matches):
            dx, dy = int(x[b] - x[a]), int(y[b] - y[a])
            if error > distance_limit:
                break
            if a < b and max(abs(dx), abs(dy)) >= 6:
                groups.setdefault((dx, dy), []).append((a, b))
    matches = [pair for group in groups.values() if len(group) >= (cluster or 4) for pair in group]
    for a, b in matches[:200]:
        for index, color in ((a, "#43f3c4"), (b, "#ffc678")):
            left, top = int(x[index] * stride), int(y[index] * stride)
            draw.rectangle((left, top, left + block_size - 1, top + block_size - 1), outline=color)
    return {"algorithm": "DCT blocks", "matches": len(matches), "textured blocks": len(samples)}, {"matches": view}



def regional_summary(values, measure, grid=4):
    """Return row-major measurements in normalized analysis-image regions."""
    result = []
    for row, rows in enumerate(np.array_split(values, grid)):
        for column, region in enumerate(np.array_split(rows, grid, axis=1)):
            if region.size:
                result.append({"row": row + 1, "column": column + 1, "value": round(float(measure(region)), 3)})
    return result



def regional_heatmap(regions):
    """Show each tile's measured value with within-image color scaling."""
    from PIL import ImageDraw

    output = Image.new("RGB", (400, 256), "#111921")
    draw = ImageDraw.Draw(output)
    maximum = max(region["value"] for region in regions) or 1
    for region in regions:
        left, top = (region["column"] - 1) * 100, (region["row"] - 1) * 64
        fraction = region["value"] / maximum
        color = (round(28 + 185 * fraction), round(48 + 65 * fraction), round(86 - 37 * fraction))
        draw.rectangle((left, top, left + 98, top + 62), fill=color)
        draw.text((left + 49, top + 31), f"{region['value']:.3f}", fill="white", anchor="mm")
    return output


def robust_sigma(values):
    return 1.4826 * np.median(np.abs(values - np.median(values)))


def pca_analysis(image, mode, color_space, invert, clip):
    pixels = np.asarray(image, dtype=float).reshape(-1, 3)
    if color_space == "linear":
        unit = pixels / 255
        pixels = 255 * np.where(unit <= .04045, unit / 12.92, ((unit + .055) / 1.055) ** 2.4)
    mean = pixels.mean(axis=0)
    centered = pixels - mean
    eigenvalues, axes = np.linalg.eigh(centered.T @ centered)
    eigenvalues = np.maximum(eigenvalues[::-1], 0)
    fractions = eigenvalues / (eigenvalues.sum() or 1)
    for axis in axes.T:
        if axis[np.argmax(np.abs(axis))] < 0:
            axis *= -1
    width, height = image.size
    views = {}
    for index, axis in enumerate(axes.T[::-1], 1):
        projection = centered @ axis
        if mode == "projection":
            view = scaled(projection.reshape(height, width), clip)
        else:
            component = projection[:, None] * axis
            remainder = centered - component
            if mode == "distance":
                view = scaled(np.linalg.norm(remainder, axis=1).reshape(height, width), clip)
            else:
                # Center signed differences at mid-gray. Components retain the mean color.
                display = 128 + remainder if mode == "difference" else mean + component
                if clip:
                    low, high = np.percentile(display, [clip, 100 - clip])
                    if high > low:
                        display = (display - low) * 255 / (high - low)
                view = Image.fromarray(np.clip(display, 0, 255).astype(np.uint8).reshape(height, width, 3))
        views[f"PC {index}"] = ImageOps.invert(view) if invert == "inverted" else view
    return {"explained variance": fractions.round(5).tolist(), "RGB loadings": axes.T[::-1].round(6).tolist(),
            "analysis size": image.size, "PCA mode": mode, "input color space": color_space}, views


def analyze(image, method, quality=90, low=0, high=255, subsampling=-1, *,
            gain=16, similarity=75, noise_radius=10, clip=1, smoothing=0,
            opacity=100, cluster=0, mode="projection", color_space="srgb",
            invert="normal", enhance="contrast", amplitude=100, detail=8, clone_size=1600,
            clone_view="matches", block_power="4"):
    if method == "ela":
        buffer = io.BytesIO()
        image.save(buffer, "JPEG", quality=quality, subsampling=subsampling)
        with Image.open(buffer) as recompressed:
            difference = ImageChops.difference(image, recompressed)
        residual = np.mean(np.asarray(difference), axis=2, dtype=np.float32)
        mean = float(residual.mean())
        regions = regional_summary(residual, np.mean)
        peak = max(regions, key=lambda region: region["value"])
        difference.thumbnail((1600, 1600))
        return {"JPEG quality": quality, "subsampling": subsampling, "mean absolute error": round(mean, 3),
                "display gain": gain, "analysis size": image.size, "peak regional mean": peak,
                "regional mean absolute errors (4×4)": regions}, {
            "residual": overlay(image, difference.point(lambda value: min(255, value * gain)), opacity),
            "regional mean absolute error": regional_heatmap(regions)}
    if method == "clone":
        image.thumbnail((clone_size, clone_size))
        return detect_clones(image, similarity, cluster, detail, 2 ** int(block_power), clone_view == "quantized")
    image.thumbnail((1600, 1600))
    gray = np.asarray(image.convert("L"), dtype=float)
    if method == "noise":
        sigma = noise_radius / 10
        residual = gray - ndimage.gaussian_filter(gray, sigma)
        regions = [round(float(region.std()), 3) for rows in np.array_split(residual, 2)
                   for region in np.array_split(rows, 2, axis=1) if region.size]
        tiles = regional_summary(residual, robust_sigma)
        if enhance == "contrast":
            view = scaled(residual)
        else:
            view = Image.fromarray(np.clip(128 + residual, 0, 255).astype(np.uint8))
            if enhance == "equalize":
                view = ImageOps.equalize(view)
        if amplitude != 100:
            view = view.point(lambda value: max(0, min(255, 128 + (value - 128) * amplitude / 100)))
        return {"Gaussian sigma": sigma, "analysis size": image.size,
                "standard deviation": round(float(residual.std()), 3), "quadrant deviations": regions,
                "robust sigma": round(float(robust_sigma(residual)), 3),
                "regional robust sigma (4×4)": tiles}, {
            "residual": overlay(image, view, opacity), "regional robust sigma": regional_heatmap(tiles)}
    if method == "pca":
        return pca_analysis(image, mode, color_space, invert, clip)
    if method == "gradient":
        if smoothing:
            gray = ndimage.gaussian_filter(gray, smoothing / 10)
        dx = ndimage.sobel(gray, axis=1)
        dy = ndimage.sobel(gray, axis=0)
        magnitude = np.hypot(dx, dy)
        return {"operator": "Sobel, reflected borders", "Gaussian pre-smoothing sigma": smoothing / 10,
                "analysis size": image.size,
                "regional mean gradient magnitude (4×4)": regional_summary(magnitude, np.mean)}, {
                    "horizontal": scaled(dx), "vertical": scaled(dy), "magnitude": scaled(magnitude)}
    sweep = Image.fromarray(np.clip((gray - low) * 255 / (high - low), 0, 255).astype(np.uint8))
    return {"low": low, "high": high, "analysis size": image.size,
            "pixels below low (%)": round(float((gray < low).mean()) * 100, 3),
            "pixels above high (%)": round(float((gray > high).mean()) * 100, 3)}, {"sweep": overlay(image, sweep, opacity)}


def compare(left, right, alpha):
    same_dimensions = left.size == right.size
    if not same_dimensions:
        return {}, {}
    delta = ImageChops.difference(left, right)
    pixels = np.asarray(delta)
    findings = {
        "changed pixels (%)": round(float(np.any(pixels, axis=2).mean()) * 100, 3),
        "mean absolute channel difference": round(float(pixels.mean()), 3),
        "overlay opacity (%)": alpha,
    }
    overlay = Image.blend(left, right, alpha / 100)
    delta = delta.point(lambda value: min(255, value * 4))
    for image in (overlay, delta):
        image.thumbnail((1600, 1600))
    return findings, {"overlay": overlay, "difference (4× gain)": delta}
