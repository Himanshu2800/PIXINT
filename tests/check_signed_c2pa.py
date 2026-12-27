"""Verify the native SDK against a signed JPEG, a changed copy, and an unsigned control."""
import argparse
import hashlib
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.request import urlopen

from PIL import Image

from forensics import credentials

FIXTURE = ("https://raw.githubusercontent.com/contentauth/c2pa-python/"
           "d74e331b845f8c65009984b2c5e58a4700abebec/tests/fixtures/cloud.jpg")


def validation_codes(manifest):
    active = manifest.get("validation_results", {}).get("activeManifest", {})
    return {
        code["code"]
        for results in [*active.values(), manifest.get("validation_status", [])]
        if isinstance(results, list)
        for code in results
        if isinstance(code, dict) and "code" in code
    }


def run(source):
    with TemporaryDirectory() as work:
        root = Path(work)
        signed, changed, unsigned = (root / f"{name}.jpg" for name in ("signed", "changed", "unsigned"))
        if source:
            raw = source.read_bytes()
        else:
            with urlopen(FIXTURE, timeout=30) as response:
                raw = response.read(16 * 1024 * 1024 + 1)
        if len(raw) > 16 * 1024 * 1024 or not raw.startswith(b"\xff\xd8"):
            raise ValueError("Expected a signed JPEG within 16 MB.")
        signed.write_bytes(raw)
        # Insert a valid JPEG comment outside the manifest to alter the signed asset bytes.
        changed.write_bytes(raw[:2] + b"\xff\xfe\x00\x0cPIXINTtest" + raw[2:])
        with Image.open(signed) as image:
            image.convert("RGB").save(unsigned, "JPEG")
        with Image.open(changed) as image:
            image.load()

        report = {}
        for path in (signed, changed, unsigned):
            finding = credentials(path)
            report[path.stem] = {
                "sha256": hashlib.sha256(path.read_bytes()).hexdigest(),
                "status": finding["status"],
                "codes": sorted(validation_codes(finding.get("manifest", {}))),
            }
        print(json.dumps(report, indent=2))
        baseline = report["signed"]
        if baseline["status"] not in {"Valid", "Trusted"}:
            required = {"claimSignature.validated", "assertion.dataHash.match"}
            if not required.issubset(baseline["codes"]):
                raise RuntimeError("The signed fixture did not validate its signature and asset binding.")
        if report["changed"]["status"] != "Invalid" or "assertion.dataHash.mismatch" not in report["changed"]["codes"]:
            raise RuntimeError("The SDK did not detect a signed asset hash mismatch.")
        if report["unsigned"]["status"] != "No embedded manifest found":
            raise RuntimeError("The unsigned control did not return the expected status.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("signed_jpeg", type=Path, nargs="?", help="Use a local signed JPEG fixture instead of downloading.")
    run(parser.parse_args().signed_jpeg)


if __name__ == "__main__":
    main()
