"""Local PIXINT investigation workspace."""
import hashlib
import io
import json
import os
import platform
import secrets
import shutil
import sqlite3
import webbrowser
from importlib.metadata import PackageNotFoundError, version
from datetime import datetime, timezone
from pathlib import Path
from uuid import uuid4
from xml.sax.saxutils import escape

import click
from flask import (Flask, abort, flash, g, redirect, render_template, request,
                   send_file, session, url_for)
from PIL import Image, UnidentifiedImageError
from reportlab.lib.styles import getSampleStyleSheet
from reportlab.platypus import Image as PDFImage, Paragraph, SimpleDocTemplate, Spacer
from werkzeug.serving import make_server
from werkzeug.exceptions import HTTPException
from werkzeug.security import check_password_hash, generate_password_hash

import ai_detector
import custody
import forensics as fx

app = Flask(__name__)
root = Path(os.environ.get("PIXINT_DATA", app.instance_path)).resolve()
root.mkdir(parents=True, exist_ok=True, mode=0o700)
key = root / "session.key"
if not key.exists():
    try:
        with key.open("x") as handle:
            key.chmod(0o600)
            handle.write(secrets.token_hex(32))
    except FileExistsError:
        pass
app.config.update(SECRET_KEY=key.read_text(), MAX_CONTENT_LENGTH=25 * 1024 * 1024,
                  SESSION_COOKIE_SAMESITE="Strict", SESSION_COOKIE_HTTPONLY=True)


def db():
    if "db" not in g:
        g.db = sqlite3.connect(root / "pixint.sqlite3", timeout=15)
        g.db.row_factory = sqlite3.Row
        g.db.execute("PRAGMA foreign_keys = ON")
    return g.db


@app.teardown_appcontext
def close_db(_error):
    if (connection := g.pop("db", None)) is not None:
        connection.close()

with app.app_context():
    db().executescript("""
    CREATE TABLE IF NOT EXISTS users (name TEXT PRIMARY KEY, password TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS cases
      (id TEXT PRIMARY KEY, owner TEXT REFERENCES users, title TEXT, notes TEXT, created TEXT);
    CREATE TABLE IF NOT EXISTS evidence
      (id TEXT PRIMARY KEY, case_id TEXT REFERENCES cases, filename TEXT, created TEXT, data TEXT,
       notes TEXT DEFAULT '', source TEXT DEFAULT '', page TEXT DEFAULT '',
       observed TEXT DEFAULT '', description TEXT DEFAULT '');
    CREATE TABLE IF NOT EXISTS events
      (id INTEGER PRIMARY KEY, case_id TEXT REFERENCES cases, evidence_id TEXT REFERENCES evidence,
       created TEXT, actor TEXT, action TEXT, run TEXT, data TEXT);
    """)
    db().executescript(custody.SCHEMA)
    custody_key = custody.load_key(root, db())



def now():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


@app.cli.command("create-user")
@click.argument("username")
@click.password_option()
def create_user(username, password):
    """Create a local investigator account."""
    try:
        with db():
            db().execute("INSERT INTO users VALUES (?, ?)", (username, generate_password_hash(password)))
    except sqlite3.IntegrityError as error:
        raise click.ClickException("That username already exists.") from error
    click.echo("Account created.")


@app.cli.command("setup-ai-detector")
def setup_ai_detector():
    """Install the verified pixel classifier checkpoint."""
    click.echo("Downloading the Community Forensics checkpoint (87 MB).")
    try:
        checkpoint = ai_detector.checkpoint_path(root)
        ai_detector.download_checkpoint(checkpoint)
        ai_detector.load_model(checkpoint)
    except (OSError, ai_detector.DetectorUnavailable) as error:
        raise click.ClickException(str(error)) from error
    click.echo("Checkpoint SHA-256 verified and loaded on CPU.")


