import { distance, bearing, inside, nearestPoint, parseCoordinates, parseCoordinate, tilesInCircle, project } from "./geo.js";
import { findPlaces, parseMapLink } from "./places.js";
import { lookUp } from "./details.js";
import { age, findPhotos, fullDate, monthYear, photoDateAt, photoShares } from "./dates.js";
import { toKml } from "./kml.js";

const TILE_URL = "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}";
// Browsers limit connections per server, so the scan uses both of Esri's addresses.
const SCAN_URLS = [TILE_URL, TILE_URL.replace("//server.", "//services.")];
const OVERPASS = [
  "https://overpass-api.de/api/interpreter",
  "https://overpass.private.coffee/api/interpreter",
  "https://maps.mail.ru/osm/tools/overpass/api/interpreter",
];
const SCAN_ZOOM = 19;
const MAX_RADIUS_KM = 25;
const MAX_SCAN_KM = 5;
const MAX_MAPPED = 4000;
const MERGE_METRES = 12; // shapes closer than this are one place
const REFRESH_MS = 10 * 60 * 1000;
const PAGE = 50;

const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
};
const number = (n, digits = 0) => n.toLocaleString("en", { maximumFractionDigits: digits });
const plural = (n, word) => `${number(n)} ${word}${n === 1 ? "" : "s"}`;

/* ---------- State ---------- */

const state = {
  search: null, // { lat, lon, radius (metres), name }
  mapped: [],
  mappedStatus: "idle",
  mappedCut: false,
  shapes: [],
  scan: null, // { status, stats, started, ... }
  photos: null, // satellite photos under the circle; null until loaded
  photoShares: [],
  shown: PAGE,
  selected: null,
  tab: null, // chosen list; null picks one automatically
  removed: new Set(readRemoved()),
};
let searchId = 0;
let scanId = 0;
let refreshTimer;

function readRemoved() {
  try {
    return JSON.parse(localStorage.getItem("solar-removed")) || [];
  } catch {
    return [];
  }
}
function saveRemoved() {
  try {
    localStorage.setItem("solar-removed", JSON.stringify([...state.removed]));
  } catch {
    /* Private browsing: removals last for this visit only. */
  }
}

/* ---------- Map ---------- */

const map = L.map("map", { preferCanvas: true, zoomControl: false }).setView([22, 60], 3);
L.control.zoom({ position: "topright" }).addTo(map);

const NO_IMAGERY_BYTES = 2521; // size of Esri's "Map data not yet available" tile

/* Draw a satellite tile. Where no close-up exists, enlarge the nearest wider view instead. */
async function drawTile(canvas, z, x, y) {
  for (let up = 0; up <= 6 && z - up >= 0; up++) {
    const scale = 2 ** up;
    const url = TILE_URL.replace("{z}", z - up).replace("{x}", Math.floor(x / scale)).replace("{y}", Math.floor(y / scale));
    const response = await fetch(url);
    if (response.status === 404) continue;
    if (!response.ok) throw new Error(`Satellite tile failed (${response.status})`);
    const blob = await response.blob();
    if (blob.size === NO_IMAGERY_BYTES) continue;
    const image = await createImageBitmap(blob);
    const size = 256 / scale;
    canvas.getContext("2d").drawImage(image, (x % scale) * size, (y % scale) * size, size, size, 0, 0, 256, 256);
    image.close();
    return;
  }
}

const SatelliteLayer = L.GridLayer.extend({
  createTile({ x, y, z }, done) {
    const canvas = el("canvas", { width: 256, height: 256 });
    drawTile(canvas, z, x, y).then(() => done(null, canvas), (error) => done(error, canvas));
    return canvas;
  },
});
const satellite = new SatelliteLayer({
  maxNativeZoom: 19,
  maxZoom: 21,
  attribution: "Imagery © Esri, Vantor, Earthstar Geographics",
}).addTo(map);
const streets = L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
  maxNativeZoom: 19,
  maxZoom: 21,
  attribution: "© OpenStreetMap contributors",
});
const labels = L.tileLayer(
  "https://services.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}",
  { maxNativeZoom: 19, maxZoom: 21 },
).addTo(map);
L.control.layers({ Satellite: satellite, Streets: streets }, { "Place names": labels }, { position: "topright" }).addTo(map);
map.attributionControl.addAttribution(
  'Solar data © <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> · Search by <a href="https://photon.komoot.io">Photon</a> and <a href="https://www.esri.com">Esri</a> · Detector by <a href="https://huggingface.co/Muemmel/solar-pv-segmentation-brandenburg">Muemmel</a>, CC BY 4.0',
);
L.control.scale({ position: "topleft", imperial: false }).addTo(map);

const legend = L.control({ position: "bottomright" });
legend.onAdd = () => {
  const box = el("div", { className: "legend" });
  box.append(
    el("div", { className: "mapped" }, el("i"), "Listed site"),
    el("div", { className: "spotted" }, el("i"), "Found in photo"),
    el("div", { className: "both" }, el("i"), "Both"),
  );
  return box;
};
legend.addTo(map);

const layer = L.layerGroup().addTo(map);
let circle = null;
let centre = null;
const popup = L.popup({ maxWidth: 300, maxHeight: 420 });
popup.on("remove", () => {
  state.selected = null;
  markSelected();
});

map.on("click", (event) => {
  // A click on a panel is handled by that panel.
  if (event.originalEvent._solar) return;
  const { lat, lng } = event.latlng.wrap();
  setCoordinates(lat, lng);
  $("place").value = "";
  showPlaceNote(null);
});

