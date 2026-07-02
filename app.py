"""
Meowp - Community-driven cat rescue map tracker.

Flask backend: SQLite persistence, REST-ish JSON API, anonymous
creator-token based edit/delete privileges (no login system by design).
"""
import os
import re
import sqlite3
import uuid
from datetime import datetime, timezone

from flask import Flask, g, jsonify, request, send_from_directory
from werkzeug.utils import secure_filename

BASE_DIR = os.path.abspath(os.path.dirname(__file__))
DATABASE = os.path.join(BASE_DIR, "meowp.db")
UPLOAD_FOLDER = os.path.join(BASE_DIR, "static", "uploads")
ALLOWED_EXTENSIONS = {"png", "jpg", "jpeg", "gif", "webp"}
ALLOWED_STATUSES = {"Urgent", "Stray", "Adopted"}
MAX_CONTENT_LENGTH = 6 * 1024 * 1024  # 6 MB upload cap

app = Flask(__name__)
app.config["MAX_CONTENT_LENGTH"] = MAX_CONTENT_LENGTH
os.makedirs(UPLOAD_FOLDER, exist_ok=True)


# ---------------------------------------------------------------------------
# Database helpers
# ---------------------------------------------------------------------------
def get_db():
    if "db" not in g:
        g.db = sqlite3.connect(DATABASE)
        g.db.row_factory = sqlite3.Row
        g.db.execute("PRAGMA foreign_keys = ON")
    return g.db


@app.teardown_appcontext
def close_db(_exc):
    db = g.pop("db", None)
    if db is not None:
        db.close()


def init_db():
    conn = sqlite3.connect(DATABASE)
    conn.executescript(
        """
        CREATE TABLE IF NOT EXISTS cats (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            last_seen_latitude REAL NOT NULL,
            last_seen_longitude REAL NOT NULL,
            photo_url TEXT,
            status TEXT NOT NULL DEFAULT 'Stray',
            description TEXT,
            roaming_radius REAL NOT NULL DEFAULT 0.5,
            creator_token TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS cat_tags (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            cat_id INTEGER NOT NULL,
            tag TEXT NOT NULL,
            votes INTEGER NOT NULL DEFAULT 1,
            created_at TEXT NOT NULL,
            FOREIGN KEY (cat_id) REFERENCES cats (id) ON DELETE CASCADE,
            UNIQUE (cat_id, tag)
        );
        """
    )
    conn.commit()
    conn.close()


def now_iso():
    return datetime.now(timezone.utc).isoformat()


# ---------------------------------------------------------------------------
# Validation helpers
# ---------------------------------------------------------------------------
def allowed_file(filename):
    return "." in filename and filename.rsplit(".", 1)[1].lower() in ALLOWED_EXTENSIONS


def normalize_tag(raw_tag):
    """Normalize a hashtag/name into a clean, storable string."""
    tag = raw_tag.strip()
    tag = re.sub(r"\s+", " ", tag)
    # Strip characters that are not letters, numbers, spaces, # or _
    tag = re.sub(r"[^\w\s#-]", "", tag, flags=re.UNICODE)
    return tag[:40]


def parse_float(value, field_name, min_v=None, max_v=None):
    try:
        f = float(value)
    except (TypeError, ValueError):
        raise ValueError(f"'{field_name}' must be a number")
    if min_v is not None and f < min_v:
        raise ValueError(f"'{field_name}' must be >= {min_v}")
    if max_v is not None and f > max_v:
        raise ValueError(f"'{field_name}' must be <= {max_v}")
    return f


def save_uploaded_photo(file_storage):
    """Validate and persist an uploaded photo, returning its public URL."""
    if not file_storage or file_storage.filename == "":
        return None
    filename = secure_filename(file_storage.filename)
    if not allowed_file(filename):
        raise ValueError("Unsupported image type. Use png, jpg, jpeg, gif or webp.")
    ext = filename.rsplit(".", 1)[1].lower()
    unique_name = f"{uuid.uuid4().hex}.{ext}"
    dest = os.path.join(UPLOAD_FOLDER, unique_name)
    file_storage.save(dest)
    return f"/static/uploads/{unique_name}"


def cat_row_to_dict(row, tags):
    return {
        "id": row["id"],
        "last_seen_latitude": row["last_seen_latitude"],
        "last_seen_longitude": row["last_seen_longitude"],
        "photo_url": row["photo_url"] or "/static/img/default-cat.svg",
        "status": row["status"],
        "description": row["description"] or "",
        "roaming_radius": row["roaming_radius"],
        "creator_token": row["creator_token"],
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
        "tags": tags,
    }


