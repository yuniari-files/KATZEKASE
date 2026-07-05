/* =========================================================
   KatzeKase — main.js
   Perubahan dari v1:
   1. Search suggestion: Nominatim autocomplete dengan dropdown
      yang langsung flyTo daerah/kota yang dipilih.
   2. Nearby alert: setelah GPS diizinkan, cek kucing ≤ 10 km
      dan tampilkan alert banner. Jika GPS belum diizinkan,
      alert aktif segera setelah user klik "Izinkan".
   3. Marker clustering: menggunakan Leaflet.markercluster
      sehingga icon tidak menumpuk saat zoom-out (anti-lag).
   ========================================================= */

(function () {
  "use strict";

  /* ------------------------------------------------------------------ */
  /* Anonymous client token                                               */
  /* ------------------------------------------------------------------ */
  const TOKEN_KEY = "meowp_client_token";
  function getClientToken() {
    let t = localStorage.getItem(TOKEN_KEY);
    if (!t) { t = "tok_" + cryptoRandom(); localStorage.setItem(TOKEN_KEY, t); }
    return t;
  }
  function cryptoRandom() {
    if (window.crypto && window.crypto.randomUUID)
      return window.crypto.randomUUID().replace(/-/g, "");
    return Array.from({ length: 32 }, () => Math.floor(Math.random() * 16).toString(16)).join("");
  }
  const CLIENT_TOKEN = getClientToken();

  /* ------------------------------------------------------------------ */
  /* Image compression — downscale + re-encode sebelum upload            */
  /* Hasil maks: 1280px sisi terpanjang, JPEG quality 0.82, ≤ 1.5 MB    */
  /* ------------------------------------------------------------------ */
  const COMPRESS_MAX_PX  = 1280;   // sisi terpanjang (px)
  const COMPRESS_QUALITY = 0.82;   // JPEG quality (0–1)
  const COMPRESS_MAX_MB  = 1.5;    // jika masih > ini, turunkan quality

  /**
   * Downscale + compress satu File gambar menggunakan Canvas.
   * Mengembalikan Promise<File> dengan ukuran yang sudah dikecilkan.
   * GIF tidak dikompresi (animasi) — dikembalikan as-is.
   */
  function compressImage(file) {
    return new Promise((resolve) => {
      // GIF: jangan diproses (bisa animated)
      if (file.type === "image/gif") { resolve(file); return; }

      const reader = new FileReader();
      reader.onload = (ev) => {
        const img = new Image();
        img.onload = () => {
          // Hitung dimensi baru
          let { width, height } = img;
          if (width > COMPRESS_MAX_PX || height > COMPRESS_MAX_PX) {
            if (width >= height) {
              height = Math.round(height * COMPRESS_MAX_PX / width);
              width  = COMPRESS_MAX_PX;
            } else {
              width  = Math.round(width * COMPRESS_MAX_PX / height);
              height = COMPRESS_MAX_PX;
            }
          }

          const canvas = document.createElement("canvas");
          canvas.width  = width;
          canvas.height = height;
          const ctx = canvas.getContext("2d");
          ctx.drawImage(img, 0, 0, width, height);

          // Encode sebagai JPEG, turunkan quality jika masih terlalu besar
          function tryEncode(quality) {
            canvas.toBlob((blob) => {
              if (!blob) { resolve(file); return; } // fallback: kirim asli
              if (blob.size > COMPRESS_MAX_MB * 1024 * 1024 && quality > 0.4) {
                tryEncode(quality - 0.1);
              } else {
                const ext      = "jpg";
                const baseName = file.name.replace(/\.[^.]+$/, "");
                resolve(new File([blob], `${baseName}.${ext}`, { type: "image/jpeg" }));
              }
            }, "image/jpeg", quality);
          }

          tryEncode(COMPRESS_QUALITY);
        };
        img.src = ev.target.result;
      };
      reader.readAsDataURL(file);
    });
  }

  /**
   * Compress an array of Files, menampilkan toast progress.
   * Mengembalikan Promise<File[]>.
   */
  async function compressAll(files) {
    return Promise.all(files.map((f) => compressImage(f)));
  }

  /* ------------------------------------------------------------------ */
  /* Status helpers                                                        */
  /* ------------------------------------------------------------------ */
  const STATUS_COLORS = { Urgent: "#ff6f6f", Stray: "#ffd76e", Adopted: "#6fe0a8" };
  const statusClass = (s) => "status-" + (s || "stray").toLowerCase();

  /* ------------------------------------------------------------------ */
  /* Toast                                                                */
  /* ------------------------------------------------------------------ */
  const toastEl = document.getElementById("toast");
  let toastTimer = null;
  function showToast(msg, isError) {
    toastEl.textContent = msg;
    toastEl.style.background = isError ? "#c0392b" : "";
    toastEl.classList.add("show");
    toastEl.classList.remove("hidden");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove("show"), 3200);
  }

  /* ------------------------------------------------------------------ */
  /* Map init                                                             */
  /* ------------------------------------------------------------------ */
  const DEFAULT_CENTER = [-7.9666, 112.6326];
  const map = L.map("map", { zoomControl: false }).setView(DEFAULT_CENTER, 14);

  L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    maxZoom: 19,
  }).addTo(map);

  /* ------------------------------------------------------------------ */
  /* Marker clustering — mencegah tumpuk icon saat zoom out              */
  /* Satu clusterGroup untuk semua marker kucing. Saat banyak marker     */
  /* berdekatan, Leaflet menggabungkannya jadi satu ikon angka.          */
  /* ------------------------------------------------------------------ */
  const clusterGroup = L.markerClusterGroup({
    maxClusterRadius: 60,          // px — jarak penggabungan
    spiderfyOnMaxZoom: true,       // klik di zoom max → marker mengembang
    showCoverageOnHover: false,
    zoomToBoundsOnClick: true,
    iconCreateFunction(cluster) {
      const count = cluster.getChildCount();
      const size  = count >= 10 ? 44 : 36;
      return L.divIcon({
        html: `<div class="cluster-icon">${count}</div>`,
        className: "cluster-wrapper",
        iconSize: [size, size],
        iconAnchor: [size / 2, size / 2],
      });
    },
  });
  map.addLayer(clusterGroup);

  /* Radius circles tetap di layer terpisah agar tidak masuk cluster */
  const circleLayer = L.layerGroup().addTo(map);

  const markerLayers = new Map(); // catId -> L.Marker
  const circleLayers = new Map(); // catId -> L.Circle
  let catsById     = new Map();
  let hiddenCatIds = new Set();

  // IDs rendered locally (submit/edit) — SSE echo for these is skipped once
  // to prevent the double-marker bug when this client is also the one reporting.
  const _locallyRendered = new Set();

  function buildMarkerIcon(cat) {
    const photoUrl = cat.photo_url || "";
    const style = photoUrl && !photoUrl.includes("default-cat")
      ? `background-image:url('${photoUrl}');background-size:cover;background-position:center;`
      : "";
    return L.divIcon({
      html: `<div class="cat-marker ${statusClass(cat.status)}" style="${style}"></div>`,
      className: "cat-marker-icon",
      iconSize:  [44, 44],
      iconAnchor:[22, 22],
    });
  }

  function renderCat(cat) {
    const latlng = [cat.last_seen_latitude, cat.last_seen_longitude];
    const color  = STATUS_COLORS[cat.status] || STATUS_COLORS.Stray;

    /* Radius circle */
    let circle = circleLayers.get(cat.id);
    if (circle) {
      circle.setLatLng(latlng);
      circle.setRadius(cat.roaming_radius * 1000);
      circle.setStyle({ color, fillColor: color });
    } else {
      circle = L.circle(latlng, {
        radius: cat.roaming_radius * 1000, color,
        weight: 1.5, fillColor: color, fillOpacity: 0.15,
      });
      circleLayer.addLayer(circle);
      circleLayers.set(cat.id, circle);
    }

    /* Marker — masuk ke clusterGroup */
    let marker = markerLayers.get(cat.id);
    if (marker) {
      marker.setLatLng(latlng);
      marker.setIcon(buildMarkerIcon(cat));
    } else {
      marker = L.marker(latlng, { icon: buildMarkerIcon(cat) });
      marker.on("click", (e) => { L.DomEvent.stopPropagation(e); openCatModal(cat.id); });
      clusterGroup.addLayer(marker);
      markerLayers.set(cat.id, marker);
    }
  }

  function removeCatLayers(catId) {
    const m = markerLayers.get(catId);
    if (m) { clusterGroup.removeLayer(m); markerLayers.delete(catId); }
    const c = circleLayers.get(catId);
    if (c) { circleLayer.removeLayer(c); circleLayers.delete(catId); }
  }

  async function loadCats() {
    try {
      const res  = await fetch("/api/cats");
      if (!res.ok) throw new Error("Failed to load cat data");
      const cats = await res.json();
      catsById   = new Map(cats.map((c) => [c.id, c]));
      cats.forEach(renderCat);
      applyFilters();
      renderNearbyList();
      checkNearbyAlert();   // cek alert setelah data dimuat
      return cats;
    } catch (err) {
      showToast("Could not load data: " + err.message, true);
      return [];
    }
  }

  /* ------------------------------------------------------------------ */
  /* Filter chips                                                         */
  /* ------------------------------------------------------------------ */
  let activeStatusFilter = "";

  document.getElementById("filterRow").addEventListener("click", (e) => {
    const chip = e.target.closest(".chip");
    if (!chip) return;
    document.querySelectorAll("#filterRow .chip").forEach((c) => c.classList.remove("active"));
    chip.classList.add("active");
    activeStatusFilter = chip.dataset.filter === "all" ? "" : chip.dataset.filter;
    const sel = document.getElementById("statusFilter");
    if (sel) sel.value = activeStatusFilter;
    applyFilters();
  });

  const statusFilterSel = document.getElementById("statusFilter");
  statusFilterSel && statusFilterSel.addEventListener("change", () => {
    activeStatusFilter = statusFilterSel.value;
    applyFilters();
  });

  /* ------------------------------------------------------------------ */
  /* Haversine + time helpers                                             */
  /* ------------------------------------------------------------------ */
  function haversineKm(lat1, lon1, lat2, lon2) {
    const R = 6371, toRad = (d) => d * Math.PI / 180;
    const dLat = toRad(lat2 - lat1), dLon = toRad(lon2 - lon1);
    const a = Math.sin(dLat / 2) ** 2
            + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(a));
  }

  function formatRelativeTime(iso) {
    if (!iso) return "unknown";
    const diff = Date.now() - new Date(iso).getTime();
    const mins = Math.floor(diff / 60000);
    if (mins < 1)  return "just now";
    if (mins < 60) return `${mins} min ago`;
    const hrs = Math.floor(mins / 60);
    if (hrs < 24)  return `${hrs}h ago`;
    return `${Math.floor(hrs / 24)}d ago`;
  }

  /* ------------------------------------------------------------------ */
  /* User location                                                        */
  /* ------------------------------------------------------------------ */
  let userLatLng        = null;
  let locationGranted   = false;

  function locateUser(onDone) {
    if (!navigator.geolocation) { if (onDone) onDone(null, false, "unsupported"); return; }
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        userLatLng      = [pos.coords.latitude, pos.coords.longitude];
        locationGranted = true;
        if (onDone) onDone(userLatLng, true);
      },
      (err) => {
        const reason = err.code === 1 ? "denied" : err.code === 3 ? "timeout" : "unavailable";
        if (onDone) onDone(null, false, reason);
      },
      { enableHighAccuracy: true, timeout: 12000, maximumAge: 30000 }
    );
  }

  /* ------------------------------------------------------------------ */
  /* Nearby alert — kucing ≤ 10 km dari user                             */
  /* Muncul otomatis setelah GPS diizinkan dan data sudah dimuat.        */
  /* ------------------------------------------------------------------ */
  const NEARBY_ALERT_KM   = 10;
  const NEARBY_ALERT_KEY  = "meowp_nearbyAlertDismissed"; // simpan kapan terakhir dismiss
  const alertPanel  = document.getElementById("nearbyAlertPanel");
  const alertTitle  = document.getElementById("nearbyAlertTitle");
  const alertSub    = document.getElementById("nearbyAlertSub");
  const alertCta    = document.getElementById("nearbyAlertCta");
  const alertClose  = document.getElementById("nearbyAlertClose");

  function checkNearbyAlert() {
    if (!locationGranted || !userLatLng) return;

    // Jangan tampilkan lagi jika baru saja di-dismiss (< 5 menit)
    const lastDismiss = parseInt(localStorage.getItem(NEARBY_ALERT_KEY) || "0", 10);
    if (Date.now() - lastDismiss < 5 * 60 * 1000) return;

    const nearbyCats = Array.from(catsById.values()).filter((cat) => {
      if (cat.status === "Adopted") return false;
      const d = haversineKm(userLatLng[0], userLatLng[1], cat.last_seen_latitude, cat.last_seen_longitude);
      return d <= NEARBY_ALERT_KM;
    });

    if (nearbyCats.length === 0) { hideNearbyAlert(); return; }

    // Urutkan terdekat dulu
    nearbyCats.sort((a, b) => {
      return haversineKm(userLatLng[0], userLatLng[1], a.last_seen_latitude, a.last_seen_longitude)
           - haversineKm(userLatLng[0], userLatLng[1], b.last_seen_latitude, b.last_seen_longitude);
    });

    const closest = nearbyCats[0];
    const dist    = haversineKm(userLatLng[0], userLatLng[1], closest.last_seen_latitude, closest.last_seen_longitude);
    const distLabel = dist < 1 ? `${Math.round(dist * 1000)} m` : `${dist.toFixed(1)} km`;

    alertTitle.textContent = nearbyCats.length === 1
      ? `1 cat nearby needs help`
      : `${nearbyCats.length} cats nearby need help`;
    alertSub.textContent = `Closest one ~${distLabel} from your location`;

    alertPanel.classList.remove("hidden");
    // Animasi masuk
    requestAnimationFrame(() => alertPanel.classList.add("show"));

    // CTA: zoom ke kucing terdekat
    alertCta.onclick = () => {
      map.setView([closest.last_seen_latitude, closest.last_seen_longitude], 16, { animate: true });
      hideNearbyAlert();
      setTimeout(() => openCatModal(closest.id), 600);
    };
  }

  function hideNearbyAlert() {
    alertPanel.classList.remove("show");
    setTimeout(() => alertPanel.classList.add("hidden"), 300);
  }

  alertClose && alertClose.addEventListener("click", () => {
    localStorage.setItem(NEARBY_ALERT_KEY, String(Date.now()));
    hideNearbyAlert();
  });

  /* ------------------------------------------------------------------ */
  /* Nearby cats panel                                                    */
  /* ------------------------------------------------------------------ */
  const nearbyList   = document.getElementById("nearbyList");
  const nearbyPanel  = document.getElementById("nearbyPanel");
  const nearbyHeader = document.getElementById("nearbyHeader");
  const nearbyTitle  = document.getElementById("nearbyTitle");
  const nearbyGate   = document.getElementById("nearbyGate");
  const nearbyGateBtn= document.getElementById("nearbyGateBtn");

  /* Tombol "Izinkan Lokasi" di dalam panel */
  nearbyGateBtn && nearbyGateBtn.addEventListener("click", () => {
    nearbyGateBtn.disabled = true;
    nearbyGateBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Locating...';
    locateUser((coords, granted, reason) => {
      nearbyGateBtn.disabled = false;
      if (granted) {
        map.setView(coords, 15, { animate: true });
        unlockNearbyPanel();
        renderNearbyList();
        checkNearbyAlert();
      } else {
        nearbyGateBtn.innerHTML = '<i class="fa-solid fa-location-dot"></i> Allow Location';
        const msg = { denied:"GPS permission denied. Check your browser settings.", timeout:"GPS timed out, please try again.", unsupported:"Your browser does not support GPS.", unavailable:"GPS unavailable." };
        showToast(msg[reason] || "GPS unavailable.", true);
      }
    });
  });

  /* Buka panel dalam state "locked" (GPS belum diizinkan) */
  function lockNearbyPanel() {
    nearbyPanel.classList.add("nearby-locked");
    if (nearbyGate) nearbyGate.classList.remove("hidden");
    if (nearbyList) nearbyList.classList.add("hidden");
    nearbyPanel.classList.remove("collapsed");
  }

  /* Buka panel setelah GPS diizinkan */
  function unlockNearbyPanel() {
    nearbyPanel.classList.remove("nearby-locked");
    if (nearbyGate) nearbyGate.classList.add("hidden");
    if (nearbyList) nearbyList.classList.remove("hidden");
  }

  /* Render daftar kucing — HANYA dalam 10km dari user */
  function renderNearbyList() {
    if (!nearbyList) return;

    /* Jika GPS belum diizinkan, tampilkan gate */
    if (!locationGranted || !userLatLng) {
      lockNearbyPanel();
      return;
    }

    unlockNearbyPanel();

    /* Filter: dalam 10km + status filter + bukan Adopted */
    let cats = Array.from(catsById.values()).filter((cat) => {
      const d = haversineKm(userLatLng[0], userLatLng[1], cat.last_seen_latitude, cat.last_seen_longitude);
      return d <= NEARBY_ALERT_KM; // NEARBY_ALERT_KM = 10
    });

    if (activeStatusFilter) cats = cats.filter((c) => c.status === activeStatusFilter);

    /* Urutkan terdekat dulu */
    cats.sort((a, b) =>
      haversineKm(userLatLng[0], userLatLng[1], a.last_seen_latitude, a.last_seen_longitude) -
      haversineKm(userLatLng[0], userLatLng[1], b.last_seen_latitude, b.last_seen_longitude)
    );

    const urgentCount = cats.filter((c) => c.status === "Urgent").length;
    nearbyTitle.textContent = urgentCount
      ? `${cats.length} cats nearby (${urgentCount} urgent)`
      : `${cats.length} cats within 10 km`;

    if (cats.length === 0) {
      nearbyList.innerHTML = `
        <div class="nearby-empty">
          <i class="fa-solid fa-circle-check" style="color:#34a853;margin-right:6px;"></i>
          No cats needing help within 10 km of you.
        </div>`;
      return;
    }

    nearbyList.innerHTML = cats.map((cat) => {
      const dist = haversineKm(userLatLng[0], userLatLng[1], cat.last_seen_latitude, cat.last_seen_longitude);
      const distLabel = dist < 1 ? `${Math.round(dist * 1000)} m` : `${dist.toFixed(1)} km`;
      const isUrgent = cat.status === "Urgent";
      const tagLabel = cat.tags && cat.tags.length ? cat.tags[0].tag : cat.status;
      return `
        <div class="nearby-item${isUrgent ? " nearby-item-urgent" : ""}" data-id="${escapeHtml(String(cat.id))}">
          <div class="nearby-thumb ${statusClass(cat.status)}">
            <i class="fa-solid fa-cat"></i>
          </div>
          <div class="nearby-text">
            <span class="nearby-line">
              ${isUrgent ? '<span class="nearby-alert-badge"><i class="fa-solid fa-circle-exclamation"></i></span>' : ""}
              <strong>${escapeHtml(tagLabel)}</strong> &mdash; ${escapeHtml(cat.status)}
            </span>
            <span class="nearby-meta">${distLabel} &middot; ${formatRelativeTime(cat.updated_at)}</span>
          </div>
          <span class="nearby-dist-pill">${distLabel}</span>
        </div>`;
    }).join("");
  }

  nearbyList && nearbyList.addEventListener("click", (e) => {
    const item = e.target.closest(".nearby-item");
    if (item) openCatModal(Number(item.dataset.id));
  });

  /* Header click + dedicated collapse button — works in both locked & unlocked state */
  function toggleNearbyCollapse() {
    nearbyPanel.classList.toggle("collapsed");
    const chev = document.getElementById("nearbyChevron");
    if (chev) chev.style.transform = nearbyPanel.classList.contains("collapsed") ? "rotate(180deg)" : "";
  }

  nearbyHeader && nearbyHeader.addEventListener("click", toggleNearbyCollapse);

  const nearbyCollapseBtn = document.getElementById("nearbyCollapseBtn");
  nearbyCollapseBtn && nearbyCollapseBtn.addEventListener("click", (e) => {
    e.stopPropagation(); // prevent double-firing with nearbyHeader click
    toggleNearbyCollapse();
  });

  /* ------------------------------------------------------------------ */
  /* Bottom sheet                                                         */
  /* ------------------------------------------------------------------ */
  const sheetEl       = document.getElementById("catModalOverlay");
  const sheetBackdrop = document.getElementById("sheetBackdrop");
  const sheetContent  = document.getElementById("sheetContent");
  const sheetHandle   = document.getElementById("sheetHandle");

  function openSheet()  { sheetEl.classList.add("open"); sheetEl.classList.remove("hidden", "peek"); sheetBackdrop.classList.add("show"); }
  function closeSheet() { sheetEl.classList.remove("open", "peek"); sheetBackdrop.classList.remove("show"); activeCatId = null; }

  sheetBackdrop && sheetBackdrop.addEventListener("click", closeSheet);
  map.on("click", () => closeSheet());

  (function enableSheetDrag() {
    let sY = 0, cY = 0, drag = false;
    const s = (y) => { drag = true; sY = cY = y; sheetEl.style.transition = "none"; };
    const m = (y) => { if (!drag) return; cY = y; sheetEl.style.transform = `translateY(${Math.max(0, cY - sY)}px)`; };
    const e = () => {
      if (!drag) return; drag = false;
      sheetEl.style.transition = ""; sheetEl.style.transform = "";
      const d = cY - sY;
      if (d > 120) closeSheet(); else if (d > 40) sheetEl.classList.add("peek"); else sheetEl.classList.remove("peek");
    };
    if (sheetHandle) {
      sheetHandle.addEventListener("touchstart", (ev) => s(ev.touches[0].clientY), { passive: true });
      sheetHandle.addEventListener("touchmove",  (ev) => m(ev.touches[0].clientY),  { passive: true });
      sheetHandle.addEventListener("touchend",   e);
      sheetHandle.addEventListener("mousedown",  (ev) => {
        s(ev.clientY);
        const mv = (ev2) => m(ev2.clientY);
        const up = () => { e(); document.removeEventListener("mousemove", mv); document.removeEventListener("mouseup", up); };
        document.addEventListener("mousemove", mv);
        document.addEventListener("mouseup", up);
      });
    }
  })();

  /* ------------------------------------------------------------------ */
  /* Reverse geocode — coords → place name (Nominatim, cached)          */
  /* ------------------------------------------------------------------ */
  const _geocodeCache = new Map(); // "lat,lng" -> place name string

  function reverseGeocode(lat, lng, onDone) {
    const key = `${lat.toFixed(4)},${lng.toFixed(4)}`;
    if (_geocodeCache.has(key)) { onDone(_geocodeCache.get(key)); return; }

    fetch(`https://nominatim.openstreetmap.org/reverse?format=json&lat=${lat}&lon=${lng}&zoom=16&addressdetails=1`,
      { headers: { Accept: "application/json" } })
      .then((r) => r.json())
      .then((d) => {
        if (!d || !d.address) { onDone(null); return; }
        const a = d.address;
        // Build a short readable name: neighbourhood / road / suburb / city
        const name = a.road || a.neighbourhood || a.suburb || a.village
                  || a.town || a.city || a.county
                  || d.display_name.split(",")[0];
        const city = a.city || a.town || a.village || a.county || "";
        const place = city && city !== name ? `${name}, ${city}` : name;
        _geocodeCache.set(key, place);
        onDone(place);
      })
      .catch(() => onDone(null));
  }

  /* ------------------------------------------------------------------ */
  /* Cat Rate Card modal                                                  */
  /* ------------------------------------------------------------------ */
  let activeCatId = null;

  function renderTags(tags) {
    const list = sheetContent.querySelector(".tags-list");
    if (!list) return;
    list.innerHTML = "";
    if (!tags || !tags.length) { list.innerHTML = '<span class="tags-empty">No tags yet.</span>'; return; }
    tags.forEach((t) => {
      const chip = document.createElement("span");
      chip.className = "tag-chip";
      chip.textContent = t.tag;
      const v = document.createElement("span");
      v.className = "votes"; v.textContent = ` x${t.votes}`;
      chip.appendChild(v);
      list.appendChild(chip);
    });
  }

  /* ------------------------------------------------------------------ */
  /* Comments helpers                                                     */
  /* ------------------------------------------------------------------ */
  function _buildCommentEl(comment, catId) {
    const isOwn  = comment.author_token === CLIENT_TOKEN;
    const initials = "👤";
    const div = document.createElement("div");
    div.className = "comment-item" + (isOwn ? " comment-own" : "");
    div.dataset.id = comment.id;
    div.innerHTML = `
      <div class="comment-avatar">${initials}</div>
      <div class="comment-body-wrap">
        <div class="comment-meta">
          <span class="comment-author">${isOwn ? "You" : "Community"}</span>
          <span class="comment-time">${formatRelativeTime(comment.created_at)}</span>
          ${isOwn ? `<button class="comment-delete-btn" aria-label="Delete comment"><i class="fa-solid fa-xmark"></i></button>` : ""}
        </div>
        <div class="comment-body">${escapeHtml(comment.body)}</div>
      </div>`;

    if (isOwn) {
      div.querySelector(".comment-delete-btn").addEventListener("click", async () => {
        try {
          const res = await fetch(`/api/cats/${catId}/comments/${comment.id}`, {
            method: "DELETE", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ author_token: CLIENT_TOKEN }),
          });
          if (!res.ok) throw new Error((await res.json()).error || "Failed");
          div.remove();
          const list = sheetContent && sheetContent.querySelector("#commentsList");
          if (list && !list.querySelector(".comment-item")) {
            list.innerHTML = '<div class="comments-empty">No comments yet. Be the first!</div>';
          }
        } catch (err) { showToast(err.message, true); }
      });
    }
    return div;
  }

  async function loadComments(catId) {
    const list = sheetContent && sheetContent.querySelector("#commentsList");
    if (!list) return;
    try {
      const res  = await fetch(`/api/cats/${catId}/comments`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed");
      list.innerHTML = "";
      if (!data.length) {
        list.innerHTML = '<div class="comments-empty">No comments yet. Be the first!</div>';
        return;
      }
      data.forEach((c) => list.appendChild(_buildCommentEl(c, catId)));
    } catch (_) {
      if (list) list.innerHTML = '<div class="comments-empty">Could not load comments.</div>';
    }
  }

  function appendComment(comment, catId) {
    const list = sheetContent && sheetContent.querySelector("#commentsList");
    if (!list) return;
    const empty = list.querySelector(".comments-empty, .comments-loading");
    if (empty) empty.remove();
    list.appendChild(_buildCommentEl(comment, catId));
    list.scrollTop = list.scrollHeight;
  }

  function openCatModal(catId) {
    const cat = catsById.get(catId);
    if (!cat) return;
    activeCatId = catId;
    const isOwner = cat.creator_token === CLIENT_TOKEN;
    const tagLabel = cat.tags && cat.tags.length ? cat.tags[0].tag : "Unnamed cat";

    const ownerHtml = isOwner ? `
      <div class="owner-actions" id="ownerActions">
        <button class="sheet-btn btn-edit" id="editCatBtn"><i class="fa-solid fa-pen-to-square"></i> Edit</button>
        <button class="sheet-btn btn-delete" id="deleteCatBtn"><i class="fa-solid fa-trash"></i> Delete</button>
      </div>` : "";

    const photos = cat.photos && cat.photos.length ? cat.photos : [cat.photo_url || "/static/img/default-cat.svg"];

    // Build photo gallery strip — with + button to add photos
    const showAddBtn = photos.length < 8;
    const galleryHtml = (photos.length > 1 || showAddBtn)
      ? `<div class="sheet-gallery" id="sheetGallery">
          ${photos.length > 1 ? photos.map((url, i) => `
            <img class="sheet-gallery-thumb${i === 0 ? " active" : ""}"
                 src="${escapeHtml(url)}" alt="Photo ${i+1}" data-idx="${i}">`
          ).join("") : ""}
          ${showAddBtn ? `
          <label class="sheet-gallery-add" id="sheetGalleryAddBtn" title="Add photo">
            <i class="fa-solid fa-plus"></i>
            <input type="file" id="sheetGalleryInput" accept="image/png,image/jpeg,image/gif,image/webp" multiple hidden>
          </label>` : ""}
         </div>`
      : "";

    // Adoption section
    const canAdopt = (cat.status === "Stray" || cat.status === "Urgent");
    const isAdopter = cat.adoption && cat.adoption.adopter_token === CLIENT_TOKEN;
    const adoptHtml = canAdopt ? `
      <div class="adopt-cta-row">
        <button class="adopt-cta-btn" id="sheetAdoptBtn">
          <i class="fa-solid fa-house-heart"></i> Adopt this Cat
        </button>
      </div>` : "";

    // Proof photo + statement for adopted cats
    const proofHtml = (cat.status === "Adopted" && cat.adoption && cat.adoption.proof_photo_url) ? `
      <div class="adopt-proof-strip">
        <i class="fa-solid fa-circle-check" style="color:#34a853;flex-shrink:0;"></i>
        <div class="adopt-proof-info">
          <span class="adopt-proof-label">Adopted</span>
          ${cat.adoption.statement ? `<span class="adopt-proof-statement">"${escapeHtml(cat.adoption.statement)}"</span>` : ""}
        </div>
        <img src="${escapeHtml(cat.adoption.proof_photo_url)}" alt="Proof" class="adopt-proof-thumb" id="adoptProofThumb">
      </div>` : "";

    const deleteScheduledHtml = (isAdopter && cat.adoption && cat.adoption.delete_after) ? `
      <div class="adopt-delete-notice">
        <i class="fa-solid fa-clock"></i> Post will be removed ~24h after adoption.
      </div>` : "";

    sheetContent.innerHTML = `
      <div class="sheet-photo-wrap" id="sheetPhotoWrap">
        <img id="modalPhoto" src="${escapeHtml(photos[0])}" alt="Cat photo"
             style="width:100%;height:100%;object-fit:cover;cursor:pointer;">
        <span class="status-badge ${statusClass(cat.status)}">${escapeHtml(cat.status)}</span>
        ${photos.length > 1 ? `<span class="sheet-photo-count"><i class="fa-solid fa-images"></i> ${photos.length}</span>` : ""}
      </div>
      ${galleryHtml}
      ${proofHtml}

      <h3 class="sheet-title">${escapeHtml(tagLabel)}</h3>

      <div class="sheet-address" id="sheetAddressRow">
        <i class="fa-solid fa-location-dot"></i>
        <span id="sheetAddressText" class="sheet-address-text">
          ${cat.last_seen_latitude.toFixed(5)}, ${cat.last_seen_longitude.toFixed(5)}
        </span>
        <span class="sheet-address-coords">
          (${cat.last_seen_latitude.toFixed(5)}, ${cat.last_seen_longitude.toFixed(5)})
        </span>
      </div>

      ${cat.description ? `
      <div class="sheet-desc">
        <i class="fa-solid fa-note-sticky sheet-desc-icon"></i>
        <span>${escapeHtml(cat.description)}</span>
      </div>` : ""}

      <div class="info-chip-row">
        <span class="info-chip">📍 ${cat.roaming_radius} km roaming radius</span>
        <span class="info-chip">🕓 ${formatRelativeTime(cat.updated_at)}</span>
      </div>
      ${adoptHtml}
      ${deleteScheduledHtml}
      <div class="tags-section">
        <h4>Community tags</h4>
        <div class="tags-list" id="modalTagsList"></div>
        <form id="addTagForm" class="inline-form">
          <input type="text" id="newTagInput" maxlength="40" placeholder="#OrangeCat, #Friendly..." required>
          <button type="submit" class="btn btn-small btn-primary">Add</button>
        </form>
      </div>

      <div class="comments-section" id="commentsSection">
        <h4>Comments</h4>
        <div class="comments-list" id="commentsList"><div class="comments-loading"><i class="fa-solid fa-spinner fa-spin"></i></div></div>
        <form id="addCommentForm" class="comment-form">
          <textarea id="newCommentInput" class="comment-input" maxlength="500" rows="2" placeholder="Write a comment..."></textarea>
          <button type="submit" class="btn btn-small btn-primary comment-submit-btn">
            <i class="fa-solid fa-paper-plane"></i>
          </button>
        </form>
      </div>

      <div class="sheet-actions">
        <button class="sheet-btn btn-update-loc" id="updateLocationBtn">
          <i class="fa-solid fa-map-location-dot"></i> Update Location
        </button>
        <button class="sheet-btn btn-report-post" id="reportPostBtn" title="Report this post">
          <i class="fa-solid fa-flag"></i> Report
        </button>
        ${ownerHtml}
      </div>`;

    renderTags(cat.tags);

    // Wire adopt button
    const sheetAdoptBtn = sheetContent.querySelector("#sheetAdoptBtn");
    sheetAdoptBtn && sheetAdoptBtn.addEventListener("click", () => openAdoptModal(catId));

    // Proof photo tap → lightbox
    const proofThumb = sheetContent.querySelector("#adoptProofThumb");
    proofThumb && proofThumb.addEventListener("click", () => {
      if (cat.adoption && cat.adoption.proof_photo_url)
        openLightbox([cat.adoption.proof_photo_url], 0, catId);
    });

    // Tap main photo → open lightbox (fullscreen)
    const mainImg = sheetContent.querySelector("#modalPhoto");
    if (mainImg) {
      // Use { once: false } but clone node to flush old listeners on re-open
      mainImg.style.cursor = "zoom-in";
      mainImg.onclick = () => openLightbox(photos, _lbCurrentIdx, catId);
    }

    // Gallery thumbnails — only swap the main photo, do NOT open lightbox
    let _lbCurrentIdx = 0;
    const gallery = sheetContent.querySelector("#sheetGallery");
    if (gallery) {
      gallery.addEventListener("click", (e) => {
        const thumb = e.target.closest(".sheet-gallery-thumb");
        if (!thumb) return;
        const idx = parseInt(thumb.dataset.idx, 10);
        _lbCurrentIdx = idx;
        gallery.querySelectorAll(".sheet-gallery-thumb").forEach((t, i) =>
          t.classList.toggle("active", i === idx));
        if (mainImg) {
          mainImg.src = photos[idx];
        }
        // No openLightbox here — user must click the main photo to go fullscreen
      });
    }

    // Gallery add button (+) — compress + upload immediately
    const galleryInput = sheetContent.querySelector("#sheetGalleryInput");
    galleryInput && galleryInput.addEventListener("change", async () => {
      if (!galleryInput.files || !galleryInput.files.length) return;
      const rawFiles = Array.from(galleryInput.files).slice(0, 8 - photos.length);
      galleryInput.value = "";
      if (!rawFiles.length) { showToast("Max 8 photos per cat."); return; }

      showToast("Compressing...");
      const compressed = await compressAll(rawFiles);
      const fd = new FormData();
      compressed.forEach((f) => fd.append("photos", f));

      showToast("Uploading...");
      try {
        const res  = await fetch(`/api/cats/${catId}/photos`, { method: "POST", body: fd });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Upload failed");
        const c = catsById.get(catId);
        if (c) { c.photos = data.photos; c.photo_url = data.photos[0]; }
        showToast(`Photo added! (${data.photos.length}/8) 📸`);
        openCatModal(catId); // re-render sheet with new photos
      } catch (err) { showToast(err.message, true); }
    });

    // Load and render comments
    loadComments(catId);

    // Add comment form
    sheetContent.querySelector("#addCommentForm").addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const input = sheetContent.querySelector("#newCommentInput");
      const body  = input.value.trim();
      if (!body || !activeCatId) return;
      try {
        const res  = await fetch(`/api/cats/${activeCatId}/comments`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ author_token: CLIENT_TOKEN, body }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Failed");
        input.value = "";
        appendComment(data, activeCatId);
      } catch (err) { showToast(err.message, true); }
    });

    // Reverse-geocode
    reverseGeocode(cat.last_seen_latitude, cat.last_seen_longitude, (placeName) => {
      const addrText = sheetContent.querySelector("#sheetAddressText");
      if (addrText && placeName) addrText.textContent = placeName;
    });

    sheetContent.querySelector("#updateLocationBtn").addEventListener("click", () =>
      activeCatId && startPicking("update", "Drag the map to where the cat was last seen"));

    // Wire report post button — load status first, then handle click
    const reportPostBtn = sheetContent.querySelector("#reportPostBtn");
    if (reportPostBtn) {
      // Load initial report status for this client
      fetch(`/api/cats/${catId}/report/status?reporter_token=${encodeURIComponent(CLIENT_TOKEN)}`)
        .then((r) => r.json())
        .then((s) => {
          _applyReportStatus(reportPostBtn, s.my_post_report, s.post_reports, s.post_scheduled_delete);
          // Also store on button for lightbox photo reports
          reportPostBtn.dataset.threshold = s.threshold;
        })
        .catch(() => {});

      reportPostBtn.addEventListener("click", () => openReportModal_post(catId));
    }

    if (isOwner) {
      sheetContent.querySelector("#editCatBtn").addEventListener("click",   () => openEditForm(catId));
      sheetContent.querySelector("#deleteCatBtn").addEventListener("click", () => handleDeleteCat(catId));
    }

    sheetContent.querySelector("#addTagForm").addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const input = sheetContent.querySelector("#newTagInput");
      const tag   = input.value.trim();
      if (!tag || !activeCatId) return;
      try {
        const res  = await fetch(`/api/cats/${activeCatId}/tags`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ tag }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Failed");
        const c = catsById.get(activeCatId);
        c.tags = data.tags;
        renderTags(data.tags);
        input.value = "";
        showToast("Tag added! 🏷️");
      } catch (err) { showToast(err.message, true); }
    });

    map.panTo([cat.last_seen_latitude, cat.last_seen_longitude], { animate: true });
    openSheet();
  }

  /* ------------------------------------------------------------------ */
  /* Report system                                                        */
  /* ------------------------------------------------------------------ */
  const REPORT_REASONS_LABELS = {
    spam:           "Spam / repeated post",
    fake:           "Fake or misleading",
    inappropriate:  "Inappropriate content",
    wrong_location: "Wrong location",
    other:          "Other",
  };

  function _applyReportStatus(btn, alreadyReported, voteCount, scheduledDelete) {
    if (!btn) return;
    if (alreadyReported) {
      btn.classList.add("btn-reported");
      btn.title = `You reported this (${voteCount} report${voteCount !== 1 ? "s" : ""})`;
    } else {
      btn.classList.remove("btn-reported");
      btn.title = voteCount > 0
        ? `Report this (${voteCount} report${voteCount !== 1 ? "s" : ""})`
        : "Report this post";
    }
    if (scheduledDelete) {
      btn.classList.add("btn-report-scheduled");
      btn.title += " — will be removed within 2h";
    }
  }

  // Generic report dialog (shared by post + photo report)
  function _showReportDialog(title, onSubmit) {
    // Remove any existing dialog
    const existing = document.getElementById("reportDialog");
    if (existing) existing.remove();

    const overlay = document.createElement("div");
    overlay.id = "reportDialog";
    overlay.className = "report-dialog-overlay";
    overlay.innerHTML = `
      <div class="report-dialog">
        <div class="report-dialog-header">
          <i class="fa-solid fa-flag report-dialog-icon"></i>
          <span>${title}</span>
          <button class="report-dialog-close" id="reportDialogClose"><i class="fa-solid fa-xmark"></i></button>
        </div>
        <p class="report-dialog-hint">Select a reason for reporting:</p>
        <div class="report-reason-list">
          ${Object.entries(REPORT_REASONS_LABELS).map(([val, label]) => `
            <label class="report-reason-item">
              <input type="radio" name="reportReason" value="${val}">
              <span>${label}</span>
            </label>`).join("")}
        </div>
        <div class="report-dialog-actions">
          <button class="btn btn-ghost" id="reportDialogCancel">Cancel</button>
          <button class="btn btn-danger" id="reportDialogSubmit" disabled>
            <i class="fa-solid fa-flag"></i> Submit Report
          </button>
        </div>
      </div>`;

    document.body.appendChild(overlay);
    requestAnimationFrame(() => overlay.classList.add("show"));

    const close = () => {
      overlay.classList.remove("show");
      setTimeout(() => overlay.remove(), 250);
    };

    overlay.querySelector("#reportDialogClose").addEventListener("click", close);
    overlay.querySelector("#reportDialogCancel").addEventListener("click", close);
    overlay.addEventListener("click", (e) => { if (e.target === overlay) close(); });

    overlay.querySelectorAll("input[name='reportReason']").forEach((radio) => {
      radio.addEventListener("change", () => {
        overlay.querySelector("#reportDialogSubmit").disabled = false;
      });
    });

    overlay.querySelector("#reportDialogSubmit").addEventListener("click", async () => {
      const selected = overlay.querySelector("input[name='reportReason']:checked");
      if (!selected) return;
      const btn = overlay.querySelector("#reportDialogSubmit");
      btn.disabled = true;
      btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Sending...';
      try {
        await onSubmit(selected.value);
        close();
      } catch (err) {
        btn.disabled = false;
        btn.innerHTML = '<i class="fa-solid fa-flag"></i> Submit Report';
        showToast(err.message, true);
      }
    });
  }

  async function openReportModal_post(catId) {
    _showReportDialog("Report this post", async (reason) => {
      const res  = await fetch(`/api/cats/${catId}/report`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reporter_token: CLIENT_TOKEN, reason }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to submit report");

      // Update button state
      const btn = sheetContent && sheetContent.querySelector("#reportPostBtn");
      _applyReportStatus(btn, true, data.votes, data.scheduled ? "yes" : null);

      if (data.scheduled) {
        showToast("🚩 Report submitted. Post will be removed within 2 hours.", false);
      } else {
        showToast(`🚩 Report submitted (${data.votes} vote${data.votes !== 1 ? "s" : ""})`);
      }
    });
  }

  async function openReportModal_photo(catId, photoUrl) {
    _showReportDialog("Report this photo", async (reason) => {
      const res  = await fetch(`/api/cats/${catId}/report/photo`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reporter_token: CLIENT_TOKEN, photo_url: photoUrl, reason }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to submit report");

      if (data.scheduled) {
        showToast("🚩 Photo reported. It will be removed within 2 hours.", false);
      } else {
        showToast(`🚩 Photo reported (${data.votes} vote${data.votes !== 1 ? "s" : ""})`);
      }
    });
  }

  /* ------------------------------------------------------------------ */
  /* Delete                                                               */
  /* ------------------------------------------------------------------ */
  async function handleDeleteCat(catId) {
    if (!confirm("Delete this report? This cannot be undone.")) return;
    try {
      const res  = await fetch(`/api/cats/${catId}`, {
        method: "DELETE", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ creator_token: CLIENT_TOKEN }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed");
      removeCatLayers(catId); catsById.delete(catId);
      closeSheet(); renderNearbyList();
      showToast("Report deleted.");
    } catch (err) { showToast(err.message, true); }
  }

  /* ------------------------------------------------------------------ */
  /* Report / Edit modal                                                  */
  /* ------------------------------------------------------------------ */
  const reportModalEl         = document.getElementById("reportModalOverlay");
  const editCatIdInput        = document.getElementById("editCatId");
  const pickedLocationDisplay = document.getElementById("pickedLocationDisplay");
  const radiusInput           = document.getElementById("radiusInput");
  const radiusValueLabel      = document.getElementById("radiusValueLabel");
  const reportFormTitle       = document.getElementById("reportFormTitle");
  const submitReportBtn       = document.getElementById("submitReportBtn");
  const cameraViewfinder      = document.getElementById("cameraViewfinder");
  const photoInput            = document.getElementById("photoInput");
  const photoPreview          = document.getElementById("photoPreview");
  const viewfinderPlaceholder = document.getElementById("viewfinderPlaceholder");
  const shutterBtn            = document.getElementById("shutterBtn");
  const descriptionInput      = document.getElementById("descriptionInput");
  const statusSelect          = document.getElementById("statusSelect");
  const locationPickBanner    = document.getElementById("locationPickBanner");
  const locationPickBannerText= document.getElementById("locationPickBannerText");

  let pickedLatLng = null, pickingMode = null, resumeFormAfterPick = false;
  let pendingTags  = []; // hashtags entered in the report form before submission

  const openReportModal  = () => { reportModalEl.classList.add("open"); reportModalEl.classList.remove("hidden"); };
  const closeReportModal = () => reportModalEl.classList.remove("open");

  document.querySelectorAll("[data-close-modal]").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (btn.getAttribute("data-close-modal") === "reportModalOverlay") closeReportModal();
    });
  });

  radiusInput && radiusInput.addEventListener("input", () => {
    if (radiusValueLabel) radiusValueLabel.textContent = radiusInput.value;
  });

  function resetReportForm() {
    if (editCatIdInput)       editCatIdInput.value = "";
    if (descriptionInput)     descriptionInput.value = "";
    if (statusSelect)         statusSelect.value = "Stray";
    if (radiusInput)          radiusInput.value = "0.5";
    if (radiusValueLabel)     radiusValueLabel.textContent = "0.5";
    if (pickedLocationDisplay){ pickedLocationDisplay.textContent = "No location selected yet."; pickedLocationDisplay.classList.remove("picked"); }
    // Reset photo previews
    const thumbsRow = document.getElementById("photoThumbsRow");
    if (thumbsRow)             { thumbsRow.innerHTML = ""; thumbsRow.hidden = true; }
    if (viewfinderPlaceholder) viewfinderPlaceholder.hidden = false;
    if (photoInput)            photoInput.value = "";
    _selectedFiles = [];
    pickedLatLng = null;
    // Reset pending tags
    pendingTags = [];
    const chipsRow = document.getElementById("formTagChips");
    const tagInput = document.getElementById("formTagInput");
    if (chipsRow) chipsRow.innerHTML = "";
    if (tagInput) tagInput.value = "";
    // Re-enable submit button (in case it was left disabled after a successful submit)
    if (submitReportBtn) {
      submitReportBtn.disabled = false;
      submitReportBtn.innerHTML = '<i class="fa-solid fa-paper-plane"></i> Submit Report';
    }
  }

  /* ---------- multi-photo selection in report form ---------- */
  let _selectedFiles = []; // accumulates File objects across multiple picks

  function renderFormThumbs() {
    const thumbsRow = document.getElementById("photoThumbsRow");
    if (!thumbsRow) return;
    thumbsRow.innerHTML = "";
    if (_selectedFiles.length === 0) {
      thumbsRow.hidden = true;
      if (viewfinderPlaceholder) viewfinderPlaceholder.hidden = false;
      return;
    }
    thumbsRow.hidden = false;
    if (viewfinderPlaceholder) viewfinderPlaceholder.hidden = true;

    _selectedFiles.forEach((file, idx) => {
      const wrap = document.createElement("div");
      wrap.className = "form-thumb-wrap";
      const img = document.createElement("img");
      img.className = "form-thumb-img";
      img.alt = `Photo ${idx + 1}`;
      const reader = new FileReader();
      reader.onload = (e) => { img.src = e.target.result; };
      reader.readAsDataURL(file);
      const rm = document.createElement("button");
      rm.type = "button";
      rm.className = "form-thumb-remove";
      rm.innerHTML = "×";
      rm.addEventListener("click", () => {
        _selectedFiles.splice(idx, 1);
        renderFormThumbs();
      });
      wrap.appendChild(img);
      wrap.appendChild(rm);
      thumbsRow.appendChild(wrap);
    });

    // Add button if under limit
    if (_selectedFiles.length < 8) {
      const addBtn = document.createElement("label");
      addBtn.className = "form-thumb-add";
      addBtn.title = "Add more photos";
      addBtn.innerHTML = '<i class="fa-solid fa-plus"></i>';
      addBtn.addEventListener("click", () => photoInput && photoInput.click());
      thumbsRow.appendChild(addBtn);
    }
  }

  /* ---------- hashtag input in report form ---------- */
  const formTagInput = document.getElementById("formTagInput");
  const formTagChips = document.getElementById("formTagChips");

  function normalizeTag(raw) {
    let t = raw.trim().replace(/\s+/g, "").replace(/[^\w#-]/g, "");
    if (!t) return null;
    if (!t.startsWith("#")) t = "#" + t;
    return t.slice(0, 40);
  }

  function addFormTag(raw) {
    const tag = normalizeTag(raw);
    if (!tag || pendingTags.includes(tag)) return;
    pendingTags.push(tag);
    if (!formTagChips) return;
    const chip = document.createElement("span");
    chip.className = "form-tag-chip";
    chip.dataset.tag = tag;
    chip.innerHTML = `${escapeHtml(tag)} <button type="button" class="form-tag-remove" aria-label="Remove tag">×</button>`;
    chip.querySelector(".form-tag-remove").addEventListener("click", () => {
      pendingTags = pendingTags.filter((t) => t !== tag);
      chip.remove();
    });
    formTagChips.appendChild(chip);
  }

  formTagInput && formTagInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === ",") {
      e.preventDefault();
      addFormTag(formTagInput.value);
      formTagInput.value = "";
    }
    if (e.key === "Backspace" && !formTagInput.value && pendingTags.length > 0) {
      const last = formTagChips && formTagChips.lastChild;
      if (last) { pendingTags.pop(); last.remove(); }
    }
  });
  formTagInput && formTagInput.addEventListener("blur", () => {
    if (formTagInput.value.trim()) { addFormTag(formTagInput.value); formTagInput.value = ""; }
  });

  cameraViewfinder && cameraViewfinder.addEventListener("click", () => photoInput && photoInput.click());
  shutterBtn       && shutterBtn.addEventListener("click",        () => photoInput && photoInput.click());
  photoInput && photoInput.addEventListener("change", async () => {
    if (!photoInput.files || !photoInput.files.length) return;
    const incoming = Array.from(photoInput.files);
    photoInput.value = ""; // reset so same file can be re-selected

    // Compress + accumulate (show placeholder while processing)
    for (const f of incoming) {
      if (_selectedFiles.length >= 8) break;
      const compressed = await compressImage(f);
      if (_selectedFiles.length < 8) _selectedFiles.push(compressed);
    }
    renderFormThumbs();
  });

  document.getElementById("reportCatBtn").addEventListener("click", () => {
    resetReportForm();
    if (reportFormTitle) reportFormTitle.textContent = "Report a Cat 🐾";
    if (submitReportBtn) submitReportBtn.innerHTML   = '<i class="fa-solid fa-paper-plane"></i> Submit Report';
    startPicking("new", "Drag the map to place the cat's location");
  });

  const changeLocationBtn = document.getElementById("changeLocationBtn");
  changeLocationBtn && changeLocationBtn.addEventListener("click", () =>
    startPicking(editCatIdInput.value ? "edit" : "new", "Drag the map to change the location"));

  function openEditForm(catId) {
    const cat = catsById.get(catId);
    if (!cat) return;
    resetReportForm();
    editCatIdInput.value = cat.id;
    if (reportFormTitle) reportFormTitle.textContent = "Edit Report ✏️";
    if (submitReportBtn) submitReportBtn.innerHTML   = '<i class="fa-solid fa-floppy-disk"></i> Save';
    if (statusSelect)    statusSelect.value = cat.status;
    if (descriptionInput) descriptionInput.value = cat.description || "";
    if (radiusInput)     radiusInput.value = cat.roaming_radius;
    if (radiusValueLabel) radiusValueLabel.textContent = cat.roaming_radius;
    pickedLatLng = { lat: cat.last_seen_latitude, lng: cat.last_seen_longitude };
    if (pickedLocationDisplay) {
      pickedLocationDisplay.textContent = `Current location (${pickedLatLng.lat.toFixed(5)}, ${pickedLatLng.lng.toFixed(5)})`;
      pickedLocationDisplay.classList.add("picked");
    }
    closeSheet(); openReportModal();
  }

  submitReportBtn && submitReportBtn.addEventListener("click", async () => {
    if (!pickedLatLng) { showToast("Please pick a location on the map first.", true); return; }

    // Prevent double-submit: disable button immediately and show loading state
    if (submitReportBtn.disabled) return;
    submitReportBtn.disabled = true;
    const originalHtml = submitReportBtn.innerHTML;
    submitReportBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Submitting...';

    const editingId = editCatIdInput ? editCatIdInput.value : "";
    const fd = new FormData();
    fd.set("last_seen_latitude",  pickedLatLng.lat);
    fd.set("last_seen_longitude", pickedLatLng.lng);
    fd.set("creator_token",       CLIENT_TOKEN);
    fd.set("status",              statusSelect ? statusSelect.value : "Stray");
    fd.set("description",         descriptionInput ? descriptionInput.value.trim() : "");
    fd.set("roaming_radius",      radiusInput ? radiusInput.value : "0.5");
    if (_selectedFiles.length > 0) {
      for (const f of _selectedFiles) fd.append("photos", f);
    }

    // Snapshot tags BEFORE resetReportForm clears them
    const tagsToPost = !editingId ? [...pendingTags] : [];

    try {
      const res  = await fetch(editingId ? `/api/cats/${editingId}` : "/api/cats", { method: editingId ? "PUT" : "POST", body: fd });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Something went wrong");

      // Post initial tags BEFORE rendering so tagLabel shows the first tag
      if (tagsToPost.length > 0) {
        for (const tag of tagsToPost) {
          try {
            const tr = await fetch(`/api/cats/${data.id}/tags`, {
              method: "POST", headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ tag }),
            });
            const td = await tr.json();
            if (tr.ok) data.tags = td.tags;
          } catch (_) { /* non-fatal */ }
        }
      }

      // Mark this id so the SSE echo doesn't add a second marker
      _locallyRendered.add(data.id);

      catsById.set(data.id, data);
      renderCat(data);
      closeReportModal();
      resetReportForm(); // also re-enables submitReportBtn via resetReportForm below

      renderNearbyList(); checkNearbyAlert();
      showToast(editingId ? "Report updated! ✅" : "Report submitted! 🐾");
    } catch (err) {
      // Re-enable on failure so user can try again
      submitReportBtn.disabled = false;
      submitReportBtn.innerHTML = originalHtml;
      showToast(err.message, true);
    }
  });

  /* ------------------------------------------------------------------ */
  /* Location picking — pin tetap di tengah, user geser peta            */
  /* ------------------------------------------------------------------ */
  const pickCoords = document.getElementById("pickCoords");

  // Saved BEFORE closeSheet() nulls activeCatId
  let _pickingTargetCatId = null;

  function startPicking(mode, bannerText) {
    // Snapshot the cat id NOW before closeSheet zeroes activeCatId
    _pickingTargetCatId = activeCatId;

    resumeFormAfterPick = reportModalEl.classList.contains("open");
    pickingMode = mode;
    closeReportModal(); closeSheet();
    map.getContainer().classList.add("map-picking");
    if (locationPickBannerText) locationPickBannerText.textContent = bannerText;
    if (locationPickBanner) {
      locationPickBanner.classList.remove("hidden");
      locationPickBanner.classList.add("active");
    }
    updatePickCoords();
    map.on("move", updatePickCoords);
  }

  function updatePickCoords() {
    if (!pickCoords) return;
    const c = map.getCenter();
    pickCoords.textContent = `${c.lat.toFixed(5)}, ${c.lng.toFixed(5)}`;
  }

  function stopPicking() {
    pickingMode = null;
    map.off("move", updatePickCoords);
    map.getContainer().classList.remove("map-picking");
    if (locationPickBanner) {
      locationPickBanner.classList.add("hidden");
      locationPickBanner.classList.remove("active");
    }
  }

  /* Tombol Batal */
  const cancelLocationPick = document.getElementById("cancelLocationPick");
  cancelLocationPick && cancelLocationPick.addEventListener("click", () => {
    const wasResuming = resumeFormAfterPick && (pickingMode === "new" || pickingMode === "edit");
    _pickingTargetCatId = null;
    stopPicking();
    if (wasResuming) openReportModal();
  });

  /* Tombol Konfirmasi — ambil koordinat dari tengah peta */
  const confirmLocationPick = document.getElementById("confirmLocationPick");
  confirmLocationPick && confirmLocationPick.addEventListener("click", async () => {
    const center = map.getCenter();
    const latlng = { lat: center.lat, lng: center.lng };

    if (pickingMode === "new" || pickingMode === "edit") {
      pickedLatLng = latlng;
      if (pickedLocationDisplay) {
        pickedLocationDisplay.textContent = `Location selected: ${latlng.lat.toFixed(5)}, ${latlng.lng.toFixed(5)}`;
        pickedLocationDisplay.classList.add("picked");
      }
      stopPicking();
      openReportModal();
      resumeFormAfterPick = false;
      return;
    }

    if (pickingMode === "update" && _pickingTargetCatId) {
      const id = _pickingTargetCatId;
      stopPicking();
      _pickingTargetCatId = null;
      await submitLocationUpdate(id, latlng);
    }
  });

  /* map.on("click") tidak lagi dipakai untuk picking — biarkan untuk closeSheet */
  map.on("click", () => {
    if (!pickingMode) closeSheet();
  });

  async function submitLocationUpdate(catId, latlng) {
    try {
      const res  = await fetch(`/api/cats/${catId}/location`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ last_seen_latitude: latlng.lat, last_seen_longitude: latlng.lng }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to update location");
      catsById.set(catId, data); renderCat(data);
      renderNearbyList(); showToast("Location updated! 📍");
    } catch (err) { showToast(err.message, true); }
  }

  /* ------------------------------------------------------------------ */
  /* Search — autocomplete suggestion kota/daerah + hashtag/deskripsi   */
  /* ------------------------------------------------------------------ */
  const searchInput       = document.getElementById("searchInput");
  const searchResultsText = document.getElementById("searchResultsText");
  const clearSearchBtn    = document.getElementById("clearSearchBtn");
  const placeSuggestions  = document.getElementById("placeSuggestions");

  const SUGGEST_DEBOUNCE = 300;
  const SUGGEST_MIN_CHARS = 2;  // mulai suggest dari 2 karakter
  let suggestTimer = null, suggestAbort = null;
  let currentSuggestions = [], activeSuggIdx = -1;

  /* Sembunyikan dropdown suggestion */
  function hideSuggestions() {
    if (placeSuggestions) { placeSuggestions.classList.add("hidden"); placeSuggestions.innerHTML = ""; }
    currentSuggestions = []; activeSuggIdx = -1;
  }

  /* Render dropdown item */
  function renderSuggestions(items) {
    if (!placeSuggestions) return;
    placeSuggestions.innerHTML = "";
    if (!items.length) {
      placeSuggestions.innerHTML = '<li class="place-suggestion-empty">No matching places found.</li>';
      placeSuggestions.classList.remove("hidden");
      return;
    }
    items.forEach((place, idx) => {
      const li   = document.createElement("li");
      li.className = "place-suggestion-item";
      const parts = place.display_name.split(",");
      const main  = parts[0].trim();
      const sub   = parts.slice(1, 4).join(",").trim();
      li.innerHTML = `
        <span class="place-suggestion-icon"><i class="fa-solid fa-location-dot"></i></span>
        <span class="place-suggestion-text">
          <span class="place-suggestion-main"></span>
          <span class="place-suggestion-sub"></span>
        </span>`;
      li.querySelector(".place-suggestion-main").textContent = main;
      li.querySelector(".place-suggestion-sub").textContent  = sub;
      li.addEventListener("mousedown", (e) => { e.preventDefault(); selectSuggestion(idx); });
      placeSuggestions.appendChild(li);
    });
    placeSuggestions.classList.remove("hidden");
  }

  function highlightSugg(idx) {
    if (!placeSuggestions) return;
    placeSuggestions.querySelectorAll(".place-suggestion-item").forEach((el, i) =>
      el.classList.toggle("active", i === idx));
    activeSuggIdx = idx;
  }

  /* Pilih suggestion → flyTo langsung */
  function selectSuggestion(idx) {
    const place = currentSuggestions[idx];
    if (!place) return;
    const mainName = place.display_name.split(",")[0].trim();
    if (searchInput) searchInput.value = mainName;
    hideSuggestions();
    flyToPlace(place);
  }

  /* Fly ke place dan highlight kucing terdekat */
  function flyToPlace(place) {
    const lat = parseFloat(place.lat), lon = parseFloat(place.lon);
    const bb  = place.boundingbox; // [minlat, maxlat, minlon, maxlon]

    // Fly dengan bounds jika ada, kalau tidak pakai setView
    if (bb && bb.length === 4) {
      const bounds = L.latLngBounds(
        [parseFloat(bb[0]), parseFloat(bb[2])],
        [parseFloat(bb[1]), parseFloat(bb[3])]
      );
      map.flyToBounds(bounds, { maxZoom: 15, duration: 0.8, padding: [40, 40] });
    } else {
      map.flyTo([lat, lon], 13, { duration: 0.8 });
    }

    // Filter kucing dalam 5 km dari titik ini
    const NEARBY_KM = 5;
    let candidates = Array.from(catsById.values());
    if (activeStatusFilter) candidates = candidates.filter((c) => c.status === activeStatusFilter);
    const nearby = candidates.filter((c) =>
      haversineKm(lat, lon, c.last_seen_latitude, c.last_seen_longitude) <= NEARBY_KM);

    setVisibleCats(nearby.length ? new Set(nearby.map((c) => c.id)) : null);

    if (clearSearchBtn) clearSearchBtn.classList.remove("hidden");
    if (searchResultsText) {
      searchResultsText.classList.remove("hidden");
      searchResultsText.textContent = nearby.length
        ? `${nearby.length} cats found near "${place.display_name.split(",")[0].trim()}"`
        : `No reports near "${place.display_name.split(",")[0].trim()}"`;
    }
    renderNearbyList();
  }

  /* Fetch suggestion dari Nominatim */
  async function fetchSuggestions(query) {
    if (suggestAbort) suggestAbort.abort();
    suggestAbort = new AbortController();

    if (!placeSuggestions) return;
    placeSuggestions.innerHTML = '<li class="place-suggestion-loading"><i class="fa-solid fa-spinner fa-spin"></i> Searching...</li>';
    placeSuggestions.classList.remove("hidden");

    try {
      const url = `https://nominatim.openstreetmap.org/search?format=json&addressdetails=1&limit=6&q=${encodeURIComponent(query)}`;
      const res  = await fetch(url, { headers: { Accept: "application/json" }, signal: suggestAbort.signal });
      const data = await res.json();
      currentSuggestions = data || [];
      activeSuggIdx = -1;
      renderSuggestions(currentSuggestions);
    } catch (err) {
      if (err.name !== "AbortError" && placeSuggestions)
        placeSuggestions.innerHTML = '<li class="place-suggestion-empty">Could not load suggestions.</li>';
    }
  }

  /* Tampilkan / sembunyikan wrapper dropdown */
  const searchBarWrap = document.getElementById("searchBarWrap");

  function showSearchWrap() {
    if (searchBarWrap) searchBarWrap.classList.remove("hidden");
  }
  function hideSearchWrap() {
    if (searchBarWrap) searchBarWrap.classList.add("hidden");
  }

  /* Input handler — cek dulu apakah query adalah hashtag atau teks biasa */
  searchInput && searchInput.addEventListener("focus", showSearchWrap);

  searchInput && searchInput.addEventListener("input", () => {
    const query = searchInput.value.trim();
    clearTimeout(suggestTimer);
    showSearchWrap();

    if (!query) { hideSuggestions(); applyFilters(); return; }

    // Hashtag / deskripsi → filter marker langsung, tanpa fetch Nominatim
    if (query.startsWith("#") || query.length < SUGGEST_MIN_CHARS) {
      hideSuggestions();
      applyFilters();
      return;
    }

    // Teks biasa → debounce fetch suggestion sekaligus filter marker
    applyFilters();
    suggestTimer = setTimeout(() => fetchSuggestions(query), SUGGEST_DEBOUNCE);
  });

  searchInput && searchInput.addEventListener("keydown", (e) => {
    const visible = placeSuggestions && !placeSuggestions.classList.contains("hidden") && currentSuggestions.length;
    if (visible && e.key === "ArrowDown") { e.preventDefault(); highlightSugg(Math.min(activeSuggIdx + 1, currentSuggestions.length - 1)); return; }
    if (visible && e.key === "ArrowUp")   { e.preventDefault(); highlightSugg(Math.max(activeSuggIdx - 1, 0)); return; }
    if (e.key === "Enter") {
      e.preventDefault();
      if (visible && activeSuggIdx >= 0) selectSuggestion(activeSuggIdx);
      else { hideSuggestions(); performSearch(true); }
      return;
    }
    if (e.key === "Escape") { hideSuggestions(); hideSearchWrap(); }
  });

  // Tutup dropdown saat klik di luar search area
  document.addEventListener("click", (e) => {
    if (!e.target.closest("#topBar") && !e.target.closest("#searchBarWrap")) {
      hideSuggestions();
      hideSearchWrap();
    }
  });

  searchInput && searchInput.addEventListener("blur", () => {
    // Delay agar mousedown pada suggestion item bisa terpicu dulu
    setTimeout(() => {
      if (!document.activeElement || !document.activeElement.closest("#searchBarWrap")) {
        hideSuggestions();
      }
    }, 200);
  });

  clearSearchBtn && clearSearchBtn.addEventListener("click", () => {
    if (searchInput) searchInput.value = "";
    if (statusFilterSel) statusFilterSel.value = "";
    activeStatusFilter = "";
    document.querySelectorAll("#filterRow .chip").forEach((c) => c.classList.toggle("active", c.dataset.filter === "all"));
    setVisibleCats(null);
    if (searchResultsText) searchResultsText.classList.add("hidden");
    if (clearSearchBtn)    clearSearchBtn.classList.add("hidden");
    hideSuggestions();
    hideSearchWrap();
    renderNearbyList();
  });

  /* ------------------------------------------------------------------ */
  /* Map filter helpers                                                   */
  /* ------------------------------------------------------------------ */
  function textMatchesCat(cat, query) {
    const q = query.toLowerCase().replace(/^#/, "");
    if (cat.description && cat.description.toLowerCase().includes(q)) return true;
    if (cat.tags && cat.tags.some((t) => t.tag.toLowerCase().replace(/^#/, "").includes(q))) return true;
    return false;
  }

  function setVisibleCats(visibleIds) {
    hiddenCatIds = new Set();
    catsById.forEach((cat, id) => {
      const marker = markerLayers.get(id);
      const circle = circleLayers.get(id);
      const show   = visibleIds === null || visibleIds.has(id);
      if (!show) hiddenCatIds.add(id);

      if (marker) {
        if (show  && !clusterGroup.hasLayer(marker)) clusterGroup.addLayer(marker);
        if (!show &&  clusterGroup.hasLayer(marker)) clusterGroup.removeLayer(marker);
      }
      if (circle) {
        if (show  && !circleLayer.hasLayer(circle))  circleLayer.addLayer(circle);
        if (!show &&  circleLayer.hasLayer(circle))  circleLayer.removeLayer(circle);
      }
    });
  }

  function applyFilters() {
    const query  = searchInput ? searchInput.value.trim() : "";
    const status = activeStatusFilter;
    if (!query && !status) { setVisibleCats(null); if (searchResultsText) searchResultsText.classList.add("hidden"); if (clearSearchBtn) clearSearchBtn.classList.add("hidden"); renderNearbyList(); return; }
    performSearch(false);
  }

  async function performSearch(recenterMap) {
    const query  = searchInput ? searchInput.value.trim() : "";
    const status = activeStatusFilter;
    if (!query && !status) { applyFilters(); return; }
    if (clearSearchBtn) clearSearchBtn.classList.remove("hidden");

    let candidates = Array.from(catsById.values());
    if (status) candidates = candidates.filter((c) => c.status === status);

    if (!query) {
      const ids = new Set(candidates.map((c) => c.id));
      setVisibleCats(ids);
      if (searchResultsText) { searchResultsText.textContent = `${ids.size} cat${ids.size !== 1 ? "s" : ""} with status "${status}"`; searchResultsText.classList.remove("hidden"); }
      renderNearbyList(); return;
    }

    const textMatches = candidates.filter((c) => textMatchesCat(c, query));
    if (textMatches.length) {
      const ids = new Set(textMatches.map((c) => c.id));
      setVisibleCats(ids);
      if (searchResultsText) { searchResultsText.textContent = `${ids.size} cats found for "${query}"`; searchResultsText.classList.remove("hidden"); }
      if (recenterMap) { const bounds = L.latLngBounds(textMatches.map((c) => [c.last_seen_latitude, c.last_seen_longitude])); map.fitBounds(bounds, { maxZoom: 16, padding: [60, 60] }); }
      renderNearbyList(); return;
    }

    // Geocode fallback jika tidak ada teks match
    if (recenterMap) {
      if (searchResultsText) { searchResultsText.textContent = `Searching for "${query}"...`; searchResultsText.classList.remove("hidden"); }
      try {
        const res  = await fetch(`https://nominatim.openstreetmap.org/search?format=json&limit=1&q=${encodeURIComponent(query)}`, { headers: { Accept: "application/json" } });
        const geo  = await res.json();
        if (geo && geo.length) flyToPlace(geo[0]);
        else { setVisibleCats(new Set()); if (searchResultsText) searchResultsText.textContent = `No results for "${query}".`; }
      } catch (err) { if (searchResultsText) searchResultsText.textContent = `Search failed: ${err.message}`; }
    }
  }

  /* ------------------------------------------------------------------ */
  /* Locate FAB                                                           */
  /* ------------------------------------------------------------------ */
  document.getElementById("fabLocate").addEventListener("click", () => {
    showToast("Finding your location...");
    locateUser((coords, granted, reason) => {
      if (granted) {
        map.setView(coords, 16, { animate: true });
        unlockNearbyPanel();
        renderNearbyList();
        checkNearbyAlert();
      } else {
        const msg = { denied:"GPS permission denied.", timeout:"GPS timed out.", unsupported:"GPS not supported.", unavailable:"GPS unavailable." };
        showToast(msg[reason] || "GPS unavailable.", true);
      }
    });
  });

  /* ------------------------------------------------------------------ */
  /* Utility                                                              */
  /* ------------------------------------------------------------------ */
  function escapeHtml(str) {
    if (str == null) return "";
    return String(str).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;").replace(/'/g,"&#039;");
  }

  /* ------------------------------------------------------------------ */
  /* Adopt modal                                                          */
  /* ------------------------------------------------------------------ */
  const adoptModal      = document.getElementById("adoptModal");
  const adoptStep1      = document.getElementById("adoptStep1");
  const adoptStep2      = document.getElementById("adoptStep2");
  const adoptPhotoInput = document.getElementById("adoptPhotoInput");
  const adoptProofPreview = document.getElementById("adoptProofPreview");
  const adoptPlaceholder  = document.getElementById("adoptPlaceholder");
  const adoptViewfinder   = document.getElementById("adoptViewfinder");
  const adoptSubmitBtn    = document.getElementById("adoptSubmitBtn");
  const adoptCancelBtn    = document.getElementById("adoptCancelBtn");
  const adoptKeepBtn      = document.getElementById("adoptKeepBtn");
  const adoptDeleteBtn    = document.getElementById("adoptDeleteBtn");
  const closeAdoptModal   = document.getElementById("closeAdoptModal");

  let _adoptTargetCatId   = null;
  let _adoptedCatData     = null;
  let _adoptCompressedFile = null; // compressed proof photo, set on file pick

  function openAdoptModal(catId) {
    _adoptTargetCatId = catId;
    // Reset to step 1
    if (adoptStep1)  adoptStep1.hidden  = false;
    if (adoptStep2)  adoptStep2.hidden  = true;
    if (adoptProofPreview) { adoptProofPreview.hidden = true; adoptProofPreview.src = ""; }
    if (adoptPlaceholder)  adoptPlaceholder.hidden = false;
    if (adoptPhotoInput)   adoptPhotoInput.value = "";
    if (adoptSubmitBtn)    adoptSubmitBtn.disabled = true;
    const stmtEl = document.getElementById("adoptStatement");
    if (stmtEl) stmtEl.value = "";
    adoptModal && adoptModal.classList.add("open");
  }

  function closeAdoptModalFn() {
    adoptModal && adoptModal.classList.remove("open");
    _adoptTargetCatId    = null;
    _adoptedCatData      = null;
    _adoptCompressedFile = null;
  }

  closeAdoptModal && closeAdoptModal.addEventListener("click", closeAdoptModalFn);
  adoptCancelBtn  && adoptCancelBtn.addEventListener("click",  closeAdoptModalFn);

  // Tap viewfinder → pick proof photo
  adoptViewfinder && adoptViewfinder.addEventListener("click", () => adoptPhotoInput && adoptPhotoInput.click());
  adoptPhotoInput && adoptPhotoInput.addEventListener("change", async () => {
    const file = adoptPhotoInput.files && adoptPhotoInput.files[0];
    if (!file) return;

    // Compress first, then preview
    const compressed = await compressImage(file);
    adoptPhotoInput.value = "";
    // Store compressed file so submit uses it
    _adoptCompressedFile = compressed;

    const reader = new FileReader();
    reader.onload = (ev) => {
      if (adoptProofPreview)  { adoptProofPreview.src = ev.target.result; adoptProofPreview.hidden = false; }
      if (adoptPlaceholder)    adoptPlaceholder.hidden = true;
      if (adoptSubmitBtn)      adoptSubmitBtn.disabled = false;
    };
    reader.readAsDataURL(compressed);
  });

  // Submit adoption
  adoptSubmitBtn && adoptSubmitBtn.addEventListener("click", async () => {
    if (!_adoptTargetCatId || !_adoptCompressedFile) return;
    if (adoptSubmitBtn.disabled) return;

    adoptSubmitBtn.disabled = true;
    adoptSubmitBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Confirming...';

    const fd = new FormData();
    fd.set("adopter_token", CLIENT_TOKEN);
    fd.set("proof_photo",   _adoptCompressedFile);
    const statementEl = document.getElementById("adoptStatement");
    if (statementEl && statementEl.value.trim()) {
      fd.set("statement", statementEl.value.trim());
    }

    try {
      const res  = await fetch(`/api/cats/${_adoptTargetCatId}/adopt`, { method: "POST", body: fd });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Adoption failed");

      _adoptedCatData = data;
      _locallyRendered.add(data.id); // prevent SSE double-render
      catsById.set(data.id, data);
      renderCat(data);
      renderNearbyList();

      // Move to step 2
      if (adoptStep1) adoptStep1.hidden = true;
      if (adoptStep2) adoptStep2.hidden = false;
    } catch (err) {
      adoptSubmitBtn.disabled = false;
      adoptSubmitBtn.innerHTML = '<i class="fa-solid fa-heart"></i> Confirm Adoption';
      showToast(err.message, true);
    }
  });

  // Step 2: Keep on map
  adoptKeepBtn && adoptKeepBtn.addEventListener("click", () => {
    closeAdoptModalFn();
    if (_adoptedCatData) openCatModal(_adoptedCatData.id);
    showToast("Adoption saved! The post stays on the map. 🐱");
  });

  // Step 2: Schedule delete in 24h
  adoptDeleteBtn && adoptDeleteBtn.addEventListener("click", async () => {
    if (!_adoptedCatData) { closeAdoptModalFn(); return; }
    try {
      const res = await fetch(`/api/cats/${_adoptedCatData.id}/adopt/schedule_delete`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ adopter_token: CLIENT_TOKEN }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed");
      showToast("Post will be removed in 24 hours. Thank you! 🏠");
    } catch (err) {
      showToast(err.message, true);
    }
    closeAdoptModalFn();
  });

  /* ------------------------------------------------------------------ */
  /* Lightbox — full-screen photo gallery viewer                         */
  /* ------------------------------------------------------------------ */
  /* ------------------------------------------------------------------ */
  /* Lightbox — full-screen gallery with pinch/wheel/double-tap zoom    */
  /* and community photo upload                                          */
  /* ------------------------------------------------------------------ */
  const lightbox           = document.getElementById("lightbox");
  const lightboxImg        = document.getElementById("lightboxImg");
  const lightboxImgWrap    = document.getElementById("lightboxImgWrap");
  const lightboxCounter    = document.getElementById("lightboxCounter");
  const lightboxPrev       = document.getElementById("lightboxPrev");
  const lightboxNext       = document.getElementById("lightboxNext");
  const lightboxClose      = document.getElementById("lightboxClose");
  const lightboxPhotoInput = document.getElementById("lightboxPhotoInput");
  const lightboxThumbs     = document.getElementById("lightboxThumbs");
  const lightboxAddHint    = document.getElementById("lightboxAddHint");
  const lightboxZoomIn     = document.getElementById("lightboxZoomIn");
  const lightboxZoomOut    = document.getElementById("lightboxZoomOut");
  const lightboxZoomReset  = document.getElementById("lightboxZoomReset");

  let _lbPhotos  = [];
  let _lbIdx     = 0;
  let _lbCatId   = null;

  // Zoom state
  let _lbScale   = 1;
  let _lbTransX  = 0;
  let _lbTransY  = 0;
  const LB_MIN   = 1;
  const LB_MAX   = 5;

  function _lbApplyTransform() {
    if (!lightboxImg) return;
    lightboxImg.style.transform = `translate(${_lbTransX}px, ${_lbTransY}px) scale(${_lbScale})`;
  }

  function _lbResetZoom() {
    _lbScale = 1; _lbTransX = 0; _lbTransY = 0;
    _lbApplyTransform();
  }

  function _lbZoomTo(newScale, originX, originY) {
    // originX/Y in viewport coords
    const rect = lightboxImg.getBoundingClientRect();
    const cx   = (originX - rect.left) / _lbScale;
    const cy   = (originY - rect.top)  / _lbScale;
    const prev = _lbScale;
    _lbScale   = Math.min(LB_MAX, Math.max(LB_MIN, newScale));
    _lbTransX += cx * (_lbScale - prev) * -1 + (originX - rect.left - cx * prev);
    _lbTransY += cy * (_lbScale - prev) * -1 + (originY - rect.top  - cy * prev);
    if (_lbScale === 1) { _lbTransX = 0; _lbTransY = 0; }
    _lbApplyTransform();
  }

  function openLightbox(photos, startIdx, catId) {
    _lbPhotos  = photos;
    _lbIdx     = startIdx;
    _lbCatId   = catId;
    _lbResetZoom();
    _lbUpdateView();
    lightbox.hidden = false;
    document.body.classList.add("lightbox-open");
  }

  function closeLightbox() {
    lightbox.hidden = true;
    document.body.classList.remove("lightbox-open");
    _lbResetZoom();
  }

  function _lbUpdateView() {
    if (!lightboxImg || !_lbPhotos.length) return;
    _lbResetZoom();
    lightboxImg.src = _lbPhotos[_lbIdx];
    if (lightboxCounter) lightboxCounter.textContent = `${_lbIdx + 1} / ${_lbPhotos.length}`;
    if (lightboxPrev) lightboxPrev.style.visibility = _lbIdx > 0 ? "visible" : "hidden";
    if (lightboxNext) lightboxNext.style.visibility = _lbIdx < _lbPhotos.length - 1 ? "visible" : "hidden";
    // Hide nav arrows when zoomed in
    _lbUpdateNavVisibility();
    // Update thumbnail strip
    if (lightboxThumbs) {
      lightboxThumbs.innerHTML = _lbPhotos.map((url, i) =>
        `<img class="lb-thumb${i === _lbIdx ? " active" : ""}" src="${escapeHtml(url)}"
             alt="Photo ${i+1}" data-idx="${i}">`
      ).join("");
    }
    // Show/hide add hint & add button
    const addLabel = lightbox && lightbox.querySelector("#lightboxAddLabel");
    if (addLabel) {
      addLabel.hidden = !_lbCatId || _lbPhotos.length >= 8;
    }
    if (lightboxAddHint) {
      lightboxAddHint.hidden = true;
    }
    // Update / create report photo button
    _lbUpdateReportBtn();
  }

  function _lbUpdateReportBtn() {
    if (!lightbox || !_lbCatId) return;
    let btn = lightbox.querySelector("#lbReportPhotoBtn");
    if (!btn) {
      btn = document.createElement("button");
      btn.id = "lbReportPhotoBtn";
      btn.className = "lightbox-icon-btn lb-report-btn";
      btn.title = "Report this photo";
      btn.innerHTML = '<i class="fa-solid fa-flag"></i>';
      btn.addEventListener("click", () => {
        if (_lbCatId && _lbPhotos[_lbIdx]) {
          openReportModal_photo(_lbCatId, _lbPhotos[_lbIdx]);
        }
      });
      // Insert into topbar before close button
      const topbar = lightbox.querySelector(".lightbox-topbar");
      if (topbar) topbar.appendChild(btn);
    }
    // Don't show report btn for default placeholder image
    const currentPhoto = _lbPhotos[_lbIdx] || "";
    btn.style.display = currentPhoto.includes("default-cat") ? "none" : "";
  }

  function _lbUpdateNavVisibility() {
    const zoomed = _lbScale > 1.05;
    if (lightboxPrev) lightboxPrev.style.display = zoomed ? "none" : "";
    if (lightboxNext) lightboxNext.style.display = zoomed ? "none" : "";
  }

  // Thumbnail strip click
  lightboxThumbs && lightboxThumbs.addEventListener("click", (e) => {
    const thumb = e.target.closest(".lb-thumb");
    if (!thumb) return;
    _lbIdx = parseInt(thumb.dataset.idx, 10);
    _lbUpdateView();
  });

  // Close / nav
  lightboxClose && lightboxClose.addEventListener("click", closeLightbox);
  lightboxPrev  && lightboxPrev.addEventListener("click",  () => { if (_lbIdx > 0 && _lbScale <= 1.05) { _lbIdx--; _lbUpdateView(); } });
  lightboxNext  && lightboxNext.addEventListener("click",  () => { if (_lbIdx < _lbPhotos.length - 1 && _lbScale <= 1.05) { _lbIdx++; _lbUpdateView(); } });

  // Zoom buttons (desktop)
  lightboxZoomIn    && lightboxZoomIn.addEventListener("click",    () => { _lbZoomTo(_lbScale * 1.5, window.innerWidth / 2, window.innerHeight / 2); _lbUpdateNavVisibility(); });
  lightboxZoomOut   && lightboxZoomOut.addEventListener("click",   () => { _lbZoomTo(_lbScale / 1.5, window.innerWidth / 2, window.innerHeight / 2); _lbUpdateNavVisibility(); });
  lightboxZoomReset && lightboxZoomReset.addEventListener("click", () => { _lbResetZoom(); _lbUpdateNavVisibility(); });

  // Wheel zoom (desktop)
  lightboxImgWrap && lightboxImgWrap.addEventListener("wheel", (e) => {
    e.preventDefault();
    const delta = e.deltaY > 0 ? 0.85 : 1.18;
    _lbZoomTo(_lbScale * delta, e.clientX, e.clientY);
    _lbUpdateNavVisibility();
  }, { passive: false });

  // Double-tap / double-click to zoom
  let _lbLastTap = 0;
  lightboxImgWrap && lightboxImgWrap.addEventListener("dblclick", (e) => {
    if (_lbScale > 1.05) { _lbResetZoom(); }
    else                 { _lbZoomTo(2.5, e.clientX, e.clientY); }
    _lbUpdateNavVisibility();
  });
  lightboxImgWrap && lightboxImgWrap.addEventListener("touchend", (e) => {
    const now = Date.now();
    if (now - _lbLastTap < 300 && e.changedTouches.length === 1) {
      const t = e.changedTouches[0];
      if (_lbScale > 1.05) { _lbResetZoom(); }
      else                 { _lbZoomTo(2.5, t.clientX, t.clientY); }
      _lbUpdateNavVisibility();
    }
    _lbLastTap = now;
  }, { passive: true });

  // Pinch-to-zoom (touch)
  (function lbPinch() {
    let initDist = 0, initScale = 1, midX = 0, midY = 0;
    let panStartX = 0, panStartY = 0, panStartTX = 0, panStartTY = 0;
    let isPanning = false;

    function dist(t) {
      const dx = t[0].clientX - t[1].clientX;
      const dy = t[0].clientY - t[1].clientY;
      return Math.hypot(dx, dy);
    }

    lightboxImgWrap && lightboxImgWrap.addEventListener("touchstart", (e) => {
      if (e.touches.length === 2) {
        initDist  = dist(e.touches);
        initScale = _lbScale;
        midX = (e.touches[0].clientX + e.touches[1].clientX) / 2;
        midY = (e.touches[0].clientY + e.touches[1].clientY) / 2;
        isPanning = false;
      } else if (e.touches.length === 1 && _lbScale > 1.05) {
        isPanning  = true;
        panStartX  = e.touches[0].clientX;
        panStartY  = e.touches[0].clientY;
        panStartTX = _lbTransX;
        panStartTY = _lbTransY;
      }
    }, { passive: true });

    lightboxImgWrap && lightboxImgWrap.addEventListener("touchmove", (e) => {
      if (e.touches.length === 2) {
        e.preventDefault();
        const newScale = Math.min(LB_MAX, Math.max(LB_MIN, initScale * (dist(e.touches) / initDist)));
        _lbZoomTo(newScale, midX, midY);
        _lbUpdateNavVisibility();
      } else if (isPanning && e.touches.length === 1 && _lbScale > 1.05) {
        e.preventDefault();
        _lbTransX = panStartTX + (e.touches[0].clientX - panStartX);
        _lbTransY = panStartTY + (e.touches[0].clientY - panStartY);
        _lbApplyTransform();
      }
    }, { passive: false });

    lightboxImgWrap && lightboxImgWrap.addEventListener("touchend", (e) => {
      if (e.touches.length < 2) { initDist = 0; }
      if (e.touches.length === 0) { isPanning = false; }
    }, { passive: true });
  })();

  // Pan when zoomed (mouse drag)
  (function lbMousePan() {
    let down = false, sx = 0, sy = 0, stx = 0, sty = 0;
    lightboxImgWrap && lightboxImgWrap.addEventListener("mousedown", (e) => {
      if (_lbScale <= 1.05) return;
      down = true; sx = e.clientX; sy = e.clientY; stx = _lbTransX; sty = _lbTransY;
      lightboxImgWrap.style.cursor = "grabbing";
    });
    document.addEventListener("mousemove", (e) => {
      if (!down) return;
      _lbTransX = stx + (e.clientX - sx);
      _lbTransY = sty + (e.clientY - sy);
      _lbApplyTransform();
    });
    document.addEventListener("mouseup", () => {
      if (down) { down = false; lightboxImgWrap.style.cursor = ""; }
    });
  })();

  // Swipe to change photo (only when not zoomed)
  (function lbSwipe() {
    let sx = 0, sy = 0;
    lightbox && lightbox.addEventListener("touchstart", (e) => {
      if (e.touches.length !== 1 || _lbScale > 1.05) return;
      sx = e.touches[0].clientX; sy = e.touches[0].clientY;
    }, { passive: true });
    lightbox && lightbox.addEventListener("touchend", (e) => {
      if (_lbScale > 1.05) return;
      const dx = e.changedTouches[0].clientX - sx;
      const dy = Math.abs(e.changedTouches[0].clientY - sy);
      if (Math.abs(dx) < 50 || dy > Math.abs(dx)) return;
      if (dx < 0 && _lbIdx < _lbPhotos.length - 1) { _lbIdx++; _lbUpdateView(); }
      if (dx > 0 && _lbIdx > 0)                     { _lbIdx--; _lbUpdateView(); }
    }, { passive: true });
  })();

  // Keyboard
  document.addEventListener("keydown", (e) => {
    if (!lightbox || lightbox.hidden) return;
    if (e.key === "ArrowRight" && _lbScale <= 1.05 && _lbIdx < _lbPhotos.length - 1) { _lbIdx++; _lbUpdateView(); }
    if (e.key === "ArrowLeft"  && _lbScale <= 1.05 && _lbIdx > 0)                    { _lbIdx--; _lbUpdateView(); }
    if (e.key === "+"  || e.key === "=") { _lbZoomTo(_lbScale * 1.3, window.innerWidth / 2, window.innerHeight / 2); _lbUpdateNavVisibility(); }
    if (e.key === "-")                   { _lbZoomTo(_lbScale / 1.3, window.innerWidth / 2, window.innerHeight / 2); _lbUpdateNavVisibility(); }
    if (e.key === "0")                   { _lbResetZoom(); _lbUpdateNavVisibility(); }
    if (e.key === "Escape")              closeLightbox();
  });

  // Community: add photos from lightbox
  lightboxPhotoInput && lightboxPhotoInput.addEventListener("change", async () => {
    if (!lightboxPhotoInput.files || !lightboxPhotoInput.files.length || !_lbCatId) return;
    const rawFiles = Array.from(lightboxPhotoInput.files).slice(0, 8 - _lbPhotos.length);
    lightboxPhotoInput.value = "";
    if (!rawFiles.length) return;

    showToast("Compressing...");
    const compressed = await compressAll(rawFiles);

    const fd = new FormData();
    compressed.forEach((f) => fd.append("photos", f));

    showToast("Uploading...");
    try {
      const res  = await fetch(`/api/cats/${_lbCatId}/photos`, { method: "POST", body: fd });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Upload failed");
      // Update local data
      const cat = catsById.get(_lbCatId);
      if (cat) { cat.photos = data.photos; cat.photo_url = data.photos[0]; }
      _lbPhotos = data.photos;
      _lbIdx    = _lbPhotos.length - 1; // jump to newest photo
      _lbUpdateView();
      // Refresh gallery strip in bottom sheet
      const gallery = sheetContent && sheetContent.querySelector("#sheetGallery");
      if (gallery) {
        gallery.innerHTML = data.photos.map((url, i) =>
          `<img class="sheet-gallery-thumb${i === _lbIdx ? " active" : ""}"
               src="${escapeHtml(url)}" alt="Photo ${i+1}" data-idx="${i}">`
        ).join("");
      }
      showToast(`Photo added! (${data.photos.length} / 8) 📸`);
    } catch (err) { showToast(err.message, true); }
  });

  /* ------------------------------------------------------------------ */
  /* SSE — realtime update dari server                                   */
  /* ------------------------------------------------------------------ */
  const realtimeDot   = document.getElementById("realtimeDot");
  const realtimeLabel = document.getElementById("realtimeDotLabel");

  function setRealtimeStatus(online) {
    if (!realtimeDot) return;
    realtimeDot.classList.toggle("offline", !online);
    if (realtimeLabel) realtimeLabel.textContent = online ? "Live" : "Off";
  }

  // ---- Shared handlers: apply diff from a fresh /api/cats snapshot ----
  function _applyPolledSnapshot(freshCats) {
    const freshById = new Map(freshCats.map((c) => [c.id, c]));

    // Detect deletions
    for (const [id] of catsById) {
      if (!freshById.has(id)) {
        removeCatLayers(id);
        catsById.delete(id);
        if (activeCatId === id) closeSheet();
      }
    }

    // Detect additions / updates
    freshCats.forEach((cat) => {
      const prev = catsById.get(cat.id);
      if (!prev) {
        // New cat from another client
        if (!_locallyRendered.has(cat.id)) {
          catsById.set(cat.id, cat);
          renderCat(cat);
          applyFilters();
          renderNearbyList();
          checkNearbyAlert();
          showToast(`🐱 New cat report added!`);
        }
      } else if (prev.updated_at !== cat.updated_at) {
        // Updated cat
        if (_locallyRendered.has(cat.id)) {
          _locallyRendered.delete(cat.id);
        } else {
          catsById.set(cat.id, cat);
          renderCat(cat);
          applyFilters();
          renderNearbyList();
          if (activeCatId === cat.id) openCatModal(cat.id);
          // Sync tags in open sheet
          const listEl = sheetContent && sheetContent.querySelector("#modalTagsList");
          if (activeCatId === cat.id && listEl) renderTags(cat.tags);
        }
      }
    });
  }

  // ---- SSE event handlers (reused by both SSE and poll paths) --------
  function _handleCatCreated(cat) {
    if (_locallyRendered.has(cat.id)) { _locallyRendered.delete(cat.id); return; }
    if (catsById.has(cat.id)) return;
    catsById.set(cat.id, cat);
    renderCat(cat);
    applyFilters();
    renderNearbyList();
    checkNearbyAlert();
    showToast(`🐱 New cat report added!`);
  }

  function _handleCatUpdated(cat) {
    if (_locallyRendered.has(cat.id)) { _locallyRendered.delete(cat.id); return; }
    catsById.set(cat.id, cat);
    renderCat(cat);
    applyFilters();
    renderNearbyList();
    if (activeCatId === cat.id) openCatModal(cat.id);
  }

  function _handleCatDeleted(id) {
    if (!catsById.has(id)) return;
    removeCatLayers(id);
    catsById.delete(id);
    renderNearbyList();
    if (activeCatId === id) closeSheet();
  }

  function _handleCatTags(id, tags) {
    const cat = catsById.get(id);
    if (cat) {
      cat.tags = tags;
      if (activeCatId === id) {
        const listEl = sheetContent && sheetContent.querySelector("#modalTagsList");
        if (listEl) { listEl.innerHTML = ""; renderTags(tags); }
      }
    }
  }

  function _handleCatPhotosUpdated(id, photos) {
    const cat = catsById.get(id);
    if (cat) {
      cat.photos    = photos;
      cat.photo_url = photos[0];
      renderCat(cat);
    }
  }

  function _handleCatComment(catId, comment) {
    // Only update UI if that cat's sheet is currently open
    if (activeCatId === catId) {
      appendComment(comment, catId);
    }
  }

  function _handleCatCommentDeleted(catId, commentId) {
    if (activeCatId !== catId) return;
    const el = sheetContent && sheetContent.querySelector(`.comment-item[data-id="${commentId}"]`);
    if (el) el.remove();
  }

  function _handlePostReported(catId) {
    // If this cat's sheet is open, refresh the report button status
    if (activeCatId !== catId) return;
    fetch(`/api/cats/${catId}/report/status?reporter_token=${encodeURIComponent(CLIENT_TOKEN)}`)
      .then((r) => r.json())
      .then((s) => {
        const btn = sheetContent && sheetContent.querySelector("#reportPostBtn");
        _applyReportStatus(btn, s.my_post_report, s.post_reports, s.post_scheduled_delete);
      })
      .catch(() => {});
  }

  // ---- Polling fallback (used when SSE is blocked, e.g. Cloudflare) --
  let _pollTimer   = null;
  const POLL_MS    = 6000; // poll every 6 seconds

  function startPolling() {
    if (_pollTimer) return; // already polling
    setRealtimeStatus(true); // show as "live" (polling)
    async function doPoll() {
      try {
        const res = await fetch("/api/cats");
        if (!res.ok) throw new Error("poll failed");
        const cats = await res.json();
        _applyPolledSnapshot(cats);
      } catch (_) {
        setRealtimeStatus(false);
      }
      _pollTimer = setTimeout(doPoll, POLL_MS);
    }
    _pollTimer = setTimeout(doPoll, POLL_MS);
  }

  function stopPolling() {
    clearTimeout(_pollTimer);
    _pollTimer = null;
  }

  // ---- SSE with automatic fallback to polling -------------------------
  function connectSSE() {
    if (!window.EventSource) { startPolling(); return; }

    let sseWorked    = false;  // flips true on first successful message
    let sseFailCount = 0;
    const SSE_GIVE_UP = 3;     // switch to polling after 3 consecutive errors

    const es = new EventSource("/api/stream");

    es.onopen = () => {
      sseWorked    = true;
      sseFailCount = 0;
      stopPolling();
      setRealtimeStatus(true);
    };

    es.addEventListener("cat_created",       (e) => _handleCatCreated(JSON.parse(e.data)));
    es.addEventListener("cat_updated",        (e) => _handleCatUpdated(JSON.parse(e.data)));
    es.addEventListener("cat_deleted",        (e) => { const { id } = JSON.parse(e.data); _handleCatDeleted(id); });
    es.addEventListener("cat_tags",           (e) => { const { id, tags } = JSON.parse(e.data); _handleCatTags(id, tags); });
    es.addEventListener("cat_photos_updated", (e) => { const { id, photos } = JSON.parse(e.data); _handleCatPhotosUpdated(id, photos); });
    es.addEventListener("cat_comment",        (e) => { const { cat_id, comment } = JSON.parse(e.data); _handleCatComment(cat_id, comment); });
    es.addEventListener("cat_comment_deleted",(e) => { const { cat_id, comment_id } = JSON.parse(e.data); _handleCatCommentDeleted(cat_id, comment_id); });
    es.addEventListener("post_reported",      (e) => { const { cat_id } = JSON.parse(e.data); _handlePostReported(cat_id); });
    es.addEventListener("photo_reported",     (e) => { const { cat_id } = JSON.parse(e.data); _handlePostReported(cat_id); });

    es.onerror = () => {
      sseFailCount++;
      setRealtimeStatus(false);
      es.close();

      if (sseFailCount >= SSE_GIVE_UP) {
        // SSE consistently failing (e.g. Cloudflare blocks it) — switch to polling
        startPolling();
        // Try to revive SSE every 60 s in case the environment changes
        setTimeout(() => {
          stopPolling();
          connectSSE();
        }, 60000);
      } else {
        // Normal transient error — retry SSE quickly
        setTimeout(connectSSE, 5000);
      }
    };
  }

  /* ------------------------------------------------------------------ */
  /* Boot — minta lokasi di background, jangan blokir render peta        */
  /* ------------------------------------------------------------------ */
  loadCats();
  connectSSE(); // coba SSE dulu, otomatis fallback ke polling jika gagal

  // Minta GPS di background; jika user sudah izinkan sebelumnya,
  // getCurrentPosition akan resolve langsung tanpa dialog.
  locateUser((coords, granted) => {
    if (granted) {
      renderNearbyList();
      checkNearbyAlert();
    }
  });

})();