/* ---------- Search form ---------- */

function setCoordinates(lat, lon) {
  $("lat").value = lat.toFixed(5);
  $("lon").value = lon.toFixed(5);
  drawArea();
}

function readForm() {
  const lat = parseCoordinate($("lat").value, "lat");
  const lon = parseCoordinate($("lon").value, "lon");
  const radius = Number($("radius").value);
  return {
    lat,
    lon,
    radius: radius * 1000,
    validPoint: lat !== null && lon !== null,
    validRadius: radius >= 0.2 && radius <= MAX_RADIUS_KM,
  };
}

function drawArea(fit = false) {
  const { lat, lon, radius, validPoint, validRadius } = readForm();
  updateEstimate();
  if (!validPoint) return;
  if (!centre) {
    const icon = L.divIcon({ className: "", html: '<div class="centre"></div>', iconSize: [22, 22] });
    centre = L.marker([lat, lon], { icon, draggable: true, title: "Search centre. Drag to move.", alt: "Search centre" }).addTo(map);
    centre.on("drag", () => circle?.setLatLng(centre.getLatLng()));
    centre.on("dragend", () => {
      const point = centre.getLatLng().wrap();
      setCoordinates(point.lat, point.lng);
      $("place").value = "";
      showPlaceNote(null);
    });
  }
  centre.setLatLng([lat, lon]);
  if (!validRadius) return;
  if (!circle) circle = L.circle([lat, lon], { radius, color: "#fff", weight: 2, dashArray: "6 6", fill: false, interactive: false }).addTo(map);
  circle.setLatLng([lat, lon]).setRadius(radius);
  if (fit) map.fitBounds(circle.getBounds(), { padding: [20, 20] });
}

function updateEstimate() {
  const { lat, radius, validPoint, validRadius } = readForm();
  const box = $("estimate");
  if (!$("scan-toggle").checked || !validRadius) {
    box.textContent = "";
    return;
  }
  const scanRadius = Math.min(radius, MAX_SCAN_KM * 1000);
  const tileSize = (40075016.686 / 2 ** SCAN_ZOOM) * Math.cos(((validPoint ? lat : 20) * Math.PI) / 180);
  const tiles = (Math.PI * scanRadius ** 2) / tileSize ** 2;
  const speed = state.scan?.speed || 33;
  const parts = [`Scanning ${number(scanRadius / 1000, 1)} km takes ${duration(tiles / speed)}. Results appear as it goes.`];
  if (radius > scanRadius) parts.push(`The photo scan covers the nearest ${MAX_SCAN_KM} km only.`);
  box.textContent = parts.join(" ");
}

function duration(seconds) {
  if (seconds < 50) return "under a minute";
  const minutes = Math.round(seconds / 60);
  return `about ${plural(Math.max(1, minutes), "minute")}`;
}

for (const id of ["lat", "lon"]) $(id).addEventListener("input", () => showPlaceNote(null));
for (const id of ["lat", "lon", "radius"]) $(id).addEventListener("change", () => drawArea(true));
$("radius").addEventListener("input", updateEstimate);
$("scan-toggle").addEventListener("change", updateEstimate);

function showFormError(message, field) {
  $("form-error").textContent = message;
  $("form-error").hidden = !message;
  if (field) $(field).focus();
}

$("locate").addEventListener("click", () => {
  showFormError("");
  if (!navigator.geolocation) return showFormError("This browser can't share your location. Type a place instead.");
  $("locate").disabled = true;
  navigator.geolocation.getCurrentPosition(
    ({ coords }) => {
      $("locate").disabled = false;
      $("place").value = "";
      showPlaceNote(null);
      setCoordinates(coords.latitude, coords.longitude);
      drawArea(true);
    },
    () => {
      $("locate").disabled = false;
      showFormError("Your location wasn't shared. Type a place or click the map instead.", "place");
    },
    { enableHighAccuracy: true, timeout: 15000 },
  );
});

/* ---------- Place suggestions ---------- */

let suggestions = [];
let active = -1;
let suggestTimer;
let suggestRequest = 0;

function renderSuggestions(items) {
  suggestions = items;
  active = -1;
  $("suggestions").replaceChildren(
    ...items.map((item, i) => {
      const li = el("li", { id: `suggestion-${i}`, role: "option" }, item.name, el("small", { textContent: item.detail }));
      li.setAttribute("aria-selected", "false");
      li.addEventListener("pointerdown", (event) => {
        event.preventDefault();
        choosePlace(item);
      });
      return li;
    }),
  );
  $("suggestions").hidden = !items.length;
  $("place").setAttribute("aria-expanded", String(items.length > 0));
  $("place").removeAttribute("aria-activedescendant");
}

function closeSuggestions() {
  clearTimeout(suggestTimer);
  suggestRequest++;
  renderSuggestions([]);
}

function choosePlace(item) {
  closeSuggestions();
  // Keep the visitor's own words when the match is only approximate.
  if (!item.missing?.length) $("place").value = [item.name, item.detail].filter(Boolean).join(", ");
  showFormError("");
  setCoordinates(item.lat, item.lon);
  drawArea(true);
  showPlaceNote(item);
}