@app.cli.command("launch")
def launch():
    """Set up the first investigator and open the local workspace."""
    if not db().execute("SELECT 1 FROM users LIMIT 1").fetchone():
        click.echo("Create the first PIXINT investigator account.")
        username = click.prompt("Username", default="investigator").strip()
        if not username:
            raise click.ClickException("Enter a username.")
        password = click.prompt("Password", hide_input=True, confirmation_prompt=True)
        if not password:
            raise click.ClickException("Enter a password.")
        with db():
            db().execute("INSERT INTO users VALUES (?, ?)", (username, generate_password_hash(password)))

    url = "http://127.0.0.1:8000"
    with make_server("127.0.0.1", 8000, app, threaded=True) as server:
        click.echo(f"PIXINT is running at {url}. Press Ctrl+C to stop.")
        webbrowser.open(url)
        server.serve_forever()


@app.before_request
def protect():
    if "csrf" not in session:
        session["csrf"] = secrets.token_hex(24)
    if request.method == "POST" and not secrets.compare_digest(
        request.form.get("csrf", "").encode(), session["csrf"].encode()
    ):
        abort(400, "Invalid form token. Reload the page and retry.")
    if request.endpoint not in ("login", "static") and "user" not in session:
        return redirect(url_for("login"))


@app.after_request
def headers(response):
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["Referrer-Policy"] = "no-referrer"
    response.headers["X-Frame-Options"] = "DENY"
    response.headers["Cache-Control"] = "no-store"
    return response


@app.errorhandler(413)
def upload_limit(_error):
    return render_template("error.html", message="Uploads must be under 25 MB."), 413


@app.route("/login", methods=["GET", "POST"])
def login():
    if request.method == "POST":
        user = db().execute("SELECT * FROM users WHERE name=?", (request.form.get("name"),)).fetchone()
        if user and check_password_hash(user["password"], request.form.get("password", "")):
            session.clear()
            session["user"] = user["name"]
            return redirect(url_for("dashboard"))
        flash("Invalid username or password.")
    return render_template("login.html", configured=bool(db().execute("SELECT 1 FROM users LIMIT 1").fetchone()))


@app.post("/logout")
def logout():
    session.clear()
    return redirect(url_for("login"))


def record(case_id, action, evidence_id=None, run=None, data=None):
    cursor = db().execute(
        "INSERT INTO events(case_id,evidence_id,created,actor,action,run,data) VALUES(?,?,?,?,?,?,?)",
        (case_id, evidence_id, now(), session["user"], action, run, json.dumps(data or {}, default=str)),
    )
    custody.append(db(), custody_key, cursor.lastrowid)


def case_row(case_id):
    row = db().execute("SELECT * FROM cases WHERE id=? AND owner=?", (case_id, session["user"])).fetchone()
    return row or abort(404)


def evidence_row(evidence_id):
    row = db().execute("SELECT * FROM evidence WHERE id=?", (evidence_id,)).fetchone()
    if row is None:
        abort(404)
    case_row(row["case_id"])
    return row


def base_dir(evidence):
    return root / evidence["id"]


def original(evidence):
    return base_dir(evidence) / ("original." + fx.FORMATS[json.loads(evidence["data"])["format"]])


def check_file(path, expected):
    try:
        observed = custody.digest_file(path)
    except OSError:
        return {"status": "unavailable", "expected SHA-256": expected}
    status = "match" if observed == expected else "mismatch" if expected else "no intake baseline"
    return {"status": status, "expected SHA-256": expected, "observed SHA-256": observed}


def original_integrity(item):
    return check_file(original(item), json.loads(item["data"])["sha256"])


def require_original(item):
    if original_integrity(item)["status"] != "match":
        abort(409, "The original is unavailable or its SHA-256 differs from intake.")


def verified_working_path(item):
    require_original(item)
    expected = json.loads(item["data"]).get("working_sha256")
    if not expected:
        return None
    path = base_dir(item) / "working.png"
    if check_file(path, expected)["status"] != "match":
        abort(409, "The working image is unavailable or differs from intake.")
    return path


def working_image(item):
    return fx.preview(verified_working_path(item) or original(item))


@app.get("/cases/<case_id>/custody")
def custody_export(case_id):
    case_row(case_id)
    return custody.verify(db(), custody_key, case_id)


