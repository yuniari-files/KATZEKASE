# Meowp 🐾

Community-driven cat rescue map tracker, inspired by iknowwhereyourcatlives.com.
Fully anonymous — no login/register system. A browser `localStorage` client
token determines whether the visiting user is the creator of a specific cat
report, granting them edit/delete privileges.

## Stack

- Backend: Python (Flask) + SQLite
- Frontend: HTML/CSS/JavaScript + Leaflet.js

## Features

- Interactive map with custom circular photo markers per cat
- Roaming radius circle around each cat, colored by status (Urgent / Stray / Adopted)
- Cat "rate card" modal: photo, status badge, description, roaming radius, community hashtags
- Anyone can add community hashtags/names to a cat
- Anyone can update a cat's last-seen location (recenters the roaming radius)
- Only the anonymous creator (verified via client token) can edit or delete their own report
- Collapsible search: hashtag/description search, status filter, and place search with
  autocomplete suggestions (multiple places sharing the same name are disambiguated)

## Running locally

```bash
python -m venv venv
venv\Scripts\activate        # Windows
pip install -r requirements.txt
python app.py
```

The app serves at `http://localhost:5000` and initializes `meowp.db` (SQLite) on first run.

## Project structure

```
app.py                 Flask app: routes, DB init, validation
templates/index.html   Map, modals, forms
static/css/style.css   Pastel pink cute-modern styling
static/js/main.js      Map rendering, modals, search, anonymous client token logic
static/img/            Default cat placeholder image
static/uploads/        User-uploaded cat photos (runtime, gitignored)
```