def get_tags_for_cat(db, cat_id):
    rows = db.execute(
        "SELECT tag, votes FROM cat_tags WHERE cat_id = ? ORDER BY votes DESC, tag ASC",
        (cat_id,),
    ).fetchall()
    return [{"tag": r["tag"], "votes": r["votes"]} for r in rows]


# ---------------------------------------------------------------------------
# Static / index
# ---------------------------------------------------------------------------
@app.route("/")
def index():
    from flask import render_template

    return render_template("index.html")


# ---------------------------------------------------------------------------
# API: list + create cats
# ---------------------------------------------------------------------------
@app.route("/api/cats", methods=["GET"])
def list_cats():
    db = get_db()
    rows = db.execute("SELECT * FROM cats ORDER BY created_at DESC").fetchall()
    cats = [cat_row_to_dict(r, get_tags_for_cat(db, r["id"])) for r in rows]
    return jsonify(cats)


@app.route("/api/cats/<int:cat_id>", methods=["GET"])
def get_cat(cat_id):
    db = get_db()
    row = db.execute("SELECT * FROM cats WHERE id = ?", (cat_id,)).fetchone()
    if row is None:
        return jsonify({"error": "Cat not found"}), 404
    return jsonify(cat_row_to_dict(row, get_tags_for_cat(db, cat_id)))