def software():
    packages = {}
    for package in ("Pillow", "numpy", "scipy", "opencv-python-headless", "c2pa-python"):
        try:
            packages[package] = version(package)
        except PackageNotFoundError:
            continue
    return {"Python": platform.python_version(), "packages": packages,
            "engine SHA-256": custody.digest_file(Path(fx.__file__))}


@app.route("/", methods=["GET", "POST"])
def dashboard():
    if request.method == "POST":
        title = request.form.get("title", "").strip()
        if not title or len(title) > 160:
            abort(400, "Enter a case name of up to 160 characters.")
        case_id = uuid4().hex
        with db():
            db().execute("INSERT INTO cases VALUES(?,?,?,?,?)",
                         (case_id, session["user"], title, "", now()))
            record(case_id, "Case created")
        return redirect(url_for("case_view", case_id=case_id))
    cases = db().execute("""
        SELECT cases.*, COUNT(evidence.id) count FROM cases
        LEFT JOIN evidence ON evidence.case_id=cases.id WHERE owner=?
        GROUP BY cases.id ORDER BY created DESC
    """, (session["user"],)).fetchall()
    return render_template("dashboard.html", cases=cases)


@app.route("/cases/<case_id>", methods=["GET", "POST"])
def case_view(case_id):
    case = case_row(case_id)
    if request.method == "POST":
        title = request.form.get("title", "").strip()
        if not title or len(title) > 160:
            abort(400)
        with db():
            db().execute("UPDATE cases SET title=?, notes=? WHERE id=?",
                         (title, request.form.get("notes", "")[:12000], case_id))
            record(case_id, "Case details updated", data={"title": title, "notes": request.form.get("notes", "")[:12000]})
        return redirect(url_for("case_view", case_id=case_id))
    evidence = db().execute("SELECT * FROM evidence WHERE case_id=? ORDER BY created DESC", (case_id,)).fetchall()
    events = db().execute("SELECT * FROM events WHERE case_id=? ORDER BY id DESC", (case_id,)).fetchall()
    chain = custody.verify(db(), custody_key, case_id)
    return render_template("case.html", case=case, evidence=evidence, events=events, custody=chain, methods=fx.METHODS)


@app.post("/cases/<case_id>/upload")
def upload(case_id):
    case_row(case_id)
    upload_file = request.files.get("image")
    if not upload_file or not upload_file.filename:
        abort(400, "Select an image.")
    raw = upload_file.read()
    evidence_id = uuid4().hex
    folder = root / evidence_id
    folder.mkdir(mode=0o700)
    try:
        candidate = folder / "incoming"
        candidate.write_bytes(raw)
        data, working = fx.inspect(candidate, raw)
        working.info.clear()
        path = candidate.rename(folder / ("original." + fx.FORMATS[data["format"]]))
        working.save(folder / "working.png")
        data["working_sha256"] = custody.digest_file(folder / "working.png")
        working.thumbnail((1600, 1600))
        working.save(folder / "preview.png")
        thumbnail, status = fx.embedded_thumbnail(path)
        data["thumbnail"] = {"dimensions": thumbnail.size} if thumbnail else {"status": status}
        if thumbnail:
            thumbnail.save(folder / "thumbnail.png")
        name = upload_file.filename.replace("\\", "/").rsplit("/", 1)[-1][:240]
        with db():
            db().execute("INSERT INTO evidence(id,case_id,filename,created,data) VALUES(?,?,?,?,?)",
                         (evidence_id, case_id, name, now(), json.dumps(data)))
            record(case_id, "Evidence ingested", evidence_id, data={
                "filename": name, "SHA-256": data["sha256"], "size": len(raw),
                "working SHA-256": data["working_sha256"],
                "intake metadata SHA-256": hashlib.sha256(json.dumps(data).encode()).hexdigest(),
            })
    except (UnidentifiedImageError, Image.DecompressionBombError, OSError, ValueError, SyntaxError) as error:
        shutil.rmtree(folder)
        flash(str(error) if isinstance(error, ValueError) else "The image could not be decoded.")
        return redirect(url_for("case_view", case_id=case_id))
    except Exception:
        shutil.rmtree(folder)
        raise
    return redirect(url_for("evidence_view", evidence_id=evidence_id))