/* Say plainly when only part of an address could be placed. */
function showPlaceNote(item) {
  const missing = item?.missing || [];
  $("place-note").hidden = !missing.length;
  if (missing.length) {
    $("place-note").textContent = `Not on the map: ${missing.join(", ")}. The pin is at the closest match, ${item.name}. Drag it to the exact spot if you need to, then search again.`;
  }
}

$("place").addEventListener("input", () => {
  clearTimeout(suggestTimer);
  const text = $("place").value.trim();
  // The old coordinates belong to the old text.
  $("lat").value = $("lon").value = "";
  showPlaceNote(null);
  const typed = parseCoordinates(text) || parseMapLink(text);
  if (typed) {
    closeSuggestions();
    setCoordinates(typed.lat, typed.lon);
    return;
  }
  const request = ++suggestRequest;
  if (text.length < 3 || /^https?:/i.test(text)) return renderSuggestions([]);
  suggestTimer = setTimeout(async () => {
    const items = await findPlaces(text).catch(() => []);
    if (request === suggestRequest) renderSuggestions(items);
  }, 400);
});
$("place").addEventListener("blur", closeSuggestions);
$("place").addEventListener("keydown", (event) => {
  if (!suggestions.length) return;
  if (event.key === "Escape") closeSuggestions();
  else if (event.key === "Enter" && active >= 0) {
    event.preventDefault();
    choosePlace(suggestions[active]);
  } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    active = (active + (event.key === "ArrowDown" ? 1 : -1) + suggestions.length) % suggestions.length;
    [...$("suggestions").children].forEach((li, i) => li.setAttribute("aria-selected", String(i === active)));
    $("place").setAttribute("aria-activedescendant", `suggestion-${active}`);
  }
});

$("search").addEventListener("submit", async (event) => {
  event.preventDefault();
  closeSuggestions();
  showFormError("");
  const text = $("place").value.trim();
  if (!$("lat").value.trim() && !$("lon").value.trim() && text) {
    if (/^https?:/i.test(text)) {
      return showFormError("This link doesn't contain coordinates. Open it, then copy the full link from the browser's address bar.", "place");
    }
    $("submit").disabled = true;
    try {
      const [first] = await findPlaces(text, { limit: 1, thorough: true });
      if (!first) return showFormError(`No place found for "${text}". Try the area or town name, paste a Google Maps link, or click the map.`, "place");
      choosePlace(first);
    } catch {
      return showFormError("Place search isn't responding. Enter coordinates or click the map instead.", "lat");
    } finally {
      $("submit").disabled = false;
    }
  }
  const form = readForm();
  if (form.lat === null) return showFormError("Enter a latitude between -85 and 85, or type a place.", "lat");
  if (form.lon === null) return showFormError("Enter a longitude between -180 and 180.", "lon");
  if (!form.validRadius) return showFormError(`Enter a radius from 0.2 to ${MAX_RADIUS_KM} km.`, "radius");
  startSearch(form);
});

/* ---------- Search ---------- */

function startSearch({ lat, lon, radius }) {
  const id = ++searchId;
  stopWorker();
  Object.assign(state, {
    search: { lat, lon, radius },
    mapped: [],
    mappedStatus: "loading",
    mappedCut: false,
    shapes: [],
    scan: null,
    photos: null,
    photoShares: [],
    shown: PAGE,
    selected: null,
    tab: null,
  });
  map.closePopup();
  drawArea(true);
  $("results").hidden = false;
  render();
  if (matchMedia("(max-width: 800px)").matches) $("map").scrollIntoView({ behavior: "smooth" });

  loadMapped(id);
  loadPhotoDates(id);
  if ($("scan-toggle").checked) startScan();
  clearInterval(refreshTimer);
  refreshTimer = setInterval(() => {
    if (!document.hidden) loadMapped(id);
  }, REFRESH_MS);
}

async function loadMapped(id) {
  const { lat, lon, radius } = state.search;
  const near = `(around:${Math.round(radius)},${lat},${lon})`;
  const query = `[out:json][timeout:50];(nwr["generator:source"="solar"]${near};nwr["plant:source"="solar"]${near};);out meta geom ${MAX_MAPPED};`;
  for (const url of OVERPASS) {
    try {
      const response = await fetch(url, {
        method: "POST",
        body: new URLSearchParams({ data: query }),
        signal: AbortSignal.timeout(60000),
      });
      if (!response.ok) throw new Error(response.status);
      const data = await response.json();
      if (data.remark?.includes("error")) throw new Error(data.remark);
      if (id !== searchId) return;
      state.mapped = readMapped(data.elements);
      state.mappedCut = data.elements.length >= MAX_MAPPED;
      state.mappedStatus = "ready";
      render();
      return;
    } catch (error) {
      console.warn("Map data server failed, trying the next one", url, error);
      if (id !== searchId) return;
    }
  }
  if (state.mappedStatus !== "ready") state.mappedStatus = "failed";
  render();
}