@app.route("/api/cats", methods=["POST"])
def create_cat():
    form = request.form
    creator_token = (form.get("creator_token") or "").strip()
    if not creator_token or len(creator_token) < 8:
        return jsonify({"error": "Missing or invalid creator_token"}), 400

    status = form.get("status", "Stray")
    if status not in ALLOWED_STATUSES:
        return jsonify({"error": f"status must be one of {sorted(ALLOWED_STATUSES)}"}), 400

    try:
        lat = parse_float(form.get("last_seen_latitude"), "last_seen_latitude", -90, 90)
        lng = parse_float(form.get("last_seen_longitude"), "last_seen_longitude", -180, 180)
        radius = parse_float(form.get("roaming_radius", 0.5), "roaming_radius", 0.1, 20)
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400

    description = (form.get("description") or "").strip()[:600]

    try:
        photo_url = save_uploaded_photo(request.files.get("photo"))
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400

    ts = now_iso()
    db = get_db()
    cur = db.execute(
        """
        INSERT INTO cats (last_seen_latitude, last_seen_longitude, photo_url, status,
                           description, roaming_radius, creator_token, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (lat, lng, photo_url, status, description, radius, creator_token, ts, ts),
    )
    db.commit()
    row = db.execute("SELECT * FROM cats WHERE id = ?", (cur.lastrowid,)).fetchone()
    return jsonify(cat_row_to_dict(row, [])), 201


# ---------------------------------------------------------------------------
# API: edit + delete (creator-only, verified server-side by token match)
# ---------------------------------------------------------------------------
def _load_cat_or_404(db, cat_id):
    row = db.execute("SELECT * FROM cats WHERE id = ?", (cat_id,)).fetchone()
    return row


@app.route("/api/cats/<int:cat_id>", methods=["PUT"])
def update_cat(cat_id):
    db = get_db()
    row = _load_cat_or_404(db, cat_id)
    if row is None:
        return jsonify({"error": "Cat not found"}), 404

    data = request.form if request.form else (request.get_json(silent=True) or {})
    creator_token = (data.get("creator_token") or "").strip()
    if creator_token != row["creator_token"]:
        return jsonify({"error": "Forbidden: creator token mismatch"}), 403

    status = data.get("status", row["status"])
    if status not in ALLOWED_STATUSES:
        return jsonify({"error": f"status must be one of {sorted(ALLOWED_STATUSES)}"}), 400

    try:
        radius = parse_float(data.get("roaming_radius", row["roaming_radius"]), "roaming_radius", 0.1, 20)
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400

    description = (data.get("description", row["description"]) or "").strip()[:600]

    photo_url = row["photo_url"]
    if request.files and request.files.get("photo"):
        try:
            new_photo = save_uploaded_photo(request.files.get("photo"))
        except ValueError as exc:
            return jsonify({"error": str(exc)}), 400
        if new_photo:
            photo_url = new_photo

    db.execute(
        """
        UPDATE cats
           SET status = ?, description = ?, roaming_radius = ?, photo_url = ?, updated_at = ?
         WHERE id = ?
        """,
        (status, description, radius, photo_url, now_iso(), cat_id),
    )
    db.commit()
    row = db.execute("SELECT * FROM cats WHERE id = ?", (cat_id,)).fetchone()
    return jsonify(cat_row_to_dict(row, get_tags_for_cat(db, cat_id)))


@app.route("/api/cats/<int:cat_id>", methods=["DELETE"])
def delete_cat(cat_id):
    db = get_db()
    row = _load_cat_or_404(db, cat_id)
    if row is None:
        return jsonify({"error": "Cat not found"}), 404

    creator_token = ""
    if request.is_json:
        creator_token = (request.get_json(silent=True) or {}).get("creator_token", "")
    else:
        creator_token = request.form.get("creator_token") or request.args.get("creator_token", "")
    creator_token = (creator_token or "").strip()

    if creator_token != row["creator_token"]:
        return jsonify({"error": "Forbidden: creator token mismatch"}), 403

    db.execute("DELETE FROM cats WHERE id = ?", (cat_id,))
    db.commit()
    return jsonify({"success": True})


# ---------------------------------------------------------------------------
# API: update last-seen location (open to any anonymous visitor)
# ---------------------------------------------------------------------------
@app.route("/api/cats/<int:cat_id>/location", methods=["POST"])
def update_location(cat_id):
    db = get_db()
    row = _load_cat_or_404(db, cat_id)
    if row is None:
        return jsonify({"error": "Cat not found"}), 404

    data = request.get_json(silent=True) or request.form
    try:
        lat = parse_float(data.get("last_seen_latitude"), "last_seen_latitude", -90, 90)
        lng = parse_float(data.get("last_seen_longitude"), "last_seen_longitude", -180, 180)
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400

    db.execute(
        "UPDATE cats SET last_seen_latitude = ?, last_seen_longitude = ?, updated_at = ? WHERE id = ?",
        (lat, lng, now_iso(), cat_id),
    )
    db.commit()
    row = db.execute("SELECT * FROM cats WHERE id = ?", (cat_id,)).fetchone()
    return jsonify(cat_row_to_dict(row, get_tags_for_cat(db, cat_id)))


# ---------------------------------------------------------------------------
# API: community tags (open to any anonymous visitor, vote-if-exists)
# ---------------------------------------------------------------------------
@app.route("/api/cats/<int:cat_id>/tags", methods=["POST"])
def add_tag(cat_id):
    db = get_db()
    row = _load_cat_or_404(db, cat_id)
    if row is None:
        return jsonify({"error": "Cat not found"}), 404

    data = request.get_json(silent=True) or request.form
    raw_tag = (data.get("tag") or "").strip()
    if not raw_tag:
        return jsonify({"error": "tag is required"}), 400

    tag = normalize_tag(raw_tag)
    if not tag:
        return jsonify({"error": "tag contains no valid characters"}), 400
    if not tag.startswith("#"):
        tag = f"#{tag.replace(' ', '')}"

    existing = db.execute(
        "SELECT id, votes FROM cat_tags WHERE cat_id = ? AND tag = ? COLLATE NOCASE",
        (cat_id, tag),
    ).fetchone()

    if existing:
        db.execute("UPDATE cat_tags SET votes = votes + 1 WHERE id = ?", (existing["id"],))
    else:
        db.execute(
            "INSERT INTO cat_tags (cat_id, tag, votes, created_at) VALUES (?, ?, 1, ?)",
            (cat_id, tag, now_iso()),
        )
    db.commit()
    return jsonify({"tags": get_tags_for_cat(db, cat_id)}), 201


# ---------------------------------------------------------------------------
# Error handlers
# ---------------------------------------------------------------------------
@app.errorhandler(413)
def too_large(_exc):
    return jsonify({"error": "Uploaded file is too large (max 6MB)"}), 413


@app.errorhandler(404)
def not_found(_exc):
    if request.path.startswith("/api/"):
        return jsonify({"error": "Not found"}), 404
    return send_from_directory(app.static_folder, "img/default-cat.svg")


if __name__ == "__main__":
    init_db()
    app.run(debug=True, host="0.0.0.0", port=5000)
else:
    init_db()
