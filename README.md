# PIXINT

Local Flask workspace for digital image forensics. Create a case, upload evidence, and run analyses from the evidence page. PIXINT preserves the uploaded bytes and keeps derived files and audit records alongside the SQLite database.

## PIXINT Web edition

The browser-local static edition is in [`web/`](web/). It includes the interactive workspace, image analysis, metadata and GPS inspection, comparison, and JSON export. Evidence stays in the visitor’s browser tab; the web edition does not upload or persist image files.

Open `web/index.html` for local use. To deploy the static site on Vercel, use `web/` as the project root; no build step is required. The Flask case-management application below remains available separately.

## Run on Windows

1. Install 64-bit Python 3.12 with the Python launcher enabled.
2. Extract the ZIP to a writable folder and double-click **Start PIXINT.bat**.
3. Wait for the first-run dependency installation, then create your investigator account when prompted. The launcher opens PIXINT at http://127.0.0.1:8000.

The first run needs internet access for Python dependencies. Keep the launcher window open while using PIXINT. To stop it, press Ctrl+C in that window. To reopen the app, double-click the same launcher. Cases and evidence are stored under `instance/` beside the launcher. An optional Windows ExifTool installation must provide `exiftool.exe` on PATH for embedded thumbnails.

## Run on Linux or macOS

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
.venv/bin/python -m flask --app app create-user investigator
.venv/bin/python -m flask --app app run --host 127.0.0.1 --port 8000
```

Open http://127.0.0.1:8000 and sign in using the password you entered. Create additional investigator accounts with the same command and a different username. Accounts see their own cases. By default, PIXINT stores data in `instance/`. Set `PIXINT_DATA` to use another directory.

ExifTool enables embedded thumbnail extraction. OpenCV enables SIFT-based clone detection, with a NumPy/SciPy block-matching fallback. The C2PA SDK enables offline inspection of embedded Content Credentials. The core application runs with Flask, Pillow, NumPy, SciPy, and ReportLab.

## Interpreting results

Analysis uses the first image frame and applies EXIF orientation. Transparency is rendered on white. Most visual analyses use a maximum edge of 1,600 pixels, and fallback clone detection uses a maximum edge of 640 pixels. Equal oriented dimensions are required for pixel-level comparison. GPS coordinates and provenance assertions require corroboration. Review findings in context before drawing conclusions.

C2PA inspects embedded credentials without fetching remote manifests or certificate status. Reverse image search opens external services, where you can choose what to submit.

## Custody and reproducibility

Each new case event is sealed with HMAC-SHA-256 and linked to its predecessor, with the actor and UTC timestamp included. SQLite triggers reject edits and deletes of intake identity and audit records through ordinary database operations. Original bytes are stored separately, with their SHA-256 checked before download or analysis. Intake and output hashes, method parameters and software versions accompany each new analysis. The case custody JSON contains a chain head that can be retained independently and compared with a later export.

Back up the evidence store, database and custody key together. Keep an independent custody export at each handoff. The local clock supplies timestamps. The application controls its own write paths and detects integrity changes against the retained baseline. Protection against a privileged administrator or rollback requires externally retained checkpoints or write-once storage. Pre-existing events remain visible and are counted as legacy unsealed records.

## Validation

Create a JSON manifest with paths relative to the manifest and a source identifier that groups derivatives with their original. Labels are `genuine`, `benign`, `copy-move`, `splice`, `retouch`, or `noise`. Keep originals and their derivatives together when separating calibration from held-out validation.

```json
[
  {"path": "photos/scene.jpg", "label": "genuine", "source": "camera-a/scene"},
  {"path": "edits/scene-copy.jpg", "label": "copy-move", "source": "camera-a/scene"}
]
```

```sh
python validate.py manifest.json --clone-threshold 8 --ela-threshold 4 --noise-threshold 5
```

Supply thresholds fixed on a separate calibration corpus. The numbers above show the CLI syntax. The output includes per-file SHA-256 and scores, confusion counts, false-positive rate, recall, precision, and exclusions. ELA uses the peak regional residual mean, clone detection uses matched feature or block count, and the noise experiment uses global robust residual sigma. Include unedited photos, naturally repeated patterns, phone processing, ordinary JPEG recompression and resizing, plus representative positive controls. Evaluate the OpenCV and fallback clone implementations separately. PCA, Sobel and level sweep are descriptive views. Validate them against known channel transforms, edges and intensity ranges.

The AI provenance check reports embedded IPTC and active C2PA generation declarations with their source and verification status. Unknown generation history requires corroboration. Video forensics requires a separate workflow.

### Smoke benchmark

`validation-smoke.json` records eight files derived from two TeX Live documentation images. The portrait was used as a presumed unmanipulated reference, and its acquisition history is unverified. These controls exercise the measurement pipeline. Estimates of real-world accuracy require a representative ground-truth corpus, calibrated thresholds, and a separate held-out test split. [NIST Media Forensics Challenge dataset guide](https://www.nist.gov/publications/user-guide-nist-media-forensic-challenge-mfc-datasets)

To reproduce the corpus where the documentation files are installed, run:

```sh
python tests/build_smoke_corpus.py /usr/share/doc/texlive-doc/dvipdfm/mwicks.jpeg /usr/share/doc/texlive-doc/pdftex/samplepdftex/pic.jpg smoke-corpus
python validate.py smoke-corpus/manifest.json --clone-threshold 8 --ela-threshold 4 --noise-threshold 5
python -m unittest discover -s tests -v
```

## Pixel-based AI image analysis

On Windows, start PIXINT once, then double-click **Set Up AI Detector.bat**. Setup installs the optional CPU runtime and downloads the pinned 87 MB model checkpoint. Open any evidence page and select **Run pixel detector** under **Forensic analysis**. Image inference runs offline on your computer. The score and its reproducibility details appear in evidence history and PDF and JSON reports.

On Linux or macOS, use the project's Python environment. For Linux, the CPU-only PyTorch wheel index is available. On macOS, install PyTorch and torchvision from the default package index.

```sh
.venv/bin/python -m pip install "torch>=2.7,<3" "torchvision>=0.22,<1"
.venv/bin/python -m pip install "timm>=1.0,<2" "safetensors>=0.5,<1"
.venv/bin/python -m flask --app app setup-ai-detector
```

The detector applies the Community Forensics model to a resized center crop. A higher score indicates a stronger learned AI-generation signal. Scores are uncalibrated for PIXINT's casework and can shift with image source, generator, editing, or recompression. Evaluate representative controls before applying any decision threshold. The score provides an investigative lead and requires corroboration. [Model and checkpoint](https://huggingface.co/OwensLab/commfor-model-224) · [Research paper](https://openaccess.thecvf.com/content/CVPR2025/papers/Park_Community_Forensics_Using_Thousands_of_Generators_to_Train_Fake_Image_CVPR_2025_paper.pdf)


## C2PA verification and Windows executable build

**Inspect Content Credentials** uses the pinned C2PA SDK to validate embedded manifests offline. PIXINT records the SDK's validation state and manifest details. A valid manifest and a trusted signer are separate results. Remote manifest retrieval and live certificate revocation checks are disabled. [C2PA validation states](https://opensource.contentauthenticity.org/docs/manifest/reading/manifest-validation/)

Run `.venv-windows\Scripts\python.exe -m tests.check_signed_c2pa` from the project directory to check the official signed JPEG fixture, a copy with altered signed bytes, and an unsigned control. Add a path to a local signed JPEG to use it as the positive control without downloading the fixture. The test expects the changed image to fail the asset hash check.

To build a native Windows executable, run **Start PIXINT.bat** once, close it, and run **Build PIXINT.bat**. Run **Set Up AI Detector.bat** before building if you want the executable bundled with the optional AI runtime. The build runs tests before generating `dist\PIXINT\PIXINT.exe`. Keep its supporting files beside it. The executable defaults to `%LOCALAPPDATA%\PIXINT` for data. Set `PIXINT_DATA` to the existing `instance` folder before starting the executable if you want to use your existing cases and model. To install the optional model into the executable's default data directory, run `PIXINT.exe setup-ai-detector` after building with the AI runtime.