/* Turn OpenStreetMap elements into places, folding a solar farm's rows into the farm. */
function readMapped(elements) {
  const { lat, lon } = state.search;
  const places = elements.map((e) => {
    const tags = e.tags || {};
    const rings = e.type === "way" && e.geometry
      ? [e.geometry.filter(Boolean).map((p) => [p.lat, p.lon])]
      : (e.members || []).filter((m) => m.geometry && m.role !== "inner").map((m) => m.geometry.filter(Boolean).map((p) => [p.lat, p.lon]));
    const outlines = rings.filter((ring) => ring.length > 2);
    const points = outlines.flat();
    let center = e.type === "node" ? [e.lat, e.lon] : null;
    if (!center && points.length) {
      const bounds = L.latLngBounds(points).getCenter();
      center = [bounds.lat, bounds.lng];
    } else if (!center && e.bounds) {
      center = [(e.bounds.minlat + e.bounds.maxlat) / 2, (e.bounds.minlon + e.bounds.maxlon) / 2];
    }
    if (!center) return null;
    const plant = tags.power === "plant" || Boolean(tags["plant:source"]);
    const heater = tags["generator:method"] === "thermal" || tags["generator:type"] === "solar_thermal_collector";
    const roof = tags.location === "roof" || tags["generator:place"] === "roof";
    const output = tags["plant:output:electricity"] || tags["generator:output:electricity"];
    return {
      id: `osm/${e.type}/${e.id}`,
      kind: "mapped",
      plant,
      name: tags["name:en"] || tags.name || (plant ? "Solar farm" : heater ? "Solar water heater" : roof ? "Rooftop solar panels" : "Solar panels"),
      operator: tags.operator || "",
      output: output && output !== "yes" ? output : "",
      center,
      outlines,
      area: outlines.reduce((sum, ring) => sum + ringArea(ring), 0),
      link: `https://www.openstreetmap.org/${e.type}/${e.id}`,
      parts: 0,
      edited: e.timestamp ? new Date(e.timestamp) : null,
    };
  }).filter(Boolean);

  const plants = places.filter((p) => p.plant && p.outlines.length);
  return places.filter((place) => {
    if (place.plant) return true;
    const farm = plants.find((p) => p.outlines.some((ring) => inside(place.center, ring)));
    if (farm) farm.parts++;
    return !farm;
  }).map((place) => locate(place, lat, lon));
}

/* Distance and direction to the nearest edge, so a big farm next door reads as next door. */
function locate(place, lat, lon) {
  if (place.outlines.some((ring) => inside([lat, lon], ring))) return { ...place, distance: 0, direction: "" };
  const target = place.outlines.length ? nearestPoint([lat, lon], place.outlines) : place.center;
  return { ...place, distance: distance([lat, lon], target), direction: bearing([lat, lon], target) };
}

function ringArea(ring) {
  const kx = 111320 * Math.cos((ring[0][0] * Math.PI) / 180);
  let sum = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    sum += (ring[j][1] - ring[0][1]) * (ring[i][0] - ring[0][0]) - (ring[i][1] - ring[0][1]) * (ring[j][0] - ring[0][0]);
  }
  return Math.abs(sum / 2) * kx * 111320;
}

async function loadPhotoDates(id) {
  const { lat, lon, radius } = state.search;
  const circle = { lat, lon, radius: Math.min(radius, MAX_SCAN_KM * 1000) };
  const photos = await findPhotos(circle, SCAN_ZOOM).catch(() => []); // the dates are an extra; carry on without them
  if (id !== searchId) return;
  state.photos = photos;
  state.photoShares = photoShares(photos, circle);
  render();
}

/* ---------- Satellite photo scan ---------- */

let worker = null;

function stopWorker() {
  scanId++;
  worker?.postMessage({ type: "stop" });
}

function startScan() {
  const { lat, lon, radius } = state.search;
  const scanRadius = Math.min(radius, MAX_SCAN_KM * 1000);
  const tiles = tilesInCircle(lat, lon, scanRadius, SCAN_ZOOM);
  const id = ++scanId;
  state.shapes = [];
  state.scan = { status: "loading", radius: scanRadius, stats: { done: 0, total: tiles.length, missing: 0, failed: 0 } };
  if (!worker) {
    worker = new Worker("detector-worker.js");
    worker.addEventListener("message", ({ data }) => onScanMessage(data));
    worker.addEventListener("error", (event) => {
      if (!state.scan) return;
      worker = null;
      Object.assign(state.scan, { status: "error", message: event.message || "The scanner could not start." });
      render();
    });
  }
  worker.postMessage({ type: "scan", id, tiles, zoom: SCAN_ZOOM, tileUrls: SCAN_URLS });
  render();
}

function onScanMessage(message) {
  if (message.id !== scanId || !state.scan) return;
  const scan = state.scan;
  if (message.type === "download") Object.assign(scan, { loaded: message.loaded, size: message.total });
  if (message.type === "starting") scan.loaded = scan.size = null;
  if (message.type === "ready") Object.assign(scan, { status: "running", device: message.device, started: performance.now() });
  if (message.type === "progress") {
    scan.stats = message.stats;
    scan.speed = message.stats.done / ((performance.now() - scan.started) / 1000);
    const { lat, lon } = state.search;
    for (const shape of message.shapes) {
      if (distance([lat, lon], shape.center) <= scan.radius) state.shapes.push(shape);
    }
  }
  if (message.type === "done") Object.assign(scan, { status: "done", stats: message.stats });
  if (message.type === "error") Object.assign(scan, { status: "error", message: message.message });
  scheduleRender();
}

$("scan-button").addEventListener("click", () => {
  if (["loading", "running"].includes(state.scan.status)) {
    stopWorker();
    state.scan.status = "stopped";
    render();
  } else startScan();
});

