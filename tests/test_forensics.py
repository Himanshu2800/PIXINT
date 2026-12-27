import io
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch
from contextlib import nullcontext

import numpy as np
from PIL import Image, TiffImagePlugin


class ProcessingTests(unittest.TestCase):
    def test_pixel_detector_preprocessing_and_inference_contract(self):
        import ai_detector

        image = Image.new("RGB", (640, 320), (255, 0, 128))
        tensor, resized, crop = ai_detector.prepare(image)
        self.assertEqual(tensor.shape, (1, 3, 224, 224))
        self.assertEqual(tensor.dtype, np.float32)
        self.assertEqual(resized, (512, 256))
        self.assertEqual(crop, (144, 16, 224, 224))
        expected = (np.array([1, 0, 128 / 255]) - ai_detector.MEAN) / ai_detector.STD
        np.testing.assert_allclose(tensor[0, :, 0, 0], expected, rtol=1e-6)

        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "model.safetensors"
            with self.assertRaises(ai_detector.DetectorUnavailable):
                ai_detector.load_model(path)
            path.write_bytes(b"incorrect weights")
            with self.assertRaisesRegex(ai_detector.DetectorUnavailable, "SHA-256"):
                ai_detector.load_model(path)

        runtime = Mock()
        runtime.inference_mode.return_value = nullcontext()
        network = Mock()
        network.return_value.item.return_value = 2.0
        with patch.object(ai_detector, "load_model", return_value=(network, runtime, {"torch": "test"})):
            result, provenance = ai_detector.analyze(image, Path("test-model"))
        self.assertEqual(result["AI-generation model score"], 0.880797)
        self.assertEqual(provenance["checkpoint SHA-256"], ai_detector.CHECKPOINT_HASH)
        np.testing.assert_array_equal(runtime.from_numpy.call_args.args[0], tensor)
        network.assert_called_once_with(runtime.from_numpy.return_value)

    def test_descriptive_transforms(self):
        import forensics as fx

        constant = Image.new("RGB", (24, 24), (50, 50, 50))
        noise, _ = fx.analyze(constant.copy(), "noise")
        self.assertEqual(noise["robust sigma"], 0)
        gradient, _ = fx.analyze(constant.copy(), "gradient")
        self.assertTrue(all(tile["value"] == 0 for tile in gradient["regional mean gradient magnitude (4×4)"]))
        levels, images = fx.analyze(constant.copy(), "levels", low=40, high=60)
        self.assertEqual(levels["pixels below low (%)"], 0)
        self.assertEqual(images["sweep"].getpixel((0, 0)), 127)

        line = np.arange(64, dtype=np.uint8)
        red = np.zeros((8, 8, 3), dtype=np.uint8)
        red[:, :, 0] = line.reshape(8, 8)
        pca, _ = fx.analyze(Image.fromarray(red), "pca")
        self.assertEqual(pca["explained variance"], [1.0, 0.0, 0.0])
        self.assertEqual(pca["RGB loadings"][0], [1.0, 0.0, 0.0])

    def test_pca_modes_and_analysis_display_filters(self):
        import forensics as fx

        pixels = np.array([[[20, 10, 40], [220, 10, 40]],
                           [[20, 90, 40], [220, 90, 40]]], dtype=np.uint8)
        image = Image.fromarray(pixels)
        layers = {}
        for mode in ("projection", "difference", "distance", "component"):
            findings, views = fx.analyze(image.copy(), "pca", mode=mode, clip=0)
            self.assertEqual(findings["PCA mode"], mode)
            self.assertEqual(list(views), ["PC 1", "PC 2", "PC 3"])
            layers[mode] = views["PC 1"]
        self.assertEqual(layers["projection"].getpixel((0, 0)), 0)
        self.assertEqual(layers["projection"].getpixel((1, 0)), 255)
        self.assertEqual(layers["difference"].getpixel((0, 0)), (128, 88, 128))
        self.assertEqual(layers["component"].getpixel((0, 0)), (20, 50, 40))
        self.assertEqual(layers["distance"].getextrema(), (0, 0))
        _, inverted = fx.analyze(image.copy(), "pca", invert="inverted", clip=0)
        self.assertEqual(inverted["PC 1"].getpixel((0, 0)), 255)
        _, noise = fx.analyze(image.copy(), "noise", enhance="equalize", amplitude=175, opacity=0)
        np.testing.assert_array_equal(np.asarray(noise["residual"]), pixels)
        _, sweep = fx.analyze(image.copy(), "levels", opacity=0)
        np.testing.assert_array_equal(np.asarray(sweep["sweep"]), pixels)

    def test_exif_orientation_and_exact_pixel_comparison(self):
        import forensics as fx

        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "oriented.jpg"
            exif = Image.Exif()
            exif[274] = 6
            exif[271] = "Test camera"
            Image.new("RGB", (12, 8), "white").save(path, exif=exif)
            data, working = fx.inspect(path, path.read_bytes())
            self.assertEqual(data["metadata"]["Orientation"], 6)
            self.assertEqual(data["metadata"]["Make"], "Test camera")
            self.assertEqual(working.size, (8, 12))

        left = Image.new("RGB", (10, 10), "black")
        right = left.copy()
        right.putpixel((2, 1), (100, 0, 0))
        result, visuals = fx.compare(left, right, 25)
        self.assertEqual(result["changed pixels (%)"], 1)
        self.assertEqual(visuals["overlay"].getpixel((2, 1)), (25, 0, 0))

    def test_metadata_generation_declaration(self):
        from PIL.PngImagePlugin import PngInfo
        import forensics as fx

        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "declared.png"
            info = PngInfo()
            info.add_itxt("XML:com.adobe.xmp",
                          '<rdf:Description iptc:DigitalSourceType="http://cv.iptc.org/newscodes/'
                          'digitalsourcetype/trainedAlgorithmicMedia"/>')
            Image.new("RGB", (10, 10)).save(path, pnginfo=info)
            with patch.object(fx, "credentials", return_value={"status": "SDK unavailable"}):
                assertion = fx.generation_provenance(path)["declarations"][0]
            self.assertEqual(assertion["type"], "trainedAlgorithmicMedia")
            self.assertEqual(assertion["verification"], "Unsigned metadata")


class WorkflowTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.storage = tempfile.TemporaryDirectory()
        cls.addClassCleanup(cls.storage.cleanup)
        with patch.dict(os.environ, {"PIXINT_DATA": cls.storage.name}):
            from app import app, db
        cls.app = app
        cls.db = staticmethod(db)
        cls.app.testing = True
        for name in ("investigator", "other"):
            result = cls.app.test_cli_runner().invoke(args=["create-user", name, "--password", "passphrase"])
            if result.exit_code:
                raise AssertionError(result.output)

    def setUp(self):
        self.client = self.app.test_client()
        self.client.get("/login")
        self.post("/login", name="investigator", password="passphrase")
        self.client.get("/")
        self.case = self.post("/", title="Controlled test").location

    def post(self, path, **data):
        with self.client.session_transaction() as session:
            data["csrf"] = session["csrf"]
        return self.client.post(path, data=data)

    def ingest(self, image_format):
        buffer = io.BytesIO()
        pixels = np.random.default_rng(71).integers(0, 256, (120, 120, 3), dtype=np.uint8)
        Image.fromarray(pixels).save(buffer, format=image_format)
        raw = buffer.getvalue()
        response = self.post(self.case + "/upload", image=(io.BytesIO(raw), f"control.{image_format.lower()}"))
        return response.location, raw

    def test_evidence_runs_and_report(self):
        jpg, raw = self.ingest("JPEG")
        png, _ = self.ingest("PNG")
        with self.client.get(jpg + "/file/original") as response:
            self.assertEqual(response.data, raw)
        self.assertEqual(self.client.get(jpg).status_code, 200)
        self.assertEqual(self.client.get(self.case).status_code, 200)
        for method in ("ela", "clone", "noise", "pca", "gradient", "levels", "integrity", "generation"):
            with self.subTest(method=method):
                run = self.post(jpg + "/run/" + method)
                self.assertEqual(run.status_code, 302)
                self.assertEqual(self.client.get(run.location).status_code, 200)
        self.assertEqual(self.post(jpg + "/compare", other=png.split("/")[-1], alpha=60).status_code, 302)
        self.assertEqual(self.post(self.case + "/batch", method="ela",
                                   evidence=[jpg.split("/")[-1], png.split("/")[-1]]).status_code, 302)
        self.assertEqual(self.post(jpg + "/search/tineye").status_code, 303)
        report = self.client.get(jpg + "/export/json").json
        self.assertEqual(report["custody"]["status"], "verified")
        self.assertEqual(report["original integrity"]["status"], "match")
        self.assertIn("JPEG recompression", report["summary"])
        runs = [event for event in report["history"] if event["run"]]
        self.assertGreater(len(runs), 0)
        for event in runs:
            for idx, artifact in enumerate(event["data"]["reproducibility"]["artifacts"]):
                with self.client.get(f"{jpg}/result/{event['run']}/{idx}") as response:
                    self.assertEqual(response.status_code, 200, artifact["label"])
        self.assertTrue(self.client.get(jpg + "/export/pdf").data.startswith(b"%PDF"))

    def test_reference_analysis_tools(self):
        import struct

        thumbnail = io.BytesIO()
        Image.new("RGB", (8, 6), "white").save(thumbnail, format="JPEG")
        thumb_bytes = thumbnail.getvalue()
        # TIFF header, empty IFD0, and IFD1 with a JPEG offset and length.
        exif = b"Exif\0\0II" + struct.pack("<HIHIH", 42, 8, 0, 14, 2)
        exif += struct.pack("<HHIIHHIII", 513, 4, 1, 44, 514, 4, 1, len(thumb_bytes), 0)
        raw = io.BytesIO()
        Image.new("RGB", (40, 30), "black").save(raw, format="JPEG", exif=exif + thumb_bytes, comment=b"PIXINT marker check")
        raw.seek(0)
        upload = self.post(self.case + "/upload", image=(raw, "embedded.jpg"))
        evidence = upload.location
        self.assertIn(b'<option value="thumbnail"', self.client.get(evidence).data)
        with self.post(evidence + "/preview/thumbnail", thumbnail_view="difference") as preview:
            self.assertEqual(preview.status_code, 200)
            with Image.open(io.BytesIO(preview.data)) as image:
                self.assertEqual(image.getpixel((0, 0)), (255, 255, 255))
        self.assertEqual(self.post(evidence + "/run/strings").status_code, 302)
        report = self.client.get(evidence + "/export/json").data
        self.assertIn(b"PIXINT marker check", report)
        self.assertIn(b"String extraction", report)
        self.assertIn(b"SOI", report)
        self.assertEqual(self.post(evidence + "/preview/clone", clone_view="quantized").status_code, 200)

    def test_live_preview_changes_with_settings_without_saving(self):
        from app import history

        raw = io.BytesIO()
        Image.new("RGB", (900, 200), (90, 90, 90)).save(raw, format="PNG")
        raw.seek(0)
        evidence = self.post(self.case + "/upload", image=(raw, "preview.png")).location
        evidence_id = evidence.rsplit("/", 1)[-1]
        with self.app.app_context():
            before = history(evidence_id)
        for high, expected in ((180, 127), (90, 255)):
            with self.post(evidence + "/preview/levels", low=0, high=high) as response:
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.mimetype, "image/png")
                with Image.open(io.BytesIO(response.data)) as image:
                    self.assertEqual(image.size, (640, 142))
                    self.assertEqual(image.getpixel((0, 0)), expected)
        with self.post(evidence + "/preview/levels", sweep_center=90, sweep_width=180) as response:
            with Image.open(io.BytesIO(response.data)) as image:
                self.assertEqual(image.getpixel((0, 0)), 127)
        with self.app.app_context():
            self.assertEqual(history(evidence_id), before)
        self.assertEqual(self.post(evidence + "/preview/levels", low=99, high=98).status_code, 400)
        self.assertEqual(self.post(evidence + "/preview/pca", preview_view=2).status_code, 200)
        self.assertEqual(self.post(evidence + "/preview/ela", quality=80).status_code, 200)
        self.assertEqual(self.client.post(evidence + "/preview/levels").status_code, 400)

    def test_examination_uses_full_resolution_verified_layers(self):
        from app import root

        raw = io.BytesIO()
        Image.new("RGB", (1700, 24), (70, 80, 90)).save(raw, format="PNG")
        raw.seek(0)
        upload = self.post(self.case + "/upload", image=(raw, "wide.png"))
        self.assertEqual(upload.status_code, 302)
        evidence = upload.location
        self.assertTrue(evidence.startswith("/evidence/"))
        for kind, expected_size in (("working", (1700, 24)), ("preview", (1600, 23))):
            with self.client.get(evidence + "/file/" + kind) as response:
                self.assertEqual(response.status_code, 200)
                with Image.open(io.BytesIO(response.data)) as image:
                    self.assertEqual(image.size, expected_size)

        run = self.post(evidence + "/run/levels", low=30, high=150)
        self.assertTrue(run.location.endswith("#analysis"))
        page = self.client.get(run.location)
        run_id = run.location.split("run=")[1].split("#")[0]
        self.assertIn(f'{evidence}/result/{run_id}/0" selected'.encode(), page.data)
        self.assertIn(b'Run findings', page.data)
        self.assertIn(b'value="90" data-setting', page.data)
        self.assertIn(b'value="120" data-setting', page.data)

        settings = {"clone": {"similarity": 85}, "noise": {"noise_radius": 25},
                    "pca": {"clip": 5}, "gradient": {"smoothing": 20}}
        for method, options in settings.items():
            with self.subTest(method=method):
                response = self.post(evidence + "/run/" + method, **options)
                self.assertEqual(response.status_code, 302)
                active_page = self.client.get(response.location)
                name, value = next(iter(options.items()))
                self.assertIn(f'name="{name}" type="range"'.encode(), active_page.data)
                self.assertIn(f'value="{value}" data-setting'.encode(), active_page.data)
        filtered = self.post(evidence + "/run/pca", mode="distance", color_space="linear", invert="inverted")
        self.assertEqual(filtered.status_code, 302)
        self.assertIn(b'value="distance" selected', self.client.get(filtered.location).data)
        self.assertEqual(self.post(evidence + "/run/pca", mode="invalid").status_code, 400)
        events = self.client.get(evidence + "/export/json").json["history"]
        runs = [event["data"]["reproducibility"] for event in events if event["run"]]
        for method, options in settings.items():
            self.assertTrue(any(run["parameters"]["method"] == method and
                                all(run["parameters"].get(key) == value for key, value in options.items())
                                for run in runs))
        self.assertEqual(self.post(evidence + "/run/gradient", smoothing=51).status_code, 400)
        self.assertEqual(self.post(evidence + "/run/levels", low=150, high=150).status_code, 400)

        (root / evidence.rsplit("/", 1)[1] / "working.png").write_bytes(b"changed")
        self.assertEqual(self.client.get(evidence + "/file/working").status_code, 409)

    def test_compare_selected_evidence_and_embedded_gps(self):
        tagged = io.BytesIO()
        exif = Image.Exif()
        rational = TiffImagePlugin.IFDRational
        exif[34853] = {
            1: "S", 2: (rational(12), rational(30), rational(0)),
            3: "E", 4: (rational(77), rational(30), rational(0)),
        }
        Image.new("RGB", (120, 120)).save(tagged, format="JPEG", exif=exif)
        left = self.post(self.case + "/upload", image=(io.BytesIO(tagged.getvalue()), "located.jpg")).location
        right, _ = self.ingest("PNG")
        self.ingest("JPEG")
        right_id = right.rsplit("/", 1)[-1]
        result = self.post(left + "/compare", other=right_id, alpha=65)
        self.assertTrue(result.location.endswith(f"?other={right_id}#compare"))

        page = self.client.get(result.location).get_data(as_text=True)
        self.assertIn("located.jpg</th>", page)
        self.assertIn("control.png</a></th>", page)
        self.assertIn("marker=-12.5%2C77.5", page)
        self.assertIn("No valid GPS coordinates embedded.", page)
        self.assertIn('value="65" required', page)
        self.assertIn("Latest pixel comparison", page)
        self.assertEqual(page.count("data-series="), 3)
        self.assertNotIn("<iframe", page)

        self.case = self.post("/", title="Separate case").location
        unrelated, _ = self.ingest("PNG")
        self.assertEqual(self.client.get(left, query_string={"other": unrelated.rsplit("/", 1)[-1]}).status_code, 404)

    def test_pixel_detector_routes_and_report(self):
        evidence, _ = self.ingest("PNG")
        run = self.post(evidence + "/run/ai-pixels")
        self.assertEqual(run.status_code, 302)
        self.assertIn(b"AI detector setup", self.client.get(run.location).data)
        with patch("ai_detector.analyze", return_value=(
            {"AI-generation model score": 0.8}, {"checkpoint SHA-256": "fixture"},
        )):
            self.assertEqual(self.post(evidence + "/run/ai-pixels").status_code, 302)
        report = self.client.get(evidence + "/export/json").json
        event = next(item for item in report["history"] if item["action"] == "AI generation pixel analysis")
        self.assertEqual(event["data"]["reproducibility"]["parameters"]["checkpoint SHA-256"], "fixture")
        self.assertIn("0.800000", report["summary"]["AI generation pixel analysis"])
        self.assertTrue(self.client.get(evidence + "/export/pdf").data.startswith(b"%PDF"))

    def test_tampering_detected_and_ownership_enforced(self):
        from sqlite3 import IntegrityError

        evidence, _ = self.ingest("PNG")
        evidence_id = evidence.split("/")[-1]
        data_folder = Path(self.storage.name) / evidence_id
        self.post(evidence + "/run/noise")
        report = self.client.get(evidence + "/export/json").json
        event = next(event for event in report["history"] if event["run"])
        (data_folder / event["run"] / "0.png").write_bytes(b"modified output")
        self.assertEqual(self.client.get(f"{evidence}/result/{event['run']}/0").status_code, 409)
        (data_folder / "original.png").write_bytes(b"modified original")
        self.assertEqual(self.client.get(evidence + "/file/original").status_code, 409)
        self.assertEqual(self.post(evidence + "/run/noise").status_code, 409)
        with self.app.app_context(), self.db() as connection:
            with self.assertRaises(IntegrityError):
                connection.execute("UPDATE events SET actor='test' WHERE id=?", (event["id"],))
            connection.execute("DROP TRIGGER events_no_update")
            try:
                connection.execute("UPDATE events SET actor='test' WHERE id=?", (event["id"],))
                self.assertEqual(self.client.get(self.case + "/custody").json["status"], "invalid")
            finally:
                import custody
                connection.executescript(custody.SCHEMA)
        self.post("/logout")
        self.client.get("/login")
        self.post("/login", name="other", password="passphrase")
        self.assertEqual(self.client.get(self.case + "/custody").status_code, 404)


if __name__ == "__main__":
    unittest.main()
