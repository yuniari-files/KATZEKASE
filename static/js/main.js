/* =========================================================
   Meowp — frontend logic
   Fully anonymous: a client token lives in localStorage and
   is sent with every write request. The server compares it
   against each cat's creator_token to grant edit/delete rights.
   ========================================================= */

(function () {
  "use strict";

  // ------------------------------------------------------------------
  // Anonymous client token (created once per browser)
  // ------------------------------------------------------------------
  const TOKEN_KEY = "meowp_client_token";

  function getClientToken() {
    let token = localStorage.getItem(TOKEN_KEY);
    if (!token) {
      token = "tok_" + cryptoRandom();
      localStorage.setItem(TOKEN_KEY, token);
    }
    return token;
  }

  function cryptoRandom() {
    if (window.crypto && window.crypto.randomUUID) {
      return window.crypto.randomUUID().replace(/-/g, "");
    }
    return Array.from({ length: 32 }, () => Math.floor(Math.random() * 16).toString(16)).join("");
  }

  const CLIENT_TOKEN = getClientToken();

  // ------------------------------------------------------------------
  // Status -> color mapping
  // ------------------------------------------------------------------
  const STATUS_COLORS = {
    Urgent: "#ff6f6f",
    Stray: "#ffd76e",
    Adopted: "#6fe0a8",
  };

  function statusClass(status) {
    return "status-" + (status || "stray").toLowerCase();
  }

  // ------------------------------------------------------------------
  // Toast helper
  // ------------------------------------------------------------------
  const toastEl = document.getElementById("toast");
  let toastTimer = null;
  function showToast(message, isError) {
    toastEl.textContent = message;
    toastEl.style.background = isError ? "#c0392b" : "";
    toastEl.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove("show"), 3200);
  }

  // ------------------------------------------------------------------
  // Map init
  // ------------------------------------------------------------------
  const DEFAULT_CENTER = [-7.9666, 112.6326]; // Malang, Indonesia — cat capital vibes
  const map = L.map("map", { zoomControl: true }).setView(DEFAULT_CENTER, 14);

  L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    maxZoom: 19,
  }).addTo(map);

  // Layer registries keyed by cat id so we can update/remove precisely
  const markerLayers = new Map(); // catId -> L.Marker
  const circleLayers = new Map(); // catId -> L.Circle
  let catsById = new Map();

  function buildMarkerIcon(cat) {
    const html = `<div class="cat-marker ${statusClass(cat.status)}" style="background-image:url('${cat.photo_url}')"></div>`;
    return L.divIcon({
      html,
      className: "cat-marker-icon",
      iconSize: [54, 54],
      iconAnchor: [27, 27],
    });
  }

  function renderCat(cat) {
    const latlng = [cat.last_seen_latitude, cat.last_seen_longitude];
    const color = STATUS_COLORS[cat.status] || STATUS_COLORS.Stray;

    // Roaming radius circle (km -> meters)
    let circle = circleLayers.get(cat.id);
    if (circle) {
      circle.setLatLng(latlng);
      circle.setRadius(cat.roaming_radius * 1000);
      circle.setStyle({ color, fillColor: color });
    } else {
      circle = L.circle(latlng, {
        radius: cat.roaming_radius * 1000,
        color,
        weight: 1.5,
        fillColor: color,
        fillOpacity: 0.18,
      }).addTo(map);
      circleLayers.set(cat.id, circle);
    }

    // Marker
    let marker = markerLayers.get(cat.id);
    if (marker) {
      marker.setLatLng(latlng);
      marker.setIcon(buildMarkerIcon(cat));
    } else {
      marker = L.marker(latlng, { icon: buildMarkerIcon(cat) }).addTo(map);
      marker.on("click", () => openCatModal(cat.id));
      markerLayers.set(cat.id, marker);
    }
  }

  function removeCatLayers(catId) {
    const marker = markerLayers.get(catId);
    if (marker) { map.removeLayer(marker); markerLayers.delete(catId); }
    const circle = circleLayers.get(catId);
    if (circle) { map.removeLayer(circle); circleLayers.delete(catId); }
  }

  async function loadCats() {
    try {
      const res = await fetch("/api/cats");
      if (!res.ok) throw new Error("Failed to load cats");
      const cats = await res.json();
      catsById = new Map(cats.map((c) => [c.id, c]));
      cats.forEach(renderCat);
      applyFilters(); // re-apply any active search after a refresh
      return cats;
    } catch (err) {
      showToast("Could not load cats: " + err.message, true);
      return [];
    }
  }

  // ------------------------------------------------------------------
  // Legend toggle
  // ------------------------------------------------------------------
  const legendPanel = document.getElementById("legendPanel");
  document.getElementById("legendToggleBtn").addEventListener("click", () => {
    legendPanel.classList.toggle("hidden");
    searchBarWrapEl.classList.add("hidden"); // avoid overlapping popups
    searchToggleBtn.classList.remove("active");
  });

  // ------------------------------------------------------------------
  // Search popup toggle (click the 🔍 icon to reveal/hide the search
  // panel, the same way Google's search icon expands into a search box)
  // ------------------------------------------------------------------
  const searchToggleBtn = document.getElementById("searchToggleBtn");
  const searchBarWrapEl = document.getElementById("searchBarWrap");

  searchToggleBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    const isOpening = searchBarWrapEl.classList.contains("hidden");
    searchBarWrapEl.classList.toggle("hidden", !isOpening);
    searchToggleBtn.classList.toggle("active", isOpening);
    searchToggleBtn.setAttribute("aria-expanded", String(isOpening));
    legendPanel.classList.add("hidden"); // avoid overlapping popups
    if (isOpening) {
      document.getElementById("searchInput").focus();
    }
  });

  // Clicking outside the search popup closes it (but not clicks on the
  // toggle button itself, which is handled above).
  document.addEventListener("click", (e) => {
    if (
      !searchBarWrapEl.classList.contains("hidden") &&
      !e.target.closest("#searchBarWrap") &&
      !e.target.closest("#searchToggleBtn")
    ) {
      searchBarWrapEl.classList.add("hidden");
      searchToggleBtn.classList.remove("active");
      searchToggleBtn.setAttribute("aria-expanded", "false");
    }
  });

  // ------------------------------------------------------------------
  // Generic modal open/close helpers
  // ------------------------------------------------------------------
  function openOverlay(id) { document.getElementById(id).classList.remove("hidden"); }
  function closeOverlay(id) { document.getElementById(id).classList.add("hidden"); }

  document.querySelectorAll("[data-close-modal]").forEach((btn) => {
    btn.addEventListener("click", () => closeOverlay(btn.getAttribute("data-close-modal")));
  });

  // ------------------------------------------------------------------
  // Cat Rate Card modal
  // ------------------------------------------------------------------
  let activeCatId = null;

  function renderTags(tags) {
    const list = document.getElementById("modalTagsList");
    list.innerHTML = "";
    if (!tags || tags.length === 0) {
      list.innerHTML = '<span class="tags-empty">No tags yet — be the first to name this cat!</span>';
      return;
    }
    tags.forEach((t) => {
      const chip = document.createElement("span");
      chip.className = "tag-chip";
      chip.textContent = t.tag;
      const votes = document.createElement("span");
      votes.className = "votes";
      votes.textContent = `x${t.votes}`;
      chip.appendChild(votes);
      list.appendChild(chip);
    });
  }

  function formatRelativeTime(iso) {
    if (!iso) return "unknown";
    const then = new Date(iso);
    const diffMs = Date.now() - then.getTime();
    const mins = Math.floor(diffMs / 60000);
    if (mins < 1) return "just now";
    if (mins < 60) return `${mins}m ago`;
    const hours = Math.floor(mins / 60);
    if (hours < 24) return `${hours}h ago`;
    const days = Math.floor(hours / 24);
    return `${days}d ago`;
  }

  function openCatModal(catId) {
    const cat = catsById.get(catId);
    if (!cat) return;
    activeCatId = catId;

    document.getElementById("modalPhoto").src = cat.photo_url;
    const badge = document.getElementById("modalStatusBadge");
    badge.textContent = cat.status;
    badge.className = "status-badge " + statusClass(cat.status);

    const headline = cat.tags && cat.tags.length ? cat.tags[0].tag : "Unnamed cat";
    document.getElementById("modalTagsHeadline").textContent = headline;
    document.getElementById("modalDescription").textContent = cat.description || "No description provided.";
    document.getElementById("modalRadius").textContent = cat.roaming_radius;
    document.getElementById("modalUpdatedAt").textContent = formatRelativeTime(cat.updated_at);

    renderTags(cat.tags);

    const isOwner = cat.creator_token === CLIENT_TOKEN;
    document.getElementById("ownerActions").classList.toggle("hidden", !isOwner);

    openOverlay("catModalOverlay");
  }

  document.getElementById("addTagForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!activeCatId) return;
    const input = document.getElementById("newTagInput");
    const tag = input.value.trim();
    if (!tag) return;

    try {
      const res = await fetch(`/api/cats/${activeCatId}/tags`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tag }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Could not add tag");
      const cat = catsById.get(activeCatId);
      cat.tags = data.tags;
      renderTags(cat.tags);
      if (!document.getElementById("modalTagsHeadline").textContent || cat.tags.length === 1) {
        document.getElementById("modalTagsHeadline").textContent = cat.tags[0].tag;
      }
      input.value = "";
      showToast("Tag added! 🏷️");
    } catch (err) {
      showToast(err.message, true);
    }
  });

  // ------------------------------------------------------------------
  // Delete cat (owner only — server re-validates token)
  // ------------------------------------------------------------------
  document.getElementById("deleteCatBtn").addEventListener("click", async () => {
    if (!activeCatId) return;
    if (!confirm("Remove this cat report? This cannot be undone.")) return;
    try {
      const res = await fetch(`/api/cats/${activeCatId}`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ creator_token: CLIENT_TOKEN }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Could not delete");
      removeCatLayers(activeCatId);
      catsById.delete(activeCatId);
      closeOverlay("catModalOverlay");
      showToast("Report removed.");
    } catch (err) {
      showToast(err.message, true);
    }
  });

  // ------------------------------------------------------------------
  // Edit cat (owner only) — reuse the report form in "edit" mode
  // ------------------------------------------------------------------
  const reportForm = document.getElementById("reportCatForm");
  const editCatIdInput = document.getElementById("editCatId");
  const pickedLocationDisplay = document.getElementById("pickedLocationDisplay");
  const radiusInput = document.getElementById("radiusInput");
  const radiusValueLabel = document.getElementById("radiusValueLabel");
  const reportFormTitle = document.getElementById("reportFormTitle");
  const submitReportBtn = document.getElementById("submitReportBtn");

  let pickedLatLng = null;
  // pickingMode: null | "new" | "edit" | "update"
  // The report/edit form modal is HIDDEN while picking, since it would
  // otherwise sit on top of the map and swallow the click.
  let pickingMode = null;
  const locationPickBanner = document.getElementById("locationPickBanner");
  const locationPickBannerText = document.getElementById("locationPickBannerText");

  radiusInput.addEventListener("input", () => {
    radiusValueLabel.textContent = radiusInput.value;
  });

  let resumeFormAfterPick = false;

  function startPicking(mode, bannerText) {
    resumeFormAfterPick = !document.getElementById("reportModalOverlay").classList.contains("hidden");
    pickingMode = mode;
    closeOverlay("reportModalOverlay");
    closeOverlay("catModalOverlay");
    map.getContainer().classList.add("map-picking");
    locationPickBannerText.textContent = bannerText;
    locationPickBanner.classList.remove("hidden");
  }

  function stopPicking() {
    pickingMode = null;
    map.getContainer().classList.remove("map-picking");
    locationPickBanner.classList.add("hidden");
  }

  document.getElementById("editCatBtn").addEventListener("click", () => {
    const cat = catsById.get(activeCatId);
    if (!cat) return;

    editCatIdInput.value = cat.id;
    reportFormTitle.textContent = "Edit Cat Report ✏️";
    submitReportBtn.textContent = "Save Changes";
    document.getElementById("statusSelect").value = cat.status;
    document.getElementById("descriptionInput").value = cat.description || "";
    radiusInput.value = cat.roaming_radius;
    radiusValueLabel.textContent = cat.roaming_radius;
    pickedLatLng = { lat: cat.last_seen_latitude, lng: cat.last_seen_longitude };
    pickedLocationDisplay.textContent = `Current location (${pickedLatLng.lat.toFixed(5)}, ${pickedLatLng.lng.toFixed(5)})`;
    pickedLocationDisplay.classList.add("picked");

    closeOverlay("catModalOverlay");
    openOverlay("reportModalOverlay");
  });

  document.getElementById("changeLocationBtn").addEventListener("click", () => {
    startPicking(editCatIdInput.value ? "edit" : "new", "📍 Click the map to set this cat's location");
  });

  // ------------------------------------------------------------------
  // Report New Cat button — pick location on the map FIRST, then open
  // the form (the form modal would otherwise block map clicks).
  // ------------------------------------------------------------------
  document.getElementById("reportCatBtn").addEventListener("click", () => {
    resetReportForm();
    reportFormTitle.textContent = "Report a Cat 🐾";
    submitReportBtn.textContent = "Submit Report";
    startPicking("new", "📍 Click the map to set the cat's last known location");
  });

  function resetReportForm() {
    reportForm.reset();
    editCatIdInput.value = "";
    pickedLatLng = null;
    pickedLocationDisplay.textContent = "No location selected yet.";
    pickedLocationDisplay.classList.remove("picked");
    radiusValueLabel.textContent = radiusInput.value;
  }

  // Map click routes to whichever picking flow is currently active.
  map.on("click", async (e) => {
    if (pickingMode === "new" || pickingMode === "edit") {
      pickedLatLng = e.latlng;
      pickedLocationDisplay.textContent = `Location set: ${e.latlng.lat.toFixed(5)}, ${e.latlng.lng.toFixed(5)}`;
      pickedLocationDisplay.classList.add("picked");
      stopPicking();
      openOverlay("reportModalOverlay");
      resumeFormAfterPick = false;
      return;
    }

    if (pickingMode === "update" && activeCatId) {
      const catId = activeCatId;
      stopPicking();
      await submitLocationUpdate(catId, e.latlng);
    }
  });

  reportForm.addEventListener("submit", async (e) => {
    e.preventDefault();

    const editingId = editCatIdInput.value;
    if (!pickedLatLng) {
      showToast("Please click a location on the map first.", true);
      return;
    }

    const formData = new FormData(reportForm);
    formData.set("last_seen_latitude", pickedLatLng.lat);
    formData.set("last_seen_longitude", pickedLatLng.lng);
    formData.set("creator_token", CLIENT_TOKEN);

    try {
      let res, data;
      if (editingId) {
        res = await fetch(`/api/cats/${editingId}`, { method: "PUT", body: formData });
      } else {
        res = await fetch("/api/cats", { method: "POST", body: formData });
      }
      data = await res.json();
      if (!res.ok) throw new Error(data.error || "Something went wrong");

      catsById.set(data.id, data);
      renderCat(data);
      closeOverlay("reportModalOverlay");
      resetReportForm();
      showToast(editingId ? "Report updated! ✅" : "Thanks for the report! 🐾");
    } catch (err) {
      showToast(err.message, true);
    }
  });

  // ------------------------------------------------------------------
  // Update Location flow (any anonymous visitor may do this)
  // ------------------------------------------------------------------
  document.getElementById("updateLocationBtn").addEventListener("click", () => {
    if (!activeCatId) return;
    startPicking("update", "📍 Click the map where you just spotted this cat");
  });

  document.getElementById("cancelLocationPick").addEventListener("click", () => {
    const wasResuming = resumeFormAfterPick && (pickingMode === "new" || pickingMode === "edit");
    stopPicking();
    if (wasResuming) openOverlay("reportModalOverlay");
  });

  async function submitLocationUpdate(catId, latlng) {
    try {
      const res = await fetch(`/api/cats/${catId}/location`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ last_seen_latitude: latlng.lat, last_seen_longitude: latlng.lng }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Could not update location");
      catsById.set(catId, data);
      renderCat(data);
      showToast("Location updated! Roaming radius recentered. 📍");
    } catch (err) {
      showToast(err.message, true);
    }
  }

  // ------------------------------------------------------------------
  // Search: by hashtag/name, by place name (geocoded), or by status
  // ------------------------------------------------------------------
  const searchInput = document.getElementById("searchInput");
  const statusFilter = document.getElementById("statusFilter");
  const searchBtn = document.getElementById("searchBtn");
  const clearSearchBtn = document.getElementById("clearSearchBtn");
  const searchResultsText = document.getElementById("searchResultsText");
  const placeSuggestions = document.getElementById("placeSuggestions");

  let hiddenCatIds = new Set(); // cats currently filtered out of view

  function haversineKm(lat1, lon1, lat2, lon2) {
    const R = 6371;
    const dLat = ((lat2 - lat1) * Math.PI) / 180;
    const dLon = ((lon2 - lon1) * Math.PI) / 180;
    const a =
      Math.sin(dLat / 2) ** 2 +
      Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(a));
  }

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
      const shouldShow = visibleIds === null || visibleIds.has(id);
      if (!shouldShow) hiddenCatIds.add(id);

      if (marker) {
        if (shouldShow && !map.hasLayer(marker)) marker.addTo(map);
        if (!shouldShow && map.hasLayer(marker)) map.removeLayer(marker);
      }
      if (circle) {
        if (shouldShow && !map.hasLayer(circle)) circle.addTo(map);
        if (!shouldShow && map.hasLayer(circle)) map.removeLayer(circle);
      }
    });
  }

  function applyFilters() {
    // Re-applies whatever search is currently typed, e.g. after a data refresh.
    const query = searchInput.value.trim();
    const status = statusFilter.value;
    if (!query && !status) {
      setVisibleCats(null);
      searchResultsText.classList.add("hidden");
      clearSearchBtn.classList.add("hidden");
      return;
    }
    performSearch(false);
  }

  async function performSearch(recenterMap) {
    const query = searchInput.value.trim();
    const status = statusFilter.value;

    if (!query && !status) {
      setVisibleCats(null);
      searchResultsText.classList.add("hidden");
      clearSearchBtn.classList.add("hidden");
      return;
    }

    clearSearchBtn.classList.remove("hidden");

    let candidates = Array.from(catsById.values());
    if (status) candidates = candidates.filter((c) => c.status === status);

    if (!query) {
      const ids = new Set(candidates.map((c) => c.id));
      setVisibleCats(ids);
      searchResultsText.textContent = `${ids.size} cat${ids.size === 1 ? "" : "s"} match "${status}"`;
      searchResultsText.classList.remove("hidden");
      return;
    }

    // 1) Try matching hashtags / description first.
    const textMatches = candidates.filter((c) => textMatchesCat(c, query));
    if (textMatches.length > 0) {
      const ids = new Set(textMatches.map((c) => c.id));
      setVisibleCats(ids);
      searchResultsText.textContent = `${ids.size} cat${ids.size === 1 ? "" : "s"} found for "${query}"`;
      searchResultsText.classList.remove("hidden");
      if (recenterMap) {
        const bounds = L.latLngBounds(textMatches.map((c) => [c.last_seen_latitude, c.last_seen_longitude]));
        map.fitBounds(bounds, { maxZoom: 16, padding: [60, 60] });
      }
      return;
    }

    // 2) No tag/description match — try treating the query as a place name.
    searchResultsText.textContent = `Looking up "${query}"...`;
    searchResultsText.classList.remove("hidden");

    try {
      const geoRes = await fetch(
        `https://nominatim.openstreetmap.org/search?format=json&limit=1&q=${encodeURIComponent(query)}`,
        { headers: { Accept: "application/json" } }
      );
      const geoData = await geoRes.json();
      if (!geoData || geoData.length === 0) {
        setVisibleCats(new Set());
        searchResultsText.textContent = `No hashtag, cat, or place found for "${query}".`;
        return;
      }

      const place = geoData[0];
      const lat = parseFloat(place.lat);
      const lon = parseFloat(place.lon);
      const NEARBY_KM = 5;

      const nearby = candidates.filter((c) => haversineKm(lat, lon, c.last_seen_latitude, c.last_seen_longitude) <= NEARBY_KM);
      const ids = new Set(nearby.map((c) => c.id));
      setVisibleCats(ids);

      if (recenterMap) map.setView([lat, lon], nearby.length ? 15 : 13);

      searchResultsText.textContent =
        nearby.length > 0
          ? `${nearby.length} cat${nearby.length === 1 ? "" : "s"} found near "${place.display_name.split(",")[0]}"`
          : `No cats reported near "${place.display_name.split(",")[0]}" yet.`;
    } catch (err) {
      searchResultsText.textContent = `Search failed: ${err.message}`;
    }
  }

  searchBtn.addEventListener("click", () => {
    hideSuggestions();
    performSearch(true);
  });
  statusFilter.addEventListener("change", () => performSearch(true));

  clearSearchBtn.addEventListener("click", () => {
    searchInput.value = "";
    statusFilter.value = "";
    setVisibleCats(null);
    searchResultsText.classList.add("hidden");
    clearSearchBtn.classList.add("hidden");
    hideSuggestions();
  });

  // ------------------------------------------------------------------
  // Place autocomplete — as the user types, suggest matching places
  // (many places share the same name but sit at different coordinates,
  // so showing several candidates lets the user pick the right one).
  // ------------------------------------------------------------------
  const SUGGEST_DEBOUNCE_MS = 350;
  const SUGGEST_MIN_CHARS = 3;
  let suggestDebounceTimer = null;
  let suggestAbortController = null;
  let currentSuggestions = [];
  let activeSuggestionIndex = -1;

  function hideSuggestions() {
    placeSuggestions.classList.add("hidden");
    placeSuggestions.innerHTML = "";
    currentSuggestions = [];
    activeSuggestionIndex = -1;
  }

  function renderSuggestions(items) {
    placeSuggestions.innerHTML = "";
    if (items.length === 0) {
      placeSuggestions.innerHTML = '<li class="place-suggestion-empty">No matching places found.</li>';
      placeSuggestions.classList.remove("hidden");
      return;
    }
    items.forEach((place, idx) => {
      const li = document.createElement("li");
      li.className = "place-suggestion-item";
      li.dataset.index = String(idx);
      const mainName = place.display_name.split(",")[0];
      const subName = place.display_name.split(",").slice(1, 4).join(",").trim();
      li.innerHTML = `
        <span class="place-suggestion-icon">📍</span>
        <span>
          <div class="place-suggestion-main"></div>
          <div class="place-suggestion-sub"></div>
        </span>
      `;
      li.querySelector(".place-suggestion-main").textContent = mainName;
      li.querySelector(".place-suggestion-sub").textContent = subName;
      li.addEventListener("click", () => selectSuggestion(idx));
      placeSuggestions.appendChild(li);
    });
    placeSuggestions.classList.remove("hidden");
  }

  function highlightSuggestion(idx) {
    const items = placeSuggestions.querySelectorAll(".place-suggestion-item");
    items.forEach((el, i) => el.classList.toggle("active", i === idx));
    activeSuggestionIndex = idx;
  }

  function selectSuggestion(idx) {
    const place = currentSuggestions[idx];
    if (!place) return;
    searchInput.value = place.display_name.split(",")[0];
    hideSuggestions();
    goToPlace(place);
  }

  async function fetchPlaceSuggestions(query) {
    if (suggestAbortController) suggestAbortController.abort();
    suggestAbortController = new AbortController();

    placeSuggestions.innerHTML = '<li class="place-suggestion-loading">Searching places...</li>';
    placeSuggestions.classList.remove("hidden");

    try {
      const res = await fetch(
        `https://nominatim.openstreetmap.org/search?format=json&addressdetails=0&limit=6&q=${encodeURIComponent(query)}`,
        { headers: { Accept: "application/json" }, signal: suggestAbortController.signal }
      );
      const data = await res.json();
      currentSuggestions = data || [];
      activeSuggestionIndex = -1;
      renderSuggestions(currentSuggestions);
    } catch (err) {
      if (err.name !== "AbortError") {
        placeSuggestions.innerHTML = '<li class="place-suggestion-empty">Could not load suggestions.</li>';
      }
    }
  }

  function goToPlace(place) {
    const lat = parseFloat(place.lat);
    const lon = parseFloat(place.lon);
    const NEARBY_KM = 5;

    let candidates = Array.from(catsById.values());
    if (statusFilter.value) candidates = candidates.filter((c) => c.status === statusFilter.value);
    const nearby = candidates.filter((c) => haversineKm(lat, lon, c.last_seen_latitude, c.last_seen_longitude) <= NEARBY_KM);

    setVisibleCats(new Set(nearby.map((c) => c.id)));
    map.setView([lat, lon], nearby.length ? 15 : 13);

    clearSearchBtn.classList.remove("hidden");
    searchResultsText.classList.remove("hidden");
    searchResultsText.textContent =
      nearby.length > 0
        ? `${nearby.length} cat${nearby.length === 1 ? "" : "s"} found near "${place.display_name.split(",")[0]}"`
        : `No cats reported near "${place.display_name.split(",")[0]}" yet.`;
  }

  searchInput.addEventListener("input", () => {
    const query = searchInput.value.trim();
    clearTimeout(suggestDebounceTimer);

    if (query.length < SUGGEST_MIN_CHARS) {
      hideSuggestions();
      return;
    }

    suggestDebounceTimer = setTimeout(() => fetchPlaceSuggestions(query), SUGGEST_DEBOUNCE_MS);
  });

  searchInput.addEventListener("keydown", (e) => {
    const visible = !placeSuggestions.classList.contains("hidden") && currentSuggestions.length > 0;

    if (visible && e.key === "ArrowDown") {
      e.preventDefault();
      highlightSuggestion(Math.min(activeSuggestionIndex + 1, currentSuggestions.length - 1));
      return;
    }
    if (visible && e.key === "ArrowUp") {
      e.preventDefault();
      highlightSuggestion(Math.max(activeSuggestionIndex - 1, 0));
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      if (visible && activeSuggestionIndex >= 0) {
        selectSuggestion(activeSuggestionIndex);
      } else {
        hideSuggestions();
        performSearch(true);
      }
      return;
    }
    if (e.key === "Escape") {
      hideSuggestions();
    }
  });

  document.addEventListener("click", (e) => {
    if (!e.target.closest("#searchBarWrap")) hideSuggestions();
  });

  // ------------------------------------------------------------------
  // Boot
  // ------------------------------------------------------------------
  loadCats();
})();