/* Join neighbouring shapes (rows, or panels cut by a tile edge) into one place. */
function groupShapes(shapes) {
  if (!shapes.length) return [];
  const { lat, lon } = state.search;
  const kx = 111320 * Math.cos((lat * Math.PI) / 180);
  const boxes = shapes.map((s) => {
    const xs = s.outline.map((p) => p[1] * kx);
    const ys = s.outline.map((p) => p[0] * 111320);
    return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
  });
  const parent = shapes.map((_, i) => i);
  const root = (i) => {
    while (parent[i] !== i) i = parent[i] = parent[parent[i]];
    return i;
  };
  const order = shapes.map((_, i) => i).sort((a, b) => boxes[a][0] - boxes[b][0]);
  // A tile is under 80 m wide, so nothing further left than that can touch.
  for (let a = 0; a < order.length; a++) {
    const A = boxes[order[a]];
    for (let b = a + 1; b < order.length; b++) {
      const B = boxes[order[b]];
      if (B[0] > A[0] + 80 + MERGE_METRES) break;
      if (B[0] <= A[2] + MERGE_METRES && B[1] <= A[3] + MERGE_METRES && B[3] >= A[1] - MERGE_METRES) {
        parent[root(order[b])] = root(order[a]);
      }
    }
  }
  const groups = new Map();
  shapes.forEach((shape, i) => {
    const key = root(i);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(shape);
  });
  return [...groups.values()].map((members) => {
    const largest = members.reduce((a, b) => (b.area > a.area ? b : a));
    const peak = Math.max(...members.map((m) => m.peak));
    return locate({
      id: `spot/${largest.center.map((v) => v.toFixed(5)).join("/")}`,
      kind: "spotted",
      name: "Likely solar panels",
      match: peak >= 0.8 ? "Strong match" : peak >= 0.65 ? "Fair match" : "Weak match",
      peak,
      center: largest.center,
      outlines: members.map((m) => m.outline),
      area: members.reduce((sum, m) => sum + m.area, 0),
    }, lat, lon);
  });
}

/* ---------- Results ---------- */

let renderTimer;
function scheduleRender() {
  // Big result sets take longer to draw, so refresh them less often.
  renderTimer ??= setTimeout(render, state.shapes.length > 1500 ? 2000 : 400);
}

let visible = []; // the open list
let everything = []; // all lists, as drawn on the map

const LISTS = ["listed", "photo", "both"];
const MATCH_METRES = 12; // photo and map positions differ by a few metres

/* Pair photo matches with listed sites, and sort both into the three lists. */
function collect() {
  const minPeak = Number($("sensitivity").value);
  const isRemoved = (p) => state.removed.has(p.id);
  const allPhoto = groupShapes(state.shapes.filter((s) => s.peak >= minPeak));
  const mapped = state.mapped.filter((p) => !isRemoved(p));
  const boxes = mapped.map((m) => L.latLngBounds(m.outlines.length ? m.outlines.flat() : [m.center]));
  const margin = 40 / 111320;
  const confirmed = new Set();

  const photo = allPhoto.filter((p) => !isRemoved(p)).map((p) => {
    const [lat, lon] = p.center;
    const listed = mapped.find((m, i) => {
      const b = boxes[i];
      if (lat < b.getSouth() - margin || lat > b.getNorth() + margin || lon < b.getWest() - margin || lon > b.getEast() + margin) return false;
      if (!m.outlines.length) return distance(p.center, m.center) <= 25;
      return m.outlines.some((ring) => inside(p.center, ring)) || distance(p.center, nearestPoint(p.center, m.outlines)) <= MATCH_METRES;
    });
    if (listed) confirmed.add(listed.id);
    return { ...p, status: listed ? "both" : "spotted" };
  });
  const listed = mapped.map((m) => ({ ...m, status: confirmed.has(m.id) ? "both" : "mapped" }));
  return {
    listed,
    photo,
    both: listed.filter((p) => p.status === "both"),
    removed: [...state.mapped, ...allPhoto].filter(isRemoved).map((p) => p.id),
  };
}

function render() {
  clearTimeout(renderTimer);
  renderTimer = null;
  if (!state.search) return;
  const lists = collect();
  // Open the listed sites first, or the photo list where nothing is listed.
  const tab = state.tab || (!lists.listed.length && lists.photo.length && state.mappedStatus !== "loading" ? "photo" : "listed");
  const byDistance = $("sort").value === "distance";
  visible = lists[tab].sort((a, b) => (byDistance ? a.distance - b.distance : b.area - a.area));
  everything = [...lists.listed, ...lists.photo];

  renderSummary(lists);
  renderTabs(lists, tab);
  renderScan();
  renderNotices();
  renderList();
  renderMap($("only-list").checked ? visible : everything);
}

function renderTabs(lists, tab) {
  for (const name of LISTS) {
    $(`tab-${name}`).setAttribute("aria-pressed", String(name === tab));
    $(`count-${name}`).textContent = number(lists[name].length);
  }
  const loading = state.mappedStatus === "loading";
  const scanning = ["loading", "running"].includes(state.scan?.status);
  const empty = {
    listed: loading ? "Looking up listed sites…" : state.mappedStatus === "failed" ? "Listed sites could not be loaded." : "No solar sites are listed on OpenStreetMap in this area.",
    photo: !state.scan ? "The satellite photo wasn't scanned. Tick the scan box above and search again." : scanning ? "Nothing found yet. The scan is still running." : "No matches at this setting. Try \"Strong and fair\" under Photo matches.",
    both: loading || scanning ? "No common sites yet. The search is still running." : "No site is both listed and found in the photo.",
  }[tab];
  $("empty").hidden = visible.length > 0;
  $("empty").textContent = empty;
}