def history(evidence_id):
    return [{**dict(row), "data": json.loads(row["data"])} for row in db().execute(
        "SELECT * FROM events WHERE evidence_id=? ORDER BY id DESC", (evidence_id,))]


def evidence_map(gps):
    lat, lon = gps.get("Latitude"), gps.get("Longitude")
    if not (isinstance(lat, (int, float)) and isinstance(lon, (int, float))
            and -90 <= lat <= 90 and -180 <= lon <= 180):
        return None
    url = "https://www.openstreetmap.org"
    detail = f"{url}/?mlat={lat}&mlon={lon}#map=15/{lat}/{lon}"
    # The embedded basemap uses Web Mercator, which stops short of the poles.
    if abs(lat) >= 85.0511:
        return {"detail": detail}
    bounds = (
        max(-180, lon - 0.015), max(-85.0511, lat - 0.01),
        min(180, lon + 0.015), min(85.0511, lat + 0.01),
    )
    bbox = "%2C".join(f"{value:.7f}" for value in bounds)
    return {"detail": detail, "embed": f"{url}/export/embed.html?bbox={bbox}&layer=mapnik&marker={lat}%2C{lon}"}


@app.route("/evidence/<evidence_id>", methods=["GET", "POST"])
def evidence_view(evidence_id):
    item = evidence_row(evidence_id)
    if request.method == "POST":
        fields = ["notes", "source", "page", "observed", "description"]
        values = {field: request.form.get(field, "")[:12000] for field in fields}
        with db():
            db().execute("UPDATE evidence SET notes=?, source=?, page=?, observed=?, description=? WHERE id=?",
                         (*values.values(), evidence_id))
            record(item["case_id"], "Investigator notes and provenance updated", evidence_id, data=values)
        return redirect(url_for("evidence_view", evidence_id=evidence_id))
    others = db().execute("SELECT * FROM evidence WHERE case_id=? AND id<>? ORDER BY created DESC",
                          (item["case_id"], evidence_id)).fetchall()
    selected_id = request.args.get("other")
    other = next((row for row in others if row["id"] == selected_id), None)
    if selected_id is not None and other is None:
        abort(404)
    if other is None and others:
        other = others[0]
    data = json.loads(item["data"])
    runs = history(evidence_id)
    active_run = next((event for event in runs if event["run"] and event["run"] == request.args.get("run")), None)
    active_parameters = (active_run["data"].get("reproducibility", {}).get("parameters", {})
                         if active_run else {})
    comparison = None
    if other is not None:
        other_data = json.loads(other["data"])
        comparison = {
            "item": other, "data": other_data, "location": evidence_map(other_data.get("gps", {})),
            "history": history(other["id"]),
            "result": next((event for event in runs if event["action"] == "Image comparison"
                            and event["data"].get("findings", {}).get("other evidence") == other["id"]), None),
        }
    return render_template("evidence.html", item=item, case=case_row(item["case_id"]),
                           data=data, location=evidence_map(data.get("gps", {})), methods=fx.METHODS, settings=fx.ANALYSIS_SETTINGS, filters=fx.ANALYSIS_FILTERS,
                           history=runs, others=others, comparison=comparison, integrity=original_integrity(item),
                           summary=analysis_summary(runs),
                           active_run=active_run, active_parameters=active_parameters)


def parameter(name, default, minimum, maximum):
    try:
        value = int(request.form.get(name, default))
    except ValueError:
        abort(400, f"Invalid {name}.")
    if not minimum <= value <= maximum:
        abort(400, f"{name} must be between {minimum} and {maximum}.")
    return value


