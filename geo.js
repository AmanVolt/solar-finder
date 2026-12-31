/* Small map-maths helpers. No dependencies, so they can be tested with Node. */

const RAD = Math.PI / 180;

/** Metres between two [lat, lon] points. */
export function distance([lat1, lon1], [lat2, lon2]) {
  const a = Math.sin(((lat2 - lat1) * RAD) / 2) ** 2 + Math.cos(lat1 * RAD) * Math.cos(lat2 * RAD) * Math.sin(((lon2 - lon1) * RAD) / 2) ** 2;
  return 2 * 6371008.8 * Math.asin(Math.min(1, Math.sqrt(a)));
}

/** Compass direction from the first point to the second. */
export function bearing([lat1, lon1], [lat2, lon2]) {
  const dLon = (lon2 - lon1) * RAD;
  const y = Math.sin(dLon) * Math.cos(lat2 * RAD);
  const x = Math.cos(lat1 * RAD) * Math.sin(lat2 * RAD) - Math.sin(lat1 * RAD) * Math.cos(lat2 * RAD) * Math.cos(dLon);
  const degrees = (Math.atan2(y, x) / RAD + 360) % 360;
  return ["north", "north-east", "east", "south-east", "south", "south-west", "west", "north-west"][Math.round(degrees / 45) % 8];
}

/** Is a [lat, lon] point inside a ring of [lat, lon] points? */
export function inside([lat, lon], ring) {
  let result = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [latI, lonI] = ring[i];
    const [latJ, lonJ] = ring[j];
    if (latI > lat !== latJ > lat && lon < ((lonJ - lonI) * (lat - latI)) / (latJ - latI) + lonI) result = !result;
  }
  return result;
}

/** Closest point to [lat, lon] on the edges of any ring. */
export function nearestPoint([lat, lon], rings) {
  const k = Math.cos(lat * RAD);
  let best = null;
  let bestD = Infinity;
  for (const ring of rings) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const ax = (ring[j][1] - lon) * k;
      const ay = ring[j][0] - lat;
      const dx = (ring[i][1] - ring[j][1]) * k;
      const dy = ring[i][0] - ring[j][0];
      const length = dx * dx + dy * dy;
      const t = length ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / length)) : 0;
      const d = Math.hypot(ax + t * dx, ay + t * dy);
      if (d < bestD) {
        bestD = d;
        best = [ring[j][0] + t * dy, ring[j][1] + t * (ring[i][1] - ring[j][1])];
      }
    }
  }
  return best;
}

/** World pixel position at a zoom level (256 px tiles). */
export function project(lat, lon, zoom) {
  const world = 256 * 2 ** zoom;
  return [((lon + 180) / 360) * world, ((1 - Math.asinh(Math.tan(lat * RAD)) / Math.PI) / 2) * world];
}

/** Tiles that touch a circle, nearest to the centre first. */
export function tilesInCircle(lat, lon, radius, zoom) {
  const count = 2 ** zoom;
  const [px, py] = project(lat, lon, zoom);
  const [cx, cy] = [px / 256, py / 256];
  const r = radius / ((40075016.686 / count) * Math.cos(lat * RAD));
  const found = [];
  for (let y = Math.max(0, Math.floor(cy - r)); y <= Math.min(count - 1, Math.floor(cy + r)); y++) {
    for (let x = Math.floor(cx - r); x <= Math.floor(cx + r); x++) {
      const nearestX = Math.max(x, Math.min(cx, x + 1));
      const nearestY = Math.max(y, Math.min(cy, y + 1));
      if (Math.hypot(nearestX - cx, nearestY - cy) > r) continue;
      found.push([((x % count) + count) % count, y, Math.hypot(x + 0.5 - cx, y + 0.5 - cy)]);
    }
  }
  return found.sort((a, b) => a[2] - b[2]).map(([x, y]) => [x, y]);
}

const LIMIT = { lat: 85, lon: 180 };

/** Read "23.02", "-72.5", "72.5 W" or 23°01'17"N. Returns null if it is not a valid coordinate. */
export function parseCoordinate(text, axis) {
  const match = String(text).trim().replace(/[−–]/g, "-").match(
    /^([NSEW])?\s*([+-]?\d+(?:\.\d+)?)\s*(?:°\s*(?:(\d+(?:\.\d+)?)\s*['′’]\s*(?:(\d+(?:\.\d+)?)\s*(?:"|″|”|'')\s*)?)?)?\s*([NSEW])?$/i,
  );
  if (!match) return null;
  const letter = (match[1] || match[5] || "").toUpperCase();
  if (match[1] && match[5]) return null;
  if (letter && !(axis === "lat" ? "NS" : "EW").includes(letter)) return null;
  const size = Math.abs(Number(match[2])) + Number(match[3] || 0) / 60 + Number(match[4] || 0) / 3600;
  const negative = match[2].startsWith("-") || letter === "S" || letter === "W";
  return size <= LIMIT[axis] ? (negative ? -size : size) : null;
}

/** Read a pasted pair such as "23.02, 72.57". Returns null if it is not one. */
export function parseCoordinates(text) {
  const parts = text.includes(",") ? text.split(",") : text.match(/^(\S+?[NS]?)\s+(\S+)$/i)?.slice(1);
  if (parts?.length !== 2) return null;
  const lat = parseCoordinate(parts[0], "lat");
  const lon = parseCoordinate(parts[1], "lon");
  return lat === null || lon === null ? null : { lat, lon };
}