function renderSummary({ listed, photo, removed }) {
  const total = listed.length + photo.filter((p) => p.status === "spotted").length;
  const busy = state.mappedStatus === "loading" || ["loading", "running"].includes(state.scan?.status);
  $("results-title").textContent = total ? `${plural(total, photo.length ? "likely solar place" : "solar place")} found` : busy ? "Searching…" : "No solar panels found";
  renderAges(listed);
  $("restore").hidden = !removed.length;
  $("restore").textContent = `Restore ${number(removed.length)} removed`;
  $("csv").disabled = $("geojson").disabled = $("kml").disabled = !visible.length;
}

/* "Oct 2025 (1 year old)" or "Nov 2021 to Oct 2025 (1 year to 5 years old)" */
function dateSpan(oldest, newest) {
  if (monthYear(oldest) === monthYear(newest)) return `${monthYear(newest)} (${age(newest)} old)`;
  return `${monthYear(oldest)} to ${monthYear(newest)} (${age(newest)} to ${age(oldest)} old)`;
}

function renderAges(listed) {
  const shares = state.photoShares;
  const main = shares.find((s) => s.share > 0.5);
  const photo = !state.photos ? "Checking dates…" : shares.length ? (main && shares.length > 1 ? "Mostly " : "") + dateSpan((main || shares.at(-1)).date, (main || shares[0]).date) : "Date not known here";
  $("photo-age").replaceChildren(photo);
  if (shares.length > 1) {
    const percent = (share) => (share < 0.01 ? "under 1%" : `${number(share * 100)}%`);
    $("photo-age").append(el("small", { textContent: shares.map((s) => `${percent(s.share)} of area: ${fullDate(s.date)}, ${age(s.date)} old`).join("\n") }));
  }

  const edits = listed.map((p) => p.edited).filter(Boolean).sort((a, b) => a - b);
  $("listed-age").replaceChildren({
    loading: "Checking dates…",
    failed: "Not loaded",
  }[state.mappedStatus] || (edits.length ? `Last edited ${dateSpan(edits[0], edits.at(-1))}` : "No listed sites here"));
}

function renderScan() {
  const { scan } = state;
  $("scan-status").hidden = !scan;
  if (!scan) return;
  const { done, total } = scan.stats;
  const left = scan.speed && done > 20 ? `, ${duration((total - done) / scan.speed)} left` : "";
  $("scan-text").textContent = {
    loading: scan.size
      ? `Loading the detector, first time only: ${number(scan.loaded / 1e6)} of ${number(scan.size / 1e6)} MB`
      : "Starting the detector…",
    running: `Scanning photo: ${number((done / total) * 100)}%${left}`,
    done: "Photo scan finished",
    stopped: `Photo scan stopped at ${number((done / total) * 100)}%`,
    error: "Photo scan failed",
  }[scan.status];
  $("scan-button").textContent = ["loading", "running"].includes(scan.status) ? "Stop" : "Scan again";
  $("scan-bar").hidden = !["loading", "running"].includes(scan.status);
  $("scan-bar").value = scan.status === "loading" ? (scan.loaded || 0) / (scan.size || 1) : done / total;
}

function renderNotices() {
  const { scan, mappedStatus } = state;
  const notes = [];
  if (mappedStatus === "failed") notes.push("OpenStreetMap isn't responding, so listed panels are missing. Search again in a minute.");
  if (state.mappedCut) notes.push(`This area has more than ${number(MAX_MAPPED)} listed panels. Use a smaller radius to see them all.`);
  if (scan) {
    const { done, missing, failed } = scan.stats;
    if (scan.status === "error") notes.push(`The scan stopped: ${scan.message}`);
    if (scan.device === "cpu") notes.push("This browser can't use the graphics chip, so scanning is slow. Current Chrome or Edge is much faster.");
    if (done > 20 && missing / done > 0.1) notes.push(`${number((missing / done) * 100)}% of the scanned area has no close-up satellite photo, so panels there can't be spotted.`);
    if (failed) notes.push(`${plural(failed, "photo square")} could not be loaded and ${failed === 1 ? "was" : "were"} skipped.`);
    if (state.search.radius > scan.radius) notes.push(`The photo scan covers the nearest ${MAX_SCAN_KM} km. OpenStreetMap results cover the full radius.`);
  }
  if (state.shapes.length) notes.push("Photo matches are estimates. Some panels are missed and some matches are wrong, so check the picture.");
  $("notices").replaceChildren(...notes.map((textContent) => el("p", { textContent })));
}

const metres = (m) => (m < 1000 ? `${number(m)} m` : `${number(m / 1000, 1)} km`);
const kindText = (p) => {
  const both = p.status === "both";
  return p.kind === "spotted" ? `${p.match} in photo${both ? ", also listed" : ""}` : `Listed site${both ? ", also found in photo" : ""}`;
};
const sizeText = (p) => (p.area >= 1e5 ? `about ${number(p.area / 1e6, 1)} km²` : p.area >= 1 ? `about ${number(p.area)} m²` : "");
const whereText = (p) => (p.distance < 1 ? "At the search centre" : `${metres(p.distance)} ${p.direction}`);

const rows = new Map(); // id -> { node, key }, so scrolling and focus survive live updates

