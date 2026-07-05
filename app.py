"""
Meowp - Community-driven cat rescue map tracker.

Flask backend: SQLite persistence, REST-ish JSON API, anonymous
creator-token based edit/delete privileges (no login system by design).
SSE (Server-Sent Events) endpoint untuk realtime update ke semua client.
"""
import json
import os
import queue
import re
import sqlite3
import threading
import uuid
from datetime import datetime, timezone

from flask import Flask, Response, g, jsonify, request, send_from_directory
from werkzeug.utils import secure_filename

BASE_DIR = os.path.abspath(os.path.dirname(__file__))
DATABASE = os.path.join(BASE_DIR, "meowp.db")
UPLOAD_FOLDER = os.path.join(BASE_DIR, "static", "uploads")
ALLOWED_EXTENSIONS = {"png", "jpg", "jpeg", "gif", "webp"}
ALLOWED_STATUSES = {"Urgent", "Stray", "Adopted"}
MAX_CONTENT_LENGTH = 20 * 1024 * 1024  # 20 MB — gambar dikompres di client sebelum upload

app = Flask(__name__)
app.config["MAX_CONTENT_LENGTH"] = MAX_CONTENT_LENGTH
os.makedirs(UPLOAD_FOLDER, exist_ok=True)

# ---------------------------------------------------------------------------
# SSE broadcast — realtime update ke semua client yang terhubung
# ---------------------------------------------------------------------------
_sse_listeners: list[queue.Queue] = []
_sse_lock = threading.Lock()


def _sse_subscribe() -> queue.Queue:
    q: queue.Queue = queue.Queue(maxsize=20)
    with _sse_lock:
        _sse_listeners.append(q)
    return q


def _sse_unsubscribe(q: queue.Queue) -> None:
    with _sse_lock:
        try:
            _sse_listeners.remove(q)
        except ValueError:
            pass


def broadcast(event: str, data: dict) -> None:
    """Kirim event SSE ke semua client yang sedang listen."""
    payload = f"event: {event}\ndata: {json.dumps(data)}\n\n"
    with _sse_lock:
        dead = []
        for q in _sse_listeners:
            try:
                q.put_nowait(payload)
            except queue.Full:
                dead.append(q)
        for q in dead:
            _sse_listeners.remove(q)


