# KatzeKase 🐾

A community-driven, anonymous cat rescue map. Anyone can report a stray or injured cat by dropping a pin on the map, uploading photos, and tagging their location — no account required. Other users see reports update in real time, can contribute photos, leave comments, and mark a cat as adopted with photographic proof. A community report/flag system prevents trolling.

---

## Table of Contents

1. [What This Is](#1-what-this-is)
2. [Architecture Overview](#2-architecture-overview)
3. [Project Structure](#3-project-structure)
4. [Data Model](#4-data-model)
5. [API Reference](#5-api-reference)
6. [Real-time System (SSE)](#6-real-time-system-sse)
7. [Frontend Architecture](#7-frontend-architecture)
8. [Security Report](#8-security-report)
9. [Setup & Installation](#9-setup--installation)
10. [Configuration Reference](#10-configuration-reference)
11. [Known Limitations & Production Notes](#11-known-limitations--production-notes)
12. [Dependency Notes](#12-dependency-notes)

---

## 1. What This Is

KatzeKase solves a specific coordination problem: when someone spots a stray or injured cat, they have no easy way to alert nearby people who might help. This app lets anyone:

- **Pin a cat** on the map with status (Urgent / Stray / Adopted), description, up to 8 photos, a roaming radius, and hashtags
- **See all active reports** on a live map that updates the instant someone else adds or changes a report
- **Contribute to any report** — add photos, vote on tags, leave comments, or update the last-seen location — without signing in
- **Adopt** a cat by uploading a proof photo and writing an adoption statement, which changes the status and optionally schedules the post for auto-deletion after 24 hours
- **Report/flag** posts or individual photos that are spam, fake, or inappropriate — if more than one unique user flags the same target, it is automatically removed within 2 hours

**Design constraints that shaped every technical decision:**

- No user accounts — anonymous by design, token in `localStorage`
- No JavaScript framework — vanilla JS only
- No WebSockets — SSE is sufficient and simpler
- Single process, single file database — easy to run anywhere Python runs
- All state lives server-side — the client is a thin rendering layer

---

## 2. Architecture Overview

```
┌─────────────────────────────────────────────────────────────────┐
│  Browser (Vanilla JS + Leaflet)                                  │
│                                                                   │
│  ┌──────────┐  ┌───────────┐  ┌─────────┐  ┌────────────────┐  │
│  │  Map     │  │ Bottom    │  │ Report  │  │ Adopt Modal    │  │
│  │  Layer   │  │ Sheet     │  │ Form    │  │ + Lightbox     │  │
│  │ Leaflet  │  │ (detail)  │  │         │  │                │  │
│  └────┬─────┘  └─────┬─────┘  └────┬────┘  └───────┬────────┘  │
│       │              │              │                │            │
│       └──────────────┴──────────────┴────────────────┘           │
│                         main.js (single file, ~2100 lines)       │
│                         REST calls + SSE listener                 │
└───────────────────────────────┬─────────────────────────────────┘
                                 │ HTTP / SSE (long-lived GET)
┌───────────────────────────────▼─────────────────────────────────┐
│  Flask Application  (app.py)                                      │
│                                                                   │
│  ┌─────────────┐  ┌──────────────┐  ┌──────────────────────┐   │
│  │  REST API   │  │  SSE Stream  │  │  Background Thread   │   │
│  │  /api/cats  │  │  /api/stream │  │  (auto-delete loop)  │   │
│  │  /api/...   │  │              │  │  checks every 60s    │   │
│  └──────┬──────┘  └──────┬───────┘  └──────────────────────┘   │
│         │ broadcast()     │                                       │
│         └────────────────►│                                       │
│                           │  pushes to all connected queues       │
└───────────────────────────┬─────────────────────────────────────┘
                            │
┌───────────────────────────▼─────────────────────────────────────┐
│  SQLite  (meowp.db)                                               │
│  cats · cat_tags · cat_photos · cat_adoptions                    │
│  cat_comments · reports · report_schedules                       │
└─────────────────────────────────────────────────────────────────┘
```

### Request / Response cycle

1. Browser loads `/` → Flask renders `templates/index.html` via Jinja2 (single page)
2. `main.js` calls `GET /api/cats` on load → renders all markers onto the Leaflet map
3. `main.js` opens a persistent `GET /api/stream` (SSE) connection
4. Every write API call (`POST`, `PUT`, `DELETE`) ends with `broadcast(event, data)` which pushes the change to all SSE listeners including the originating client
5. The originating client skips its own SSE echo using `_locallyRendered` (a `Set` of IDs it already rendered locally) to prevent duplicate markers

### SSE Implementation Detail

Each connected browser holds one `queue.Queue` (maxsize 20). The `broadcast()` function iterates all queues under a `threading.Lock`, uses `put_nowait()` to avoid blocking, and removes any full queues (slow/disconnected clients). A keepalive comment (`": keepalive\n\n"`) is sent every 25 seconds to prevent proxy/browser timeouts.

---

## 3. Project Structure

```
KatzeKase/
│
├── app.py                   # Entire Flask backend — API, DB, SSE, file uploads
├── requirements.txt         # Python deps: Flask 3.0.3, Werkzeug 3.0.3
├── README.md
├── .gitignore
│
├── templates/
│   └── index.html           # Single HTML page — Jinja2 template
│                            # Loads CSS/JS via url_for('static', ...)
│
└── static/
    ├── css/
    │   └── style.css        # All styles — mobile-first, no framework
    │                        # ~700 lines, BEM-ish class names
    │
    ├── js/
    │   └── main.js          # All frontend logic — ~2100 lines, one IIFE
    │                        # Sections: map, cluster, filters, SSE,
    │                        #           bottom sheet, lightbox, forms,
    │                        #           location picker, search/geocode,
    │                        #           adopt modal, nearby panel,
    │                        #           comments, report/flag system
    │
    ├── img/
    │   └── default-cat.svg  # Fallback marker when no photo uploaded
    │
    └── uploads/             # Runtime photo storage — gitignored
        └── .gitkeep         # Keeps folder tracked in git when empty
```

**Why one file each?**
The project is intentionally monolithic at the file level. There is no build step, no bundler, no transpiler. Anyone with Python installed can clone and run it in under 60 seconds. Adding a build pipeline would break this constraint.

---

## 4. Data Model

All timestamps are ISO 8601 UTC strings (`datetime.now(timezone.utc).isoformat()`).

```sql
-- Every cat report. One row = one pin on the map.
CREATE TABLE cats (
    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
    last_seen_latitude  REAL    NOT NULL,               -- validated: -90..90
    last_seen_longitude REAL    NOT NULL,               -- validated: -180..180
    photo_url           TEXT,                           -- legacy: first photo URL
    status              TEXT    NOT NULL DEFAULT 'Stray', -- Urgent | Stray | Adopted
    description         TEXT,                           -- max 600 chars, server-enforced
    roaming_radius      REAL    NOT NULL DEFAULT 0.5,  -- km, validated: 0.1..20
    creator_token       TEXT    NOT NULL,               -- anonymous browser token
    created_at          TEXT    NOT NULL,
    updated_at          TEXT    NOT NULL
);

-- Hashtag system. tag is unique per cat; adding an existing tag increments votes.
CREATE TABLE cat_tags (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    cat_id     INTEGER NOT NULL REFERENCES cats(id) ON DELETE CASCADE,
    tag        TEXT    NOT NULL,                        -- normalized, always starts with #
    votes      INTEGER NOT NULL DEFAULT 1,
    created_at TEXT    NOT NULL,
    UNIQUE (cat_id, tag)
);

-- Multi-photo gallery. Separate from cats.photo_url (legacy single-photo column).
CREATE TABLE cat_photos (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    cat_id     INTEGER NOT NULL REFERENCES cats(id) ON DELETE CASCADE,
    url        TEXT    NOT NULL,                        -- relative: /static/uploads/<uuid>.<ext>
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TEXT    NOT NULL
);

-- Written when a cat is adopted. UNIQUE on cat_id — one adoption record per cat.
CREATE TABLE cat_adoptions (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    cat_id           INTEGER NOT NULL UNIQUE REFERENCES cats(id) ON DELETE CASCADE,
    adopter_token    TEXT    NOT NULL,
    proof_photo_url  TEXT,
    statement        TEXT,                           -- optional adopter message, max 300 chars
    adopted_at       TEXT    NOT NULL,
    delete_after     TEXT    -- NULL = keep; ISO timestamp = auto-delete after this time
);

-- Community comments on a cat post. Any visitor can comment.
CREATE TABLE cat_comments (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    cat_id       INTEGER NOT NULL REFERENCES cats(id) ON DELETE CASCADE,
    author_token TEXT    NOT NULL,
    body         TEXT    NOT NULL,                   -- max 500 chars
    created_at   TEXT    NOT NULL
);

-- Individual report votes. One token can only vote once per target (UNIQUE constraint).
CREATE TABLE reports (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    target_type    TEXT    NOT NULL,                 -- 'post' | 'photo'
    target_id      TEXT    NOT NULL,                 -- cat_id (post) or photo URL (photo)
    reporter_token TEXT    NOT NULL,
    reason         TEXT,                             -- spam | fake | inappropriate | wrong_location | other
    created_at     TEXT    NOT NULL,
    UNIQUE (target_type, target_id, reporter_token)
);

-- Scheduled deletions triggered by report vote threshold.
CREATE TABLE report_schedules (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    target_type TEXT    NOT NULL,
    target_id   TEXT    NOT NULL,
    delete_after TEXT   NOT NULL,
    UNIQUE (target_type, target_id)
);
```

### Relationships

```
cats ──< cat_tags       (1 cat : many tags)
cats ──< cat_photos     (1 cat : many photos, max 8 enforced in API)
cats ──| cat_adoptions  (1 cat : 0 or 1 adoption record)
cats ──< cat_comments   (1 cat : many comments)
cats ──< reports        (indirectly — reports target cat_id or photo URL)
```

### Photo storage strategy

Photos are stored as files in `static/uploads/` with UUID-based filenames (`uuid4().hex + original_extension`). The `cat_photos` table holds the public URL path. The legacy `cats.photo_url` column holds the first photo for backward compatibility with marker icon rendering.

---

## 5. API Reference

All endpoints return `application/json`. Errors always return `{ "error": "description" }`.

### Authentication

There is no authentication in the traditional sense. Write operations require the caller to send the same `creator_token` (or `adopter_token`) that was stored when the resource was created. The server does a string comparison. Tokens are generated in the browser (`crypto.randomUUID()` with `localStorage` persistence) and are never sent over any mechanism that would expose them to other users.

### Cats

#### `GET /api/cats`
Returns all cat reports, newest first.

**Response** `200 OK`
```json
[
  {
    "id": 1,
    "last_seen_latitude": -7.9666,
    "last_seen_longitude": 112.6326,
    "photo_url": "/static/uploads/abc.jpg",
    "photos": ["/static/uploads/abc.jpg", "/static/uploads/def.jpg"],
    "status": "Stray",
    "description": "Orange tabby near the market",
    "roaming_radius": 0.5,
    "creator_token": "tok_abc123",
    "created_at": "2025-01-01T00:00:00+00:00",
    "updated_at": "2025-01-01T00:00:00+00:00",
    "tags": [{ "tag": "#OrangeCat", "votes": 3 }],
    "adoption": null
  }
]
```

#### `GET /api/cats/:id`
Single cat report. Returns `404` if not found.

#### `POST /api/cats`
Create a new report. Accepts `multipart/form-data`.

| Field | Type | Required | Validation |
|---|---|---|---|
| `creator_token` | string | ✅ | min length 8 |
| `last_seen_latitude` | float | ✅ | -90 to 90 |
| `last_seen_longitude` | float | ✅ | -180 to 180 |
| `status` | string | — | `Urgent\|Stray\|Adopted`, default `Stray` |
| `description` | string | — | max 600 chars |
| `roaming_radius` | float | — | 0.1 to 20, default 0.5 |
| `photos` | file(s) | — | png/jpg/jpeg/gif/webp, compressed client-side to ≤1.5 MB each before upload, max 8 files |

**Response** `201 Created` — full cat object.

#### `PUT /api/cats/:id`
Update an existing report. Requires `creator_token` matching the stored value.
Same fields as POST. If new photos are provided, all existing photos are replaced.
**Response** `200 OK` — updated cat object.

#### `DELETE /api/cats/:id`
Delete a report. Requires `creator_token`.
Send as JSON body: `{ "creator_token": "tok_..." }`
**Response** `200 OK` — `{ "success": true }`

### Location

#### `POST /api/cats/:id/location`
Update last-seen coordinates. Open to all — no token required.

```json
{ "last_seen_latitude": -7.9666, "last_seen_longitude": 112.6326 }
```

**Response** `200 OK` — updated cat object.

### Photos

#### `POST /api/cats/:id/photos`
Add community photos to an existing report. No token required. Hard limit of 8 total photos per cat enforced server-side.

| Field | Type | Notes |
|---|---|---|
| `photos` | file(s) | Same type/size rules as create |

**Response** `201 Created` — `{ "photos": ["/static/uploads/..."] }`

### Tags

#### `POST /api/cats/:id/tags`
Add a hashtag or increment its vote count if it already exists (case-insensitive match).

```json
{ "tag": "#OrangeCat" }
```

Tag is normalized: whitespace stripped, non-alphanumeric characters removed, `#` prepended if absent, truncated to 40 characters.

**Response** `201 Created` — `{ "tags": [{ "tag": "#OrangeCat", "votes": 1 }] }`

### Adoption

#### `POST /api/cats/:id/adopt`
Adopt a Stray or Urgent cat. Requires a proof photo. Changes cat status to `Adopted`.

| Field | Type | Required | Notes |
|---|---|---|---|
| `adopter_token` | string | ✅ | min length 8 |
| `proof_photo` | file | ✅ | one photo |
| `statement` | string | — | optional adopter message, max 300 chars |

**Response** `200 OK` — updated cat object including `adoption` field with `statement`.
**Response** `400` — if cat is already Adopted.

#### `POST /api/cats/:id/adopt/schedule_delete`
Schedule the post for deletion 24 hours from now.

```json
{ "adopter_token": "tok_..." }
```

**Response** `200 OK` — `{ "success": true, "delete_after": "2025-01-02T00:00:00+00:00" }`

### Comments

#### `GET /api/cats/:id/comments`
Returns all comments for a cat, oldest first.

**Response** `200 OK`
```json
[
  {
    "id": 1,
    "author_token": "tok_abc123",
    "body": "I saw this cat near the park entrance yesterday!",
    "created_at": "2025-01-01T10:00:00+00:00"
  }
]
```

#### `POST /api/cats/:id/comments`
Add a comment. Any visitor can comment — no token ownership check, but `author_token` is stored to allow the author to delete it later.

```json
{ "author_token": "tok_abc123", "body": "Still there this morning." }
```

**Response** `201 Created` — the created comment object.

#### `DELETE /api/cats/:id/comments/:comment_id`
Delete a comment. Requires `author_token` matching the stored value.

```json
{ "author_token": "tok_abc123" }
```

**Response** `200 OK` — `{ "success": true }`

---

### Reports / Flags

The report system uses vote counting. Each unique `reporter_token` can vote once per target. When a target accumulates **≥ 2 unique votes**, a deletion is scheduled for 2 hours later.

#### `POST /api/cats/:id/report`
Report an entire post.

```json
{ "reporter_token": "tok_abc123", "reason": "spam" }
```

Valid reasons: `spam`, `fake`, `inappropriate`, `wrong_location`, `other`.

**Response** `201 Created`
```json
{ "votes": 2, "scheduled": true }
```

**Response** `409 Conflict` — if this token already reported this post.

#### `POST /api/cats/:id/report/photo`
Report a specific photo on a post.

```json
{ "reporter_token": "tok_abc123", "photo_url": "/static/uploads/abc.jpg", "reason": "inappropriate" }
```

**Response** `201 Created`
```json
{ "photo_url": "/static/uploads/abc.jpg", "votes": 2, "scheduled": true }
```

#### `GET /api/cats/:id/report/status?reporter_token=tok_...`
Get current report vote counts and whether the requesting token has already voted.

**Response** `200 OK`
```json
{
  "post_reports": 1,
  "photo_reports": { "/static/uploads/abc.jpg": 1 },
  "my_post_report": false,
  "my_photo_reports": [],
  "post_scheduled_delete": null,
  "threshold": 2
}
```

---

### Real-time Stream

#### `GET /api/stream`
SSE endpoint. Connect once; receive all future events. The connection is kept alive by a comment (`": keepalive"`) every 25 seconds.

---

## 6. Real-time System (SSE)

### Why SSE instead of WebSocket?

KatzeKase only needs **server-to-client** push. WebSockets are bidirectional, which adds complexity. SSE is a standard HTTP response that works through most proxies and requires no special server-side library.

### Event Reference

| Event | When fired | Payload |
|---|---|---|
| `cat_created` | New report submitted | Full cat object |
| `cat_updated` | Edit, location update, adoption | Full cat object |
| `cat_deleted` | Manual delete or scheduled auto-delete | `{ "id": number }` |
| `cat_tags` | Tag added/upvoted | `{ "id": number, "tags": [] }` |
| `cat_photos_updated` | Community photo added | `{ "id": number, "photos": [] }` |
| `cat_comment` | New comment posted | `{ "cat_id": number, "comment": {...} }` |
| `cat_comment_deleted` | Comment deleted | `{ "cat_id": number, "comment_id": number }` |
| `post_reported` | A post reaches report threshold | `{ "cat_id": number, "votes": number, "scheduled": true }` |
| `photo_reported` | A photo reaches report threshold | `{ "cat_id": number, "photo_url": string, "votes": number, "scheduled": true }` |

### Duplicate prevention

When a user submits a new report, `main.js` immediately renders the marker locally and stores the new cat's ID in `_locallyRendered` (a `Set`). When the SSE `cat_created` event arrives for that same ID, the handler checks the set and skips re-rendering, then removes the ID from the set. All other clients (who did not submit the report) do not have that ID in their set, so they render normally.

---

## 7. Frontend Architecture

`main.js` is a single IIFE (~1700 lines). It is not modular by file, but is divided into clearly labeled sections with comment banners.

### Execution order on page load

```
1. getClientToken()         — read or generate anonymous token from localStorage
2. map = L.map(...)         — initialize Leaflet map at DEFAULT_CENTER
3. clusterGroup             — create Leaflet.markercluster layer
4. loadCats()               — GET /api/cats, renderCat() for each, applyFilters()
5. connectSSE()             — open /api/stream, attach event listeners
6. locateUser()             — background GPS request (non-blocking)
   └─ if granted → renderNearbyList(), checkNearbyAlert()
```

### Key state variables

| Variable | Type | Purpose |
|---|---|---|
| `catsById` | `Map<id, cat>` | Single source of truth for all cat data |
| `markerLayers` | `Map<id, L.Marker>` | Leaflet markers, keyed by cat ID |
| `circleLayers` | `Map<id, L.Circle>` | Radius circles, keyed by cat ID |
| `activeCatId` | `number\|null` | ID of cat currently shown in bottom sheet |
| `_pickingTargetCatId` | `number\|null` | Snapshot of activeCatId before closeSheet() nulls it (fixes update-location bug) |
| `_locallyRendered` | `Set<id>` | IDs rendered locally to skip SSE echo |
| `userLatLng` | `[lat, lng]\|null` | User's GPS coords after permission granted |
| `locationGranted` | `boolean` | Whether GPS permission was granted |
| `pickingMode` | `"new"\|"edit"\|"update"\|null` | Current location picker state |
| `pendingTags` | `string[]` | Tags entered in report form, posted after cat is created |
| `_selectedFiles` | `File[]` | Accumulated photo files for multi-upload (already compressed) |
| `_adoptCompressedFile` | `File\|null` | Compressed proof photo for adoption, set on file pick |

### Location picker design

The original Web A implementation required clicking the map to set a location. The current implementation uses a **pin-at-center** pattern (Google Maps style):

1. `startPicking(mode, bannerText)` closes modals, adds `map-picking` CSS class, shows an overlay with a pin fixed at the center of the viewport
2. The pin is pure CSS — it does not move with the map
3. Coordinates are read from `map.getCenter()` when "Use This Location" is clicked
4. `_pickingTargetCatId` captures `activeCatId` before `closeSheet()` sets it to null, so the update-location flow knows which cat to update

---

## 8. Security Report

### What is protected

| Threat | Mitigation |
|---|---|
| Arbitrary file upload | `werkzeug.utils.secure_filename` + extension allowlist (`png jpg jpeg gif webp`) + 20 MB `MAX_CONTENT_LENGTH` (photos are pre-compressed client-side to ≤1.5 MB before upload) |
| Editing/deleting someone else's report | Server compares `creator_token` from request against stored value on every `PUT` and `DELETE`. Client cannot forge this — it would need the original token |
| Adopting a cat without proof | `proof_photo` field is required server-side; adopting without it returns `400` |
| Cancelling someone else's scheduled delete | `adopter_token` checked against stored value before writing `delete_after` |
| SQL injection | All queries use parameterized statements (`?` placeholders). No string interpolation in SQL |
| XSS | All user-generated content injected into the DOM uses `escapeHtml()` (replaces `& < > " '`). No `innerHTML` with raw user data |
| Filename collision / path traversal | `uuid4().hex` filename, `secure_filename` strips path components |
| Status enum injection | `status` validated against `ALLOWED_STATUSES = {"Urgent", "Stray", "Adopted"}` |
| Coordinate injection | `lat`/`lng` parsed through `parse_float()` with range validation |
| Tag injection | `normalize_tag()` strips all chars except `[\w\s#-]`, max 40 chars |
| Report ballot stuffing | `UNIQUE (target_type, target_id, reporter_token)` DB constraint — one token = one vote per target, enforced at the database level |
| Comment deletion by non-author | `author_token` checked server-side before deleting; returns `403` on mismatch |

### What is NOT protected (by design or limitation)

| Issue | Explanation |
|---|---|
| Anyone can add photos to any report | Open contribution is intentional — the community builds the record |
| Anyone can update the location of any cat | Intentional — if someone sees the cat has moved, they should be able to update it |
| Anyone can comment on any post | Intentional — open community discussion. Authors can delete their own comments |
| `creator_token` stored in `localStorage` | If someone has physical access to a user's browser, they could read the token and edit/delete their reports. This is an accepted tradeoff for the no-account design |
| Report threshold is low (2 votes) | By design for small communities. Raise `REPORT_THRESHOLD` in `app.py` for larger deployments |
| No rate limiting | The Flask dev server has no rate limiting. A bad actor could spam reports or comments. For production, add Nginx rate limiting or a library like `Flask-Limiter` |
| `meowp.db` is world-readable on the filesystem | The database file contains all tokens. On a shared server, set file permissions appropriately (`chmod 600 meowp.db`) |
| `static/uploads/` is publicly accessible | Any file in this directory is served directly. Uploads are validated but the directory listing should be disabled in production (Nginx: `autoindex off`) |
| No CSRF protection | The API is called via `fetch()` with `FormData` or JSON. CSRF is less of a concern for APIs consumed by JS, but a hardened deployment should add `SameSite=Strict` cookies or a CSRF token if sessions are ever added |
| Debug mode enabled | `app.run(debug=True)` in `__main__`. **Never run with `debug=True` in production** — it exposes an interactive debugger |

---

## 9. Setup & Installation

### Prerequisites

| Requirement | Version |
|---|---|
| Python | 3.10 or higher |
| pip | any recent version |

No other system dependencies. The database is created automatically on first run.

### Step-by-step

```bash
# 1. Clone
git clone https://github.com/yuniari-files/KATZEKASE.git
cd KATZEKASE

# 2. Create a virtual environment (strongly recommended)
python -m venv venv

# Activate — Windows (PowerShell)
venv\Scripts\Activate.ps1
# Activate — Windows (CMD)
venv\Scripts\activate.bat
# Activate — macOS/Linux
source venv/bin/activate

# 3. Install dependencies
pip install -r requirements.txt

# 4. Run
python app.py
```

Open **http://127.0.0.1:5000** in your browser.

On the first run, `app.py` calls `init_db()` which creates `meowp.db` with all tables using `CREATE TABLE IF NOT EXISTS`. The function also runs `ALTER TABLE` migrations for new columns added in later versions (e.g. `statement` on `cat_adoptions`), so upgrading an existing database is safe — just restart the server.

### Verifying the setup

After starting the server, you should see:

```
 * Serving Flask app 'app'
 * Debug mode: on
 * Running on all addresses (0.0.0.0)
 * Running on http://127.0.0.1:5000
 * Running on http://192.168.x.x:5000
```

Test the API directly:

```bash
# Should return an empty array [] on a fresh install
curl http://127.0.0.1:5000/api/cats
```

### Accessing from other devices on the same Wi-Fi network

The server binds to `0.0.0.0` (all interfaces). Find your local IP:

```bash
# Windows
ipconfig | findstr "IPv4"

# macOS/Linux
ip route get 1 | awk '{print $7; exit}'
```

Then open `http://<your-local-ip>:5000` on any device on the same network.

> **GPS note:** Browsers block the Geolocation API on non-HTTPS pages (except `localhost`). If you access the app from another device via local IP, GPS will not work. This is a browser security restriction. To work around it during development, you can serve the app over HTTPS using a tool like [mkcert](https://github.com/FiloSottile/mkcert) or expose it via [ngrok](https://ngrok.com/).

### Stopping the server

Press `Ctrl+C` in the terminal. The SQLite database is written to disk immediately on every commit, so no data is lost.

### Resetting the database

```bash
# Delete the database file — it will be recreated on next start
del meowp.db           # Windows
rm meowp.db            # macOS/Linux
```

To also clear uploaded photos:

```bash
# Windows (keep the .gitkeep file)
del /q static\uploads\*.jpg static\uploads\*.png static\uploads\*.jpeg static\uploads\*.gif static\uploads\*.webp

# macOS/Linux
find static/uploads -type f ! -name '.gitkeep' -delete
```

---

## 10. Configuration Reference

All configuration is at the top of `app.py`. There is no separate config file.

```python
DATABASE         = os.path.join(BASE_DIR, "meowp.db")          # SQLite path
UPLOAD_FOLDER    = os.path.join(BASE_DIR, "static", "uploads")  # Photo storage
ALLOWED_EXTENSIONS = {"png", "jpg", "jpeg", "gif", "webp"}      # Image types
ALLOWED_STATUSES   = {"Urgent", "Stray", "Adopted"}             # Valid statuses
MAX_CONTENT_LENGTH = 20 * 1024 * 1024                           # 20 MB per request
REPORT_THRESHOLD   = 2                                           # unique votes to trigger deletion
REPORT_DELETE_HRS  = 2                                           # hours until flagged content is deleted
```

**Max photos per cat** — hard-coded as `MAX_PHOTOS = 8` inside `add_photos()`.

**Client-side image compression** — photos are downscaled to max 1280px and re-encoded to JPEG quality 0.82 in the browser before upload. If the result is still above 1.5 MB, quality is reduced in steps down to 0.4. GIFs are passed through unmodified.

**Auto-delete check interval** — `time.sleep(60)` inside `_auto_delete_loop()`. The loop handles both adoption-scheduled deletes and report-triggered deletes.

**Report vote threshold** — `REPORT_THRESHOLD = 2`. Change this in `app.py` to require more votes before scheduling a deletion. For a public deployment with many users, a value of 3–5 is more appropriate.

**SSE queue size** — `queue.Queue(maxsize=20)` per connected client. If a client is too slow to consume messages, new ones are dropped and the client is removed from the listener list.

**Default map center** — `DEFAULT_CENTER = [-7.9666, 112.6326]` (Malang, East Java, Indonesia). Change this in `main.js` if deploying elsewhere.

---

## 11. Known Limitations & Production Notes

This app runs correctly with `python app.py` (Flask dev server) for local use and small groups. For anything beyond that, read this section.

### Do not use the Flask dev server in production

`app.run(debug=True)` enables the Werkzeug interactive debugger, which allows arbitrary code execution if someone triggers an exception. Use a WSGI server:

```bash
pip install gunicorn        # Linux/macOS
gunicorn -w 1 app:app       # -w 1 because SSE needs single worker (see below)
```

On Windows, use `waitress`:

```bash
pip install waitress
waitress-serve --port=5000 app:app
```

### SSE and multiple worker processes

The SSE broadcast uses an in-process list (`_sse_listeners`). If you run multiple worker processes (e.g., `gunicorn -w 4`), each process has its own list. A write to worker 1 only broadcasts to clients connected to worker 1.

**Solution for multi-worker:** Use `gunicorn -w 1` (single worker, multiple threads is fine) or replace the in-process queue with Redis pub/sub.

### SQLite concurrency

SQLite handles concurrent reads well but serializes writes. For high write throughput, migrate to PostgreSQL. The data model maps cleanly to any relational database — only `app.py` would need updating.

### File storage

Uploaded photos are stored on the local filesystem. If the app restarts or is deployed to a container that loses its filesystem, photos are gone.

**For production:** Move `save_uploaded_photo()` to use S3-compatible object storage (AWS S3, Cloudflare R2, MinIO).

### No pagination

`GET /api/cats` returns all records. With thousands of reports this will become slow.

---

## 12. Dependency Notes

| Package | Version | Why pinned |
|---|---|---|
| `Flask` | `3.0.3` | Tested against this version. Flask 3.x changed several internal APIs from 2.x |
| `Werkzeug` | `3.0.3` | Flask 3 requires Werkzeug 3. `secure_filename` is used directly |

All other dependencies (Leaflet, Font Awesome, Leaflet.markercluster, Google Fonts) are loaded from CDN in `index.html`. They require an internet connection at runtime. Pin them to local files if you need offline operation.

---

## .gitignore

```gitignore
# Database — auto-created on first run, contains local test data
*.db

# User-uploaded photos — runtime data, not source code
static/uploads/*
!static/uploads/.gitkeep

# Python
__pycache__/
*.pyc
*.pyo
.env
venv/
.venv/

# OS
.DS_Store
Thumbs.db
```

---

<div align="center">
  <sub>Built for stray cats everywhere 🐱 — KatzeKase means "cat case" in German</sub>
</div>