function renderList() {
  const page = visible.slice(0, state.shown);
  const nodes = page.map((p) => {
    const key = [p.name, kindText(p), Math.round(p.area)].join("|");
    let row = rows.get(p.id);
    if (!row || row.key !== key) {
      const button = el("button", { type: "button" },
        thumbnail(p),
        el("div", {},
          el("strong", { textContent: p.name }),
          el("span", { className: `kind ${p.status}`, textContent: kindText(p) }),
          el("span", { textContent: [whereText(p), sizeText(p)].filter(Boolean).join(", ") }),
        ),
      );
      button.addEventListener("click", () => openPlace(p.id, true));
      row = { node: el("li", {}, button), key };
      row.node.dataset.id = p.id;
      rows.set(p.id, row);
    }
    return row.node;
  });
  const list = $("list");
  const same = list.children.length === nodes.length && nodes.every((node, i) => list.children[i] === node);
  if (!same) {
    const focused = document.activeElement;
    list.replaceChildren(...nodes);
    if (focused?.isConnected && focused !== document.activeElement) focused.focus({ preventScroll: true });
  }
  const live = new Set(page.map((p) => p.id));
  for (const id of rows.keys()) if (!live.has(id)) rows.delete(id);
  $("more").hidden = visible.length <= state.shown;
  $("more").textContent = `Show more (${number(visible.length - state.shown)} left)`;
  markSelected();
}

function markSelected() {
  for (const li of $("list").children) li.classList.toggle("selected", li.dataset.id === state.selected);
}

/* A small satellite picture centred on the place, built from the same map tiles. */
function thumbnail(place) {
  const size = 68;
  const zoom = place.area > 3000 ? 17 : place.area > 600 ? 18 : 19;
  const [x, y] = project(place.center[0], place.center[1], zoom);
  const left = x - size / 2;
  const top = y - size / 2;
  const box = el("div", { className: "thumb" });
  for (let ty = Math.floor(top / 256); ty <= Math.floor((top + size) / 256); ty++) {
    for (let tx = Math.floor(left / 256); tx <= Math.floor((left + size) / 256); tx++) {
      const image = el("canvas", { width: 256, height: 256 });
      image.style.left = `${Math.round(tx * 256 - left)}px`;
      image.style.top = `${Math.round(ty * 256 - top)}px`;
      drawTile(image, zoom, tx, ty).catch(() => {}); // the dark placeholder stays
      box.append(image);
    }
  }
  return box;
}

const COLOURS = { mapped: "#19c3e6", spotted: "#ffb020", both: "#ff5fa2" };
let drawn = new Map(); // id -> { group, key }

// Smaller dots when zoomed out keep a busy area readable.
const dotSize = () => (map.getZoom() < 14 ? 3 : map.getZoom() < 16 ? 4.5 : 6);
let lastDotSize = 0;
map.on("zoomend", () => {
  if (dotSize() === lastDotSize) return;
  lastDotSize = dotSize();
  for (const { group } of drawn.values()) {
    group.eachLayer((shape) => shape instanceof L.CircleMarker && shape.setRadius(lastDotSize));
  }
});

function renderMap(places) {
  const next = new Map();
  for (const p of places) {
    const key = `${p.status}|${p.outlines.length}|${Math.round(p.area)}`;
    const old = drawn.get(p.id);
    if (old?.key === key) {
      next.set(p.id, old);
      drawn.delete(p.id);
      continue;
    }
    const color = COLOURS[p.status];
    const group = L.featureGroup();
    for (const ring of p.outlines) L.polygon(ring, { color, weight: 2, fillOpacity: 0.15 }).addTo(group);
    L.circleMarker(p.center, { radius: dotSize(), color: "#14193a", weight: 1.5, fillColor: color, fillOpacity: 1 }).addTo(group);
    group.on("click", (event) => {
      event.originalEvent._solar = true;
      L.DomEvent.stopPropagation(event);
      openPlace(p.id, false);
    });
    group.addTo(layer);
    next.set(p.id, { group, key });
  }
  for (const { group } of drawn.values()) group.remove();
  drawn = next;
}

map.on("popupopen popupclose", (event) => map.getContainer().classList.toggle("has-popup", event.type === "popupopen"));