def save_result(item, action, findings, images, parameters=None):
    run = str(uuid4()) if images else None
    folder = base_dir(item) / run if run else None
    if folder:
        folder.mkdir()
    try:
        artifacts = []
        for index, (label, image) in enumerate(images.items()):
            path = folder / f"{index}.png"
            image.save(path)
            artifacts.append({"label": label, "SHA-256": custody.digest_file(path), "dimensions": image.size})
        intake = json.loads(item["data"])
        provenance = {"original SHA-256": intake["sha256"],
                      "working SHA-256": intake.get("working_sha256"),
                      "parameters": parameters or {}, "software": software(), "artifacts": artifacts}
        with db():
            record(item["case_id"], action, item["id"], run,
                   {"findings": findings, "images": list(images), "reproducibility": provenance})
    except Exception:
        if folder:
            shutil.rmtree(folder)
        raise
    return run


@app.post("/evidence/<evidence_id>/run/<method>")
def run_analysis(evidence_id, method):
    item = evidence_row(evidence_id)
    data = json.loads(item["data"])
    if method == "integrity":
        save_result(item, "Integrity verification", original_integrity(item), {})
    elif method == "ai-pixels":
        try:
            findings, parameters = ai_detector.analyze(working_image(item), ai_detector.checkpoint_path(root))
        except ai_detector.DetectorUnavailable as error:
            flash(str(error))
            return redirect(url_for("evidence_view", evidence_id=evidence_id, _anchor="analysis"))
        save_result(item, "AI generation pixel analysis", findings, {}, parameters)
    elif method == "strings":
        require_original(item)
        findings = fx.extract_strings(original(item))
        save_result(item, "String extraction", findings, {}, {"encoding": "ASCII", "limit": 500})
    elif method in ("credentials", "generation"):
        require_original(item)
        if method == "credentials":
            action, findings = "Content Credentials", fx.credentials(original(item))
        else:
            action, findings = "AI-generation provenance", fx.generation_provenance(original(item))
        save_result(item, action, findings, {}, {"method": method, "mode": "embedded only"})
    elif method in fx.METHODS:
        settings = submitted_settings(data, method)
        try:
            run = analyze_item(item, data, method, **settings)
        except ValueError as error:
            flash(str(error))
            return redirect(url_for("evidence_view", evidence_id=evidence_id, _anchor="analysis"))
        if run:
            return redirect(url_for("evidence_view", evidence_id=evidence_id, run=run, _anchor="analysis"))
    else:
        abort(404)
    return redirect(url_for("evidence_view", evidence_id=evidence_id, _anchor="history"))