@app.route("/api/stream")
def stream():
    """SSE endpoint — client terhubung sekali, menerima push selamanya."""
    def event_stream(q: queue.Queue):
        # Kirim komentar keepalive setiap 25 detik agar koneksi tidak timeout
        import time
        last_ping = time.time()
        try:
            while True:
                try:
                    msg = q.get(timeout=25)
                    yield msg
                    last_ping = time.time()
                except queue.Empty:
                    # keepalive
                    yield ": keepalive\n\n"
                    last_ping = time.time()
        except GeneratorExit:
            pass

    q = _sse_subscribe()
    resp = Response(
        event_stream(q),
        mimetype="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "X-Accel-Buffering": "no",
            "Connection": "keep-alive",
        },
    )

    @resp.call_on_close
    def cleanup():
        _sse_unsubscribe(q)

    return resp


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

        CREATE TABLE IF NOT EXISTS cat_photos (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            cat_id INTEGER NOT NULL,
            url TEXT NOT NULL,
            sort_order INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL,
            FOREIGN KEY (cat_id) REFERENCES cats (id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS cat_adoptions (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            cat_id INTEGER NOT NULL UNIQUE,
            adopter_token TEXT NOT NULL,
            proof_photo_url TEXT,
            statement TEXT,
            adopted_at TEXT NOT NULL,
            delete_after TEXT,
            FOREIGN KEY (cat_id) REFERENCES cats (id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS cat_comments (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            cat_id INTEGER NOT NULL,
            author_token TEXT NOT NULL,
            body TEXT NOT NULL,
            created_at TEXT NOT NULL,
            FOREIGN KEY (cat_id) REFERENCES cats (id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS reports (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            target_type TEXT NOT NULL,   -- 'post' | 'photo'
            target_id TEXT NOT NULL,     -- cat_id untuk post, photo url untuk photo
            reporter_token TEXT NOT NULL,
            reason TEXT,
            created_at TEXT NOT NULL,
            UNIQUE (target_type, target_id, reporter_token)
        );

        CREATE TABLE IF NOT EXISTS report_schedules (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            target_type TEXT NOT NULL,
            target_id TEXT NOT NULL,
            delete_after TEXT NOT NULL,
            UNIQUE (target_type, target_id)
        );
        """
    )
    # Migrate existing DB: add columns/tables that may not exist yet
    try:
        conn.execute("ALTER TABLE cat_adoptions ADD COLUMN statement TEXT")
        conn.commit()
    except Exception:
        pass  # column already exists
    # Ensure report tables exist (safe to run on existing DB)
    conn.executescript("""
        CREATE TABLE IF NOT EXISTS reports (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            target_type TEXT NOT NULL,
            target_id TEXT NOT NULL,
            reporter_token TEXT NOT NULL,
            reason TEXT,
            created_at TEXT NOT NULL,
            UNIQUE (target_type, target_id, reporter_token)
        );
        CREATE TABLE IF NOT EXISTS report_schedules (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            target_type TEXT NOT NULL,
            target_id TEXT NOT NULL,
            delete_after TEXT NOT NULL,
            UNIQUE (target_type, target_id)
        );
    """)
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


def get_photos_for_cat(db, cat_id):
    rows = db.execute(
        "SELECT url FROM cat_photos WHERE cat_id = ? ORDER BY sort_order ASC, id ASC",
        (cat_id,),
    ).fetchall()
    return [r["url"] for r in rows]


def get_adoption_for_cat(db, cat_id):
    row = db.execute(
        "SELECT adopter_token, proof_photo_url, statement, adopted_at, delete_after FROM cat_adoptions WHERE cat_id = ?",
        (cat_id,),
    ).fetchone()
    if row is None:
        return None
    return {
        "adopter_token": row["adopter_token"],
        "proof_photo_url": row["proof_photo_url"],
        "statement": row["statement"] or "",
        "adopted_at": row["adopted_at"],
        "delete_after": row["delete_after"],
    }


def cat_row_to_dict(row, tags, photos=None, adoption=None):
    photo_list = photos if photos is not None else []
    if not photo_list and row["photo_url"]:
        photo_list = [row["photo_url"]]
    if not photo_list:
        photo_list = ["/static/img/default-cat.svg"]
    return {
        "id": row["id"],
        "last_seen_latitude": row["last_seen_latitude"],
        "last_seen_longitude": row["last_seen_longitude"],
        "photo_url": photo_list[0],
        "photos":    photo_list,
        "status": row["status"],
        "description": row["description"] or "",
        "roaming_radius": row["roaming_radius"],
        "creator_token": row["creator_token"],
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
        "tags": tags,
        "adoption": adoption,
    }


def get_tags_for_cat(db, cat_id):
    rows = db.execute(
        "SELECT tag, votes FROM cat_tags WHERE cat_id = ? ORDER BY votes DESC, tag ASC",
        (cat_id,),
    ).fetchall()
    return [{"tag": r["tag"], "votes": r["votes"]} for r in rows]


def get_comments_for_cat(db, cat_id):
    rows = db.execute(
        "SELECT id, author_token, body, created_at FROM cat_comments WHERE cat_id = ? ORDER BY created_at ASC",
        (cat_id,),
    ).fetchall()
    return [
        {
            "id": r["id"],
            "author_token": r["author_token"],
            "body": r["body"],
            "created_at": r["created_at"],
        }
        for r in rows
    ]


def get_report_counts(db, cat_id):
    """Return report vote counts for a post and its photos."""
    post_row = db.execute(
        "SELECT COUNT(*) as cnt FROM reports WHERE target_type='post' AND target_id=?",
        (str(cat_id),),
    ).fetchone()
    photo_rows = db.execute(
        """SELECT target_id, COUNT(*) as cnt FROM reports
           WHERE target_type='photo' AND target_id IN (
               SELECT url FROM cat_photos WHERE cat_id=?
           )
           GROUP BY target_id""",
        (cat_id,),
    ).fetchall()
    return {
        "post_reports": post_row["cnt"] if post_row else 0,
        "photo_reports": {r["target_id"]: r["cnt"] for r in photo_rows},
    }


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
    cats = [cat_row_to_dict(r, get_tags_for_cat(db, r["id"]), get_photos_for_cat(db, r["id"]), get_adoption_for_cat(db, r["id"])) for r in rows]
    return jsonify(cats)


@app.route("/api/cats/<int:cat_id>", methods=["GET"])
def get_cat(cat_id):
    db = get_db()
    row = db.execute("SELECT * FROM cats WHERE id = ?", (cat_id,)).fetchone()
    if row is None:
        return jsonify({"error": "Cat not found"}), 404
    return jsonify(cat_row_to_dict(row, get_tags_for_cat(db, cat_id), get_photos_for_cat(db, cat_id), get_adoption_for_cat(db, cat_id)))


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

    # Collect all uploaded photos (field name "photos" multi-file, fallback "photo")
    uploaded_files = request.files.getlist("photos") or request.files.getlist("photo")
    photo_urls = []
    for f in uploaded_files:
        try:
            url = save_uploaded_photo(f)
            if url:
                photo_urls.append(url)
        except ValueError as exc:
            return jsonify({"error": str(exc)}), 400

    # Legacy single photo_url column stores first photo
    primary_url = photo_urls[0] if photo_urls else None

    ts = now_iso()
    db = get_db()
    cur = db.execute(
        """
        INSERT INTO cats (last_seen_latitude, last_seen_longitude, photo_url, status,
                           description, roaming_radius, creator_token, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (lat, lng, primary_url, status, description, radius, creator_token, ts, ts),
    )
    cat_id = cur.lastrowid

    for i, url in enumerate(photo_urls):
        db.execute(
            "INSERT INTO cat_photos (cat_id, url, sort_order, created_at) VALUES (?, ?, ?, ?)",
            (cat_id, url, i, ts),
        )

    db.commit()
    row = db.execute("SELECT * FROM cats WHERE id = ?", (cat_id,)).fetchone()
    cat_data = cat_row_to_dict(row, [], photo_urls if photo_urls else ["/static/img/default-cat.svg"])
    broadcast("cat_created", cat_data)
    return jsonify(cat_data), 201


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
    if request.files:
        new_files = request.files.getlist("photos") or request.files.getlist("photo")
        if new_files and new_files[0].filename:
            new_urls = []
            for f in new_files:
                try:
                    url = save_uploaded_photo(f)
                    if url:
                        new_urls.append(url)
                except ValueError as exc:
                    return jsonify({"error": str(exc)}), 400
            if new_urls:
                # Replace all photos
                db.execute("DELETE FROM cat_photos WHERE cat_id = ?", (cat_id,))
                ts_now = now_iso()
                for i, url in enumerate(new_urls):
                    db.execute(
                        "INSERT INTO cat_photos (cat_id, url, sort_order, created_at) VALUES (?, ?, ?, ?)",
                        (cat_id, url, i, ts_now),
                    )
                photo_url = new_urls[0]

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
    cat_data = cat_row_to_dict(row, get_tags_for_cat(db, cat_id), get_photos_for_cat(db, cat_id), get_adoption_for_cat(db, cat_id))
    broadcast("cat_updated", cat_data)
    return jsonify(cat_data)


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
    broadcast("cat_deleted", {"id": cat_id})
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
    cat_data = cat_row_to_dict(row, get_tags_for_cat(db, cat_id), get_photos_for_cat(db, cat_id), get_adoption_for_cat(db, cat_id))
    broadcast("cat_updated", cat_data)
    return jsonify(cat_data)


# ---------------------------------------------------------------------------
# API: add extra photos to an existing cat (any visitor can contribute)
# ---------------------------------------------------------------------------
@app.route("/api/cats/<int:cat_id>/photos", methods=["POST"])
def add_photos(cat_id):
    db = get_db()
    row = _load_cat_or_404(db, cat_id)
    if row is None:
        return jsonify({"error": "Cat not found"}), 404

    new_files = request.files.getlist("photos") or request.files.getlist("photo")
    if not new_files or not new_files[0].filename:
        return jsonify({"error": "No photos provided"}), 400

    current_count = db.execute(
        "SELECT COUNT(*) FROM cat_photos WHERE cat_id = ?", (cat_id,)
    ).fetchone()[0]
    MAX_PHOTOS = 8

    added = []
    ts = now_iso()
    for f in new_files:
        if current_count + len(added) >= MAX_PHOTOS:
            break
        try:
            url = save_uploaded_photo(f)
            if url:
                db.execute(
                    "INSERT INTO cat_photos (cat_id, url, sort_order, created_at) VALUES (?, ?, ?, ?)",
                    (cat_id, url, current_count + len(added), ts),
                )
                added.append(url)
        except ValueError as exc:
            return jsonify({"error": str(exc)}), 400

    if not added:
        return jsonify({"error": "No valid photos were saved"}), 400

    # Update primary photo_url if cat had none
    if not row["photo_url"]:
        db.execute("UPDATE cats SET photo_url = ?, updated_at = ? WHERE id = ?",
                   (added[0], ts, cat_id))

    db.commit()
    photos = get_photos_for_cat(db, cat_id)
    broadcast("cat_photos_updated", {"id": cat_id, "photos": photos})
    return jsonify({"photos": photos}), 201


# ---------------------------------------------------------------------------
# API: adopt a cat (open to any visitor — requires proof photo)
# ---------------------------------------------------------------------------
@app.route("/api/cats/<int:cat_id>/adopt", methods=["POST"])
def adopt_cat(cat_id):
    db = get_db()
    row = _load_cat_or_404(db, cat_id)
    if row is None:
        return jsonify({"error": "Cat not found"}), 404
    if row["status"] not in ("Stray", "Urgent"):
        return jsonify({"error": "Only Stray or Urgent cats can be adopted"}), 400

    adopter_token = (request.form.get("adopter_token") or "").strip()
    if not adopter_token or len(adopter_token) < 8:
        return jsonify({"error": "Missing or invalid adopter_token"}), 400

    statement = (request.form.get("statement") or "").strip()[:300]

    # Require at least one proof photo
    proof_files = request.files.getlist("proof_photos") or request.files.getlist("proof_photo")
    if not proof_files or not proof_files[0].filename:
        return jsonify({"error": "A proof photo is required to adopt"}), 400

    try:
        proof_url = save_uploaded_photo(proof_files[0])
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400

    ts = now_iso()
    db.execute(
        "UPDATE cats SET status = 'Adopted', updated_at = ? WHERE id = ?",
        (ts, cat_id),
    )
    db.execute(
        """INSERT OR REPLACE INTO cat_adoptions
           (cat_id, adopter_token, proof_photo_url, statement, adopted_at, delete_after)
           VALUES (?, ?, ?, ?, ?, NULL)""",
        (cat_id, adopter_token, proof_url, statement or None, ts),
    )
    db.commit()
    row = db.execute("SELECT * FROM cats WHERE id = ?", (cat_id,)).fetchone()
    cat_data = cat_row_to_dict(row, get_tags_for_cat(db, cat_id), get_photos_for_cat(db, cat_id), get_adoption_for_cat(db, cat_id))
    broadcast("cat_updated", cat_data)
    return jsonify(cat_data), 200


@app.route("/api/cats/<int:cat_id>/adopt/schedule_delete", methods=["POST"])
def schedule_adopt_delete(cat_id):
    """Adopter requests that the post be deleted 24 h from now."""
    db = get_db()
    adoption = db.execute(
        "SELECT adopter_token FROM cat_adoptions WHERE cat_id = ?", (cat_id,)
    ).fetchone()
    if adoption is None:
        return jsonify({"error": "No adoption record found"}), 404

    adopter_token = (request.get_json(silent=True) or {}).get("adopter_token", "").strip()
    if adopter_token != adoption["adopter_token"]:
        return jsonify({"error": "Forbidden: adopter token mismatch"}), 403

    from datetime import timedelta
    delete_after = (datetime.now(timezone.utc) + timedelta(hours=24)).isoformat()
    db.execute(
        "UPDATE cat_adoptions SET delete_after = ? WHERE cat_id = ?",
        (delete_after, cat_id),
    )
    db.commit()
    return jsonify({"success": True, "delete_after": delete_after})


# ---------------------------------------------------------------------------
# Background thread: auto-delete posts scheduled for deletion
# ---------------------------------------------------------------------------
def _auto_delete_loop():
    import time
    while True:
        time.sleep(60)  # check every minute
        try:
            conn = sqlite3.connect(DATABASE)
            conn.row_factory = sqlite3.Row
            conn.execute("PRAGMA foreign_keys = ON")
            now = datetime.now(timezone.utc).isoformat()

            # 1) Adoption-scheduled deletes
            due = conn.execute(
                "SELECT cat_id FROM cat_adoptions WHERE delete_after IS NOT NULL AND delete_after <= ?",
                (now,),
            ).fetchall()
            for r in due:
                cat_id = r["cat_id"]
                conn.execute("DELETE FROM cats WHERE id = ?", (cat_id,))
                conn.commit()
                broadcast("cat_deleted", {"id": cat_id})

            # 2) Report-vote-scheduled deletes
            due_reports = conn.execute(
                "SELECT target_type, target_id FROM report_schedules WHERE delete_after <= ?",
                (now,),
            ).fetchall()
            for r in due_reports:
                ttype = r["target_type"]
                tid   = r["target_id"]
                if ttype == "post":
                    cat_id = int(tid)
                    conn.execute("DELETE FROM cats WHERE id = ?", (cat_id,))
                    conn.commit()
                    broadcast("cat_deleted", {"id": cat_id})
                elif ttype == "photo":
                    # Remove this specific photo from cat_photos
                    photo_row = conn.execute(
                        "SELECT cat_id FROM cat_photos WHERE url = ?", (tid,)
                    ).fetchone()
                    if photo_row:
                        cat_id = photo_row["cat_id"]
                        conn.execute("DELETE FROM cat_photos WHERE url = ?", (tid,))
                        # If that was the primary photo, promote next one
                        next_photo = conn.execute(
                            "SELECT url FROM cat_photos WHERE cat_id = ? ORDER BY sort_order ASC, id ASC LIMIT 1",
                            (cat_id,),
                        ).fetchone()
                        new_primary = next_photo["url"] if next_photo else None
                        conn.execute(
                            "UPDATE cats SET photo_url = ?, updated_at = ? WHERE id = ?",
                            (new_primary, now, cat_id),
                        )
                        conn.commit()
                        # Build updated photos list and broadcast
                        photos = [
                            row["url"] for row in conn.execute(
                                "SELECT url FROM cat_photos WHERE cat_id = ? ORDER BY sort_order ASC, id ASC",
                                (cat_id,),
                            ).fetchall()
                        ]
                        broadcast("cat_photos_updated", {"id": cat_id, "photos": photos})
                # Clean up schedule entry
                conn.execute(
                    "DELETE FROM report_schedules WHERE target_type=? AND target_id=?",
                    (ttype, tid),
                )
                # Clean up votes for this target
                conn.execute(
                    "DELETE FROM reports WHERE target_type=? AND target_id=?",
                    (ttype, tid),
                )
                conn.commit()

            conn.close()
        except Exception:
            pass


_auto_delete_thread = threading.Thread(target=_auto_delete_loop, daemon=True)
_auto_delete_thread.start()


# ---------------------------------------------------------------------------
# API: community comments (open to any anonymous visitor)
# ---------------------------------------------------------------------------
@app.route("/api/cats/<int:cat_id>/comments", methods=["GET"])
def list_comments(cat_id):
    db = get_db()
    if _load_cat_or_404(db, cat_id) is None:
        return jsonify({"error": "Cat not found"}), 404
    return jsonify(get_comments_for_cat(db, cat_id))


@app.route("/api/cats/<int:cat_id>/comments", methods=["POST"])
def add_comment(cat_id):
    db = get_db()
    if _load_cat_or_404(db, cat_id) is None:
        return jsonify({"error": "Cat not found"}), 404

    data = request.get_json(silent=True) or request.form
    author_token = (data.get("author_token") or "").strip()
    if not author_token or len(author_token) < 8:
        return jsonify({"error": "Missing or invalid author_token"}), 400

    body = (data.get("body") or "").strip()[:500]
    if not body:
        return jsonify({"error": "Comment body is required"}), 400

    ts = now_iso()
    cur = db.execute(
        "INSERT INTO cat_comments (cat_id, author_token, body, created_at) VALUES (?, ?, ?, ?)",
        (cat_id, author_token, body, ts),
    )
    db.commit()
    comment = {
        "id": cur.lastrowid,
        "author_token": author_token,
        "body": body,
        "created_at": ts,
    }
    broadcast("cat_comment", {"cat_id": cat_id, "comment": comment})
    return jsonify(comment), 201


@app.route("/api/cats/<int:cat_id>/comments/<int:comment_id>", methods=["DELETE"])
def delete_comment(cat_id, comment_id):
    db = get_db()
    row = db.execute(
        "SELECT author_token FROM cat_comments WHERE id = ? AND cat_id = ?",
        (comment_id, cat_id),
    ).fetchone()
    if row is None:
        return jsonify({"error": "Comment not found"}), 404

    author_token = ""
    if request.is_json:
        author_token = (request.get_json(silent=True) or {}).get("author_token", "")
    else:
        author_token = request.form.get("author_token") or request.args.get("author_token", "")
    author_token = (author_token or "").strip()

    if author_token != row["author_token"]:
        return jsonify({"error": "Forbidden: author token mismatch"}), 403

    db.execute("DELETE FROM cat_comments WHERE id = ?", (comment_id,))
    db.commit()
    broadcast("cat_comment_deleted", {"cat_id": cat_id, "comment_id": comment_id})
    return jsonify({"success": True})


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
    tags = get_tags_for_cat(db, cat_id)
    broadcast("cat_tags", {"id": cat_id, "tags": tags})
    return jsonify({"tags": tags}), 201


# ---------------------------------------------------------------------------
# API: report / flag system (vote-based, >1 unique voter → schedule deletion)
# ---------------------------------------------------------------------------
REPORT_THRESHOLD  = 2          # jumlah unique reporter yang dibutuhkan
REPORT_DELETE_HRS = 2          # jam sebelum dihapus setelah threshold tercapai

REPORT_REASONS = {
    "spam",
    "fake",
    "inappropriate",
    "wrong_location",
    "other",
}


@app.route("/api/cats/<int:cat_id>/report", methods=["POST"])
def report_post(cat_id):
    """Report seluruh postingan."""
    db = get_db()
    if _load_cat_or_404(db, cat_id) is None:
        return jsonify({"error": "Cat not found"}), 404

    data = request.get_json(silent=True) or request.form
    reporter_token = (data.get("reporter_token") or "").strip()
    if not reporter_token or len(reporter_token) < 8:
        return jsonify({"error": "Missing or invalid reporter_token"}), 400

    reason = (data.get("reason") or "other").strip().lower()
    if reason not in REPORT_REASONS:
        reason = "other"

    ts = now_iso()
    try:
        db.execute(
            """INSERT INTO reports (target_type, target_id, reporter_token, reason, created_at)
               VALUES ('post', ?, ?, ?, ?)""",
            (str(cat_id), reporter_token, reason, ts),
        )
        db.commit()
    except sqlite3.IntegrityError:
        return jsonify({"error": "You have already reported this post"}), 409

    vote_count = db.execute(
        "SELECT COUNT(*) FROM reports WHERE target_type='post' AND target_id=?",
        (str(cat_id),),
    ).fetchone()[0]

    scheduled = False
    if vote_count >= REPORT_THRESHOLD:
        from datetime import timedelta
        delete_after = (datetime.now(timezone.utc) + timedelta(hours=REPORT_DELETE_HRS)).isoformat()
        db.execute(
            """INSERT OR IGNORE INTO report_schedules (target_type, target_id, delete_after)
               VALUES ('post', ?, ?)""",
            (str(cat_id), delete_after),
        )
        db.commit()
        scheduled = True
        broadcast("post_reported", {"cat_id": cat_id, "votes": vote_count, "scheduled": True})

    return jsonify({"votes": vote_count, "scheduled": scheduled}), 201


@app.route("/api/cats/<int:cat_id>/report/photo", methods=["POST"])
def report_photo(cat_id):
    """Report satu foto spesifik pada sebuah postingan."""
    db = get_db()
    if _load_cat_or_404(db, cat_id) is None:
        return jsonify({"error": "Cat not found"}), 404

    data = request.get_json(silent=True) or request.form
    reporter_token = (data.get("reporter_token") or "").strip()
    if not reporter_token or len(reporter_token) < 8:
        return jsonify({"error": "Missing or invalid reporter_token"}), 400

    photo_url = (data.get("photo_url") or "").strip()
    if not photo_url:
        return jsonify({"error": "photo_url is required"}), 400

    # Verify photo belongs to this cat
    exists = db.execute(
        "SELECT id FROM cat_photos WHERE cat_id = ? AND url = ?", (cat_id, photo_url)
    ).fetchone()
    if not exists:
        return jsonify({"error": "Photo not found on this cat"}), 404

    reason = ((data.get("reason") or "other")).strip().lower()
    if reason not in REPORT_REASONS:
        reason = "other"

    ts = now_iso()
    try:
        db.execute(
            """INSERT INTO reports (target_type, target_id, reporter_token, reason, created_at)
               VALUES ('photo', ?, ?, ?, ?)""",
            (photo_url, reporter_token, reason, ts),
        )
        db.commit()
    except sqlite3.IntegrityError:
        return jsonify({"error": "You have already reported this photo"}), 409

    vote_count = db.execute(
        "SELECT COUNT(*) FROM reports WHERE target_type='photo' AND target_id=?",
        (photo_url,),
    ).fetchone()[0]

    scheduled = False
    if vote_count >= REPORT_THRESHOLD:
        from datetime import timedelta
        delete_after = (datetime.now(timezone.utc) + timedelta(hours=REPORT_DELETE_HRS)).isoformat()
        db.execute(
            """INSERT OR IGNORE INTO report_schedules (target_type, target_id, delete_after)
               VALUES ('photo', ?, ?)""",
            (photo_url, delete_after),
        )
        db.commit()
        scheduled = True
        broadcast("photo_reported", {"cat_id": cat_id, "photo_url": photo_url, "votes": vote_count, "scheduled": True})

    return jsonify({"photo_url": photo_url, "votes": vote_count, "scheduled": scheduled}), 201


@app.route("/api/cats/<int:cat_id>/report/status", methods=["GET"])
def report_status(cat_id):
    """Return report vote counts untuk post dan semua fotonya."""
    db = get_db()
    if _load_cat_or_404(db, cat_id) is None:
        return jsonify({"error": "Cat not found"}), 404

    reporter_token = request.args.get("reporter_token", "").strip()

    counts = get_report_counts(db, cat_id)

    # Check if this token already voted
    my_post_report = False
    my_photo_reports = []
    if reporter_token:
        my_post_report = bool(db.execute(
            "SELECT 1 FROM reports WHERE target_type='post' AND target_id=? AND reporter_token=?",
            (str(cat_id), reporter_token),
        ).fetchone())
        my_photo_reports = [
            r["target_id"] for r in db.execute(
                """SELECT target_id FROM reports
                   WHERE target_type='photo' AND reporter_token=?
                   AND target_id IN (SELECT url FROM cat_photos WHERE cat_id=?)""",
                (reporter_token, cat_id),
            ).fetchall()
        ]

    # Check scheduled deletes
    post_sched = db.execute(
        "SELECT delete_after FROM report_schedules WHERE target_type='post' AND target_id=?",
        (str(cat_id),),
    ).fetchone()

    return jsonify({
        "post_reports": counts["post_reports"],
        "photo_reports": counts["photo_reports"],
        "my_post_report": my_post_report,
        "my_photo_reports": my_photo_reports,
        "post_scheduled_delete": post_sched["delete_after"] if post_sched else None,
        "threshold": REPORT_THRESHOLD,
    })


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