function openPlace(id, move) {
  const place = everything.find((p) => p.id === id);
  if (!place) return;
  const [lat, lon] = place.center;
  const coordinates = `${lat.toFixed(6)}, ${lon.toFixed(6)}`;
  const copy = el("button", { type: "button", textContent: "Copy coordinates" });
  copy.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(coordinates);
      copy.textContent = "Copied";
    } catch {
      copy.textContent = "Copy blocked by browser";
    }
  });
  const remove = el("button", { type: "button", textContent: place.kind === "spotted" ? "Not solar, remove" : "Remove" });
  remove.addEventListener("click", () => {
    state.removed.add(id);
    saveRemoved();
    map.closePopup();
    render();
  });
  const link = (href, textContent) => el("a", { href, textContent, target: "_blank", rel: "noopener" });
  const actions = el("div", { className: "actions" }, copy, link(`https://www.google.com/maps/search/?api=1&query=${lat},${lon}`, "Google Maps"), link(`https://earth.google.com/web/search/${lat},${lon}`, "Google Earth"));
  if (place.link) actions.append(link(place.link, "OpenStreetMap"));
  actions.append(remove);
  const facts = el("dl");
  const fact = (label, value) => {
    const dd = el("dd", { textContent: value });
    facts.append(el("dt", { textContent: label }), dd);
    return dd;
  };
  const building = fact("Factory or building", "Looking up…");
  const address = fact("Address", "Looking up…");
  if (place.operator) fact("Operator", place.operator);
  fact("Found by", kindText(place));
  const size = [sizeText(place), place.parts ? plural(place.parts, "listed panel group") : ""].filter(Boolean).join(", ");
  if (size) fact("Panel area", size);
  if (place.output) fact("Output", place.output);
  fact("Distance", place.distance < 1 ? whereText(place) : `${whereText(place)} of centre`);
  const taken = photoDateAt(state.photos || [], place.center);
  if (taken) fact("Satellite photo taken", `${fullDate(taken)} (${age(taken)} old)`);
  if (place.edited) fact("Listing last edited", `${fullDate(place.edited)} (${age(place.edited)} ago)`);
  fact("Coordinates", coordinates);
  const content = el("div", {}, el("h3", { textContent: place.name }), facts, actions);

  if (move) {
    const bounds = L.latLngBounds(place.outlines.flat().concat([place.center]));
    map.fitBounds(bounds, { maxZoom: 19, padding: [60, 60], animate: false }); // so the popup is placed on the final view
    if (matchMedia("(max-width: 800px)").matches) $("map").scrollIntoView({ behavior: "smooth" });
  }
  // Fit the popup inside small maps, such as on a phone.
  popup.options.maxHeight = Math.min(420, map.getSize().y - 80);
  popup.setLatLng(place.center).setContent(content).openOn(map);
  state.selected = id;
  markSelected();
  document.querySelector("#list li.selected")?.scrollIntoView({ block: "nearest" });
  lookUp(place.center).then((info) => {
    building.replaceChildren(info.building || (info.near ? "Not named on the map" : "No name found in the free map data"));
    if (!info.building && info.near) {
      building.append(el("small", { textContent: `Nearest business: ${info.near.name}, ${number(info.near.metres)} m away. It may be a neighbour.` }));
    }
    if (info.site) building.append(el("small", { textContent: `In ${info.site}` }));
    address.textContent = info.address || "No address found";
    popup.update();
  });
}

for (const name of LISTS) {
  $(`tab-${name}`).addEventListener("click", () => {
    state.tab = name;
    state.shown = PAGE;
    render();
  });
}
$("only-list").addEventListener("change", render);
for (const id of ["sensitivity", "sort"]) {
  $(id).addEventListener("change", () => {
    state.shown = PAGE;
    render();
  });
}
$("more").addEventListener("click", () => {
  state.shown += PAGE;
  render();
});
$("restore").addEventListener("click", () => {
  for (const id of collect().removed) state.removed.delete(id);
  saveRemoved();
  render();
});

/* ---------- Downloads ---------- */

const isoDay = (date) => date?.toISOString().slice(0, 10) || "";
const FOUND_BY = { mapped: "Listed", spotted: "Photo", both: "Listed and photo" };

function download(name, type, text) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  el("a", { href: url, download: name }).click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

$("csv").addEventListener("click", () => {
  // A leading = + - @ in a text cell could run as a spreadsheet formula.
  const text = (value) => `"${String(value).replace(/^[=+\-@\t\r]/, "'$&").replaceAll('"', '""')}"`;
  const lines = visible.map((p) => [
    text(p.name), text(FOUND_BY[p.status]), text(p.match || ""),
    p.center[0].toFixed(6), p.center[1].toFixed(6), Math.round(p.distance), Math.round(p.area) || "", text(p.output || ""), text(p.link || ""), isoDay(photoDateAt(state.photos || [], p.center)), isoDay(p.edited),
  ].join(","));
  download("solar-panels.csv", "text/csv", "\ufeff" + ["name,found_by,match,latitude,longitude,distance_m,area_m2,output,link,photo_taken,listing_edited", ...lines].join("\r\n"));
});

$("geojson").addEventListener("click", () => {
  const flip = (ring) => {
    const points = ring.map(([lat, lon]) => [lon, lat]);
    const [first, last] = [points[0], points.at(-1)];
    if (first[0] !== last[0] || first[1] !== last[1]) points.push(first);
    return points;
  };
  const features = visible.map((p) => ({
    type: "Feature",
    geometry: p.outlines.length
      ? { type: "MultiPolygon", coordinates: p.outlines.map((ring) => [flip(ring)]) }
      : { type: "Point", coordinates: [p.center[1], p.center[0]] },
    properties: { name: p.name, found_by: FOUND_BY[p.status], match: p.match, area_m2: Math.round(p.area), distance_m: Math.round(p.distance), output: p.output, link: p.link, photo_taken: isoDay(photoDateAt(state.photos || [], p.center)), listing_edited: isoDay(p.edited) },
  }));
  download("solar-panels.geojson", "application/geo+json", JSON.stringify({ type: "FeatureCollection", features }));
});

$("kml").addEventListener("click", () => {
  const places = visible.map((p) => {
    const taken = photoDateAt(state.photos || [], p.center);
    return {
      name: p.name, style: p.status, center: p.center, outlines: p.outlines,
      facts: [["Found by", kindText(p)], ["Panel area", sizeText(p)], ["Output", p.output], ["Operator", p.operator],
        ["Scanned photo taken", taken && fullDate(taken)], ["Listing last edited", p.edited && fullDate(p.edited)], ["Listing", p.link]],
    };
  });
  download("solar-panels.kml", "application/vnd.google-earth.kml+xml", toKml("Solar Finder", places, COLOURS));
});

updateEstimate();