def submitted_settings(data, method):
    if method == "thumbnail" and not data.get("thumbnail", {}).get("dimensions"):
        abort(400, "This evidence has no supported embedded thumbnail.")
    settings = {
        name: parameter(name, default, minimum, maximum)
        for name, (_, minimum, maximum, default) in fx.ANALYSIS_SETTINGS[method].items()
    }
    for name, (_, choices) in fx.ANALYSIS_FILTERS.get(method, {}).items():
        value = request.form.get(name, next(iter(choices)))
        if value not in choices:
            abort(400, f"Invalid {name}.")
        settings[name] = value
    if method == "levels" and "sweep_center" in request.form:
        center = parameter("sweep_center", 128, 0, 255)
        width = parameter("sweep_width", 32, 1, 255)
        low = max(0, min(255 - width, center - width // 2))
        settings.update(low=low, high=low + width)
    if method == "levels" and settings["high"] <= settings["low"]:
        abort(400, "High level must exceed low level.")
    return settings


def analysis_options(data, method, settings):
    options = {name: spec[3] for name, spec in fx.ANALYSIS_SETTINGS[method].items()}
    options.update({name: next(iter(choices))
                    for name, (_, choices) in fx.ANALYSIS_FILTERS.get(method, {}).items()})
    options.update(settings)
    if method == "ela":
        options["subsampling"] = data["jpeg"].get("subsampling", -1)
    return options


@app.post("/evidence/<evidence_id>/preview/<method>")
def preview_analysis(evidence_id, method):
    item = evidence_row(evidence_id)
    if method not in fx.METHODS:
        abort(404)
    data = json.loads(item["data"])
    settings = submitted_settings(data, method)
    view = parameter("preview_view", 0, 0, 2)
    options = analysis_options(data, method, settings)
    image = working_image(item)
    image.thumbnail((640, 640), Image.Resampling.LANCZOS)
    try:
        _, layers = render_analysis(item, image, method, options)
    except ValueError as error:
        abort(400, str(error))
    if view >= len(layers):
        abort(400, "Invalid preview layer.")
    output = io.BytesIO()
    list(layers.values())[view].save(output, format="PNG", compress_level=1)
    output.seek(0)
    return send_file(output, mimetype="image/png")


def render_analysis(item, image, method, options):
    if method == "thumbnail":
        path = base_dir(item) / "thumbnail.png"
        if not path.is_file():
            abort(400, "Embedded thumbnail is unavailable.")
        image.thumbnail((1600, 1600), Image.Resampling.LANCZOS)
        return fx.thumbnail_analysis(image, fx.preview(path), options["opacity"], options["thumbnail_view"])
    return fx.analyze(image, method, **options)


def analyze_item(item, data, method, **settings):
    options = analysis_options(data, method, settings)
    findings, images = render_analysis(item, working_image(item), method, options)
    findings["interpretation"] = fx.METHODS[method][1]
    return save_result(item, fx.METHODS[method][0], findings, images, {"method": method, **options})


@app.post("/cases/<case_id>/batch")
def batch(case_id):
    case_row(case_id)
    method = request.form.get("method")
    selected = list(dict.fromkeys(request.form.getlist("evidence")))
    if method not in fx.METHODS or not 1 <= len(selected) <= 12:
        abort(400, "Select a method and between one and twelve images.")
    items = [evidence_row(evidence_id) for evidence_id in selected]
    if any(item["case_id"] != case_id for item in items):
        abort(400, "Select evidence from this case.")
    skipped = []
    for item in items:
        data = json.loads(item["data"])
        if method == "thumbnail" and not data.get("thumbnail", {}).get("dimensions"):
            skipped.append({"evidence ID": item["id"], "reason": "No embedded thumbnail"})
            continue
        try:
            analyze_item(item, data, method)
        except (ValueError, HTTPException) as error:
            skipped.append({"evidence ID": item["id"], "reason": str(error)})
    completed = len(items) - len(skipped)
    with db():
        record(case_id, "Batch analysis completed",
               data={"method": method, "selected": selected, "completed": completed, "skipped": skipped})
    flash(f"Batch completed for {completed} of {len(items)} images. See each evidence history for results.")
    return redirect(url_for("case_view", case_id=case_id))


@app.post("/evidence/<evidence_id>/search/<service>")
def reverse_search(evidence_id, service):
    item = evidence_row(evidence_id)
    destination = {"lens": "https://lens.google.com/", "tineye": "https://tineye.com/"}.get(service)
    if destination is None:
        abort(404)
    with db():
        record(item["case_id"], "Reverse image search opened", evidence_id, data={"provider": service})
    return redirect(destination, code=303)


@app.post("/evidence/<evidence_id>/compare")
def compare(evidence_id):
    item = evidence_row(evidence_id)
    other = evidence_row(request.form.get("other", ""))
    if other["case_id"] != item["case_id"] or other["id"] == item["id"]:
        abort(400, "Choose another image in this case.")
    left, right = (json.loads(row["data"]) for row in (item, other))
    alpha = parameter("alpha", 50, 0, 100)
    findings, images = fx.compare(working_image(item), working_image(other), alpha)
    findings.update({
        "other evidence": other["id"], "other filename": other["filename"],
        "dimensions": [[left["width"], left["height"]], [right["width"], right["height"]]],
        "SHA-256 match": left["sha256"] == right["sha256"],
        "MD5 match": left["md5"] == right["md5"],
        "pHash distance (bits)": (int(left["phash"], 16) ^ int(right["phash"], 16)).bit_count(),
        "metadata differences": {tag: [left["metadata"].get(tag), right["metadata"].get(tag)]
                                 for tag in sorted(left["metadata"].keys() | right["metadata"].keys())
                                 if left["metadata"].get(tag) != right["metadata"].get(tag)},
    })
    if not images:
        findings["pixel comparison"] = "Overlay and difference require equal oriented dimensions."
    save_result(item, "Image comparison", findings, images, {"alpha": alpha, "second original SHA-256": right["sha256"], "second working SHA-256": right.get("working_sha256")})
    return redirect(url_for("evidence_view", evidence_id=evidence_id, other=other["id"], _anchor="compare"))


@app.get("/evidence/<evidence_id>/file/<kind>")
def asset(evidence_id, kind):
    item = evidence_row(evidence_id)
    if kind == "original":
        require_original(item)
        with db():
            record(item["case_id"], "Original downloaded", evidence_id)
        return send_file(original(item), as_attachment=True, download_name=item["filename"],
                         mimetype="application/octet-stream")
    if kind == "working":
        path = verified_working_path(item)
        if path is not None:
            return send_file(path, mimetype="image/png")
        image = fx.preview(original(item))
        image.info.clear()
        encoded = io.BytesIO()
        image.save(encoded, format="PNG")
        encoded.seek(0)
        return send_file(encoded, mimetype="image/png")
    if kind not in ("preview", "thumbnail"):
        abort(404)
    path = base_dir(item) / (kind + ".png")
    return send_file(path, mimetype="image/png") if path.is_file() else abort(404)


@app.get("/evidence/<evidence_id>/result/<uuid:run>/<int:index>")
def result(evidence_id, run, index):
    item = evidence_row(evidence_id)
    path = base_dir(item) / str(run) / f"{index}.png"
    event = db().execute("SELECT data FROM events WHERE evidence_id=? AND run=?",
                         (evidence_id, str(run))).fetchone()
    if event is None or not path.is_file():
        abort(404)
    artifacts = json.loads(event["data"]).get("reproducibility", {}).get("artifacts", [])
    if artifacts and (index >= len(artifacts) or check_file(path, artifacts[index]["SHA-256"])["status"] != "match"):
        abort(409, "The analysis artifact failed integrity verification.")
    return send_file(path, mimetype="image/png")


def analysis_summary(events):
    latest = {event["action"]: event["data"]["findings"] for event in reversed(events)
              if "findings" in event["data"]}
    summary = {}
    if "Error level analysis" in latest:
        value = latest["Error level analysis"]
        peak = value.get("peak regional mean")
        if peak:
            summary["JPEG recompression"] = (
                f"Mean residual {value['mean absolute error']} intensity levels. "
                f"The highest tile mean was {peak['value']} in row {peak['row']}, column {peak['column']}. "
                "Review the area alongside its texture and compression history."
            )
    if "Clone detection" in latest:
        matches = latest["Clone detection"].get("matches", 0)
        summary["Repeated regions"] = (
            f"{matches} candidate matches met the method's consistency criteria. "
            "Check whether repeated scene structure explains the hits."
        )
    if "Noise residual" in latest:
        value = latest["Noise residual"].get("robust sigma")
        if value is not None:
            summary["Noise and texture"] = f"Global robust residual sigma was {value}. Review the regional values and local texture."
    if "AI generation pixel analysis" in latest:
        score = latest["AI generation pixel analysis"]["AI-generation model score"]
        summary["AI generation pixel analysis"] = (
            f"Model score {score:.6f} on a 0–1 scale. Review this uncalibrated signal alongside provenance and other evidence."
        )
    if "Image comparison" in latest:
        value = latest["Image comparison"]
        change = value.get("changed pixels (%)")
        if change is not None:
            summary["Image comparison"] = f"{change}% of aligned pixels differed in at least one RGB channel."
        else:
            summary["Image comparison"] = "Different oriented dimensions prevented pixel comparison."
    return summary


@app.get("/evidence/<evidence_id>/export/<kind>")
def export(evidence_id, kind):
    item = evidence_row(evidence_id)
    case = dict(case_row(item["case_id"]))
    data = json.loads(item["data"])
    events = history(evidence_id)
    generated = now()
    details = {**dict(item), "data": data}
    chain = custody.verify(db(), custody_key, case["id"])
    integrity = original_integrity(item)
    summary = analysis_summary(events)
    methods_run = list(dict.fromkeys(event["action"] for event in events if "findings" in event["data"]))
    if kind == "json":
        response = send_file(io.BytesIO(json.dumps({"case": case, "evidence": details, "history": events,
                                                    "generated": generated, "custody": chain, "original integrity": integrity,
                                                    "summary": summary}, indent=2).encode()),
                             mimetype="application/json", as_attachment=True,
                             download_name=f"PIXINT-{evidence_id}.json")
    elif kind == "pdf":
        buffer = io.BytesIO()
        styles = getSampleStyleSheet()
        story = []

        def section(heading, rows):
            story.append(Paragraph(escape(heading), styles["Heading2"]))
            for label, value in rows.items():
                text = json.dumps(value, ensure_ascii=False) if isinstance(value, (dict, list)) else str(value)
                story.append(Paragraph(f"<b>{escape(label)}</b> {escape(text)}", styles["BodyText"]))
                story.append(Spacer(1, 5))

        story.append(Paragraph("PIXINT forensic report", styles["Title"]))
        section("Case and evidence", {"Case": case["title"], "Case ID": case["id"], "Evidence ID": evidence_id,
                                     "Filename": item["filename"], "Ingested": item["created"], "Generated": generated,
                                     **{key: value for key, value in data.items() if key not in
                                        ("metadata", "gps", "histogram", "jpeg")}})
        section("Custody and integrity", {
            "Chain status": chain["status"],
            "Original status": integrity["status"],
            **{key: value for key, value in chain.items() if key not in ("entries", "status")},
            **{key: value for key, value in integrity.items() if key != "status"},
            "Scope": "The case ledger uses a local authenticated chain. Retain an independent copy of its head to check for rollback.",
        })
        section("Analyses performed", {"Methods": methods_run or "No completed runs",
                                       "Interpretation": "Each run records measured observations and method limitations."})
        if summary:
            section("Latest observations", summary)
        section("Metadata", data["metadata"] or {"Status": "No metadata available"})
        section("GPS and JPEG structure", {"GPS": data["gps"] or "Unavailable", "JPEG": data["jpeg"] or "Unavailable"})
        section("Source and observations", {field.capitalize(): item[field] for field in
                                          ("source", "page", "observed", "description", "notes")})
        if not any("findings" in event["data"] for event in events):
            section("Analysis", {"Status": "No analysis runs recorded."})
        for event in events:
            if "findings" not in event["data"]:
                continue
            section(event["action"], {"Run time": event["created"], "Investigator": event["actor"],
                                      **event["data"]["findings"]})
            if event["data"].get("reproducibility"):
                section("Run provenance", event["data"]["reproducibility"])
            for index, label in enumerate(event["data"]["images"]):
                path = base_dir(item) / event["run"] / f"{index}.png"
                artifacts = event["data"].get("reproducibility", {}).get("artifacts", [])
                if artifacts and check_file(path, artifacts[index]["SHA-256"])["status"] != "match":
                    section("Analysis artifact", {label: "Missing or failed SHA-256 verification."})
                    continue
                if path.is_file():
                    story.append(Paragraph(escape(label), styles["BodyText"]))
                    with Image.open(path) as image:
                        width, height = image.size
                    scale = min(430 / width, 280 / height, 1)
                    story.append(PDFImage(str(path), width * scale, height * scale))
        section("Technical limitations", {"Interpretation":
                "Compression, texture and processing can affect results. Metadata and GPS can be modified. "
                "Image similarity and file integrity alone cannot establish source or authenticity.",
                "Image processing": "Analyses use the first frame, apply EXIF orientation, and render transparency "
                "on white. Most visual analyses use a copy scaled to a maximum edge of 1600 pixels."})
        SimpleDocTemplate(buffer, title="PIXINT forensic report").build(story)
        buffer.seek(0)
        response = send_file(buffer, mimetype="application/pdf", as_attachment=True,
                             download_name=f"PIXINT-{evidence_id}.pdf")
    else:
        abort(404)
    with db():
        record(item["case_id"], f"{kind.upper()} exported", evidence_id)
    return response
