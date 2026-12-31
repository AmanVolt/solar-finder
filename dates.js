/* How old the satellite photos and the listed sites are. */

import { inside } from "./geo.js";

const PHOTO_INFO = "https://services.arcgisonline.com/arcgis/rest/services/World_Imagery/MapServer/4/query";

/** "3 months", "1 year 2 months", "under a month" */
export function age(date, now = new Date()) {
  let months = (now.getUTCFullYear() - date.getUTCFullYear()) * 12 + now.getUTCMonth() - date.getUTCMonth();
  if (now.getUTCDate() < date.getUTCDate()) months--;
  if (months < 1) return "under a month";
  const count = (n, word) => (n ? `${n} ${word}${n === 1 ? "" : "s"}` : "");
  return [count(Math.floor(months / 12), "year"), count(months % 12, "month")].filter(Boolean).join(" ");
}

export const monthYear = (date) => date.toLocaleDateString("en", { month: "short", year: "numeric", timeZone: "UTC" });
export const fullDate = (date) => date.toLocaleDateString("en", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

/** Esri's answer as [{ date, rings }], uppermost photo first. */
export function readPhotos(features) {
  return features
    .filter((f) => /^\d{8}$/.test(f.attributes.SRC_DATE) && f.geometry?.rings)
    .sort((a, b) => (b.attributes.DrawOrder || 0) - (a.attributes.DrawOrder || 0))
    .map((f) => {
      const raw = String(f.attributes.SRC_DATE);
      return {
        date: new Date(Date.UTC(raw.slice(0, 4), raw.slice(4, 6) - 1, raw.slice(6))),
        rings: f.geometry.rings.map((ring) => ring.map(([lon, lat]) => [lat, lon])),
      };
    });
}

/** Date of the photo at a point, or null. A point inside a hole is in two rings, so count them. */
export function photoDateAt(photos, point) {
  return photos.find((p) => p.rings.filter((ring) => inside(point, ring)).length % 2 === 1)?.date || null;
}

/** Share of the circle each photo date covers, newest first: [{ date, share }]. */
export function photoShares(photos, { lat, lon, radius }) {
  const steps = 20;
  const seen = new Map();
  let total = 0;
  for (let i = -steps; i <= steps; i++) {
    for (let j = -steps; j <= steps; j++) {
      if (i * i + j * j > steps * steps) continue;
      const dy = (i / steps) * radius / 111320;
      const dx = (j / steps) * radius / (111320 * Math.cos((lat * Math.PI) / 180));
      const date = photoDateAt(photos, [lat + dy, lon + dx]);
      if (!date) continue;
      total++;
      seen.set(+date, (seen.get(+date) || 0) + 1);
    }
  }
  return [...seen].map(([time, n]) => ({ date: new Date(time), share: n / total })).sort((a, b) => b.date - a.date);
}

/** Every photo used at this zoom level inside the circle. Other zoom levels can have other dates. */
export async function findPhotos({ lat, lon, radius }, zoom) {
  const dy = radius / 111320;
  const dx = dy / Math.cos((lat * Math.PI) / 180);
  const params = new URLSearchParams({
    f: "json", where: `MinMapLevel<=${zoom} AND MaxMapLevel>=${zoom}`, outFields: "SRC_DATE,DrawOrder",
    geometry: [lon - dx, lat - dy, lon + dx, lat + dy].join(), geometryType: "esriGeometryEnvelope", inSR: 4326, outSR: 4326,
    spatialRel: "esriSpatialRelIntersects", returnGeometry: true, maxAllowableOffset: 0.0001, geometryPrecision: 5,
  });
  const response = await fetch(`${PHOTO_INFO}?${params}`, { signal: AbortSignal.timeout(20000) });
  const data = await response.json();
  if (!data.features) throw new Error("No photo dates");
  return readPhotos(data.features);
}
