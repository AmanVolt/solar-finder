/* Looks up the building, nearest business and postal address of one spot. */

import { distance, inside } from "./geo.js";

const OVERPASS = "https://overpass-api.de/api/interpreter";
const PHOTON = "https://photon.komoot.io/reverse";
const ESRI = "https://geocode.arcgis.com/arcgis/rest/services/World/GeocodeServer/reverseGeocode";
const NEAR_METRES = 120; // a business further away than this says nothing about the building

const join = (parts) => [...new Set(parts.filter(Boolean))].join(", ");

async function getJson(url, options) {
  const response = await fetch(url, { signal: AbortSignal.timeout(12000), ...options });
  if (!response.ok) throw new Error(`Lookup failed (${response.status})`);
  return response.json();
}
const esri = (lat, lon, extra) => getJson(`${ESRI}?${new URLSearchParams({ location: `${lon},${lat}`, f: "json", ...extra })}`);

/** Named OpenStreetMap features: which contain the point, and which are close by. */
export function readFeatures(elements, point) {
  const found = { building: "", site: "", near: [] };
  for (const e of elements) {
    const tags = e.tags || {};
    const name = tags["name:en"] || tags.name || tags.operator;
    if (!name) continue;
    const rings = (e.geometry ? [e.geometry] : (e.members || []).filter((m) => m.geometry && m.role !== "inner").map((m) => m.geometry))
      .map((ring) => ring.filter(Boolean).map((p) => [p.lat, p.lon]))
      .filter((ring) => ring.length > 2);
    const estate = tags.landuse && !tags.building;
    if (rings.some((ring) => inside(point, ring))) {
      if (estate) found.site ||= name;
      else found.building ||= name;
    } else if (!estate) {
      const points = rings.length ? rings.flat() : e.lat !== undefined ? [[e.lat, e.lon]] : [];
      const metres = Math.min(...points.map((p) => distance(point, p)));
      if (metres <= NEAR_METRES) found.near.push({ name, metres });
    }
  }
  return found;
}

async function osmFeatures(lat, lon) {
  const at = `${lat},${lon}`;
  const kinds = '[~"^(building|office|industrial|craft|man_made|shop|amenity|healthcare|tourism)$"~"."]';
  const query = `[out:json][timeout:10];is_in(${at})->.a;(nwr(around:${NEAR_METRES},${at})[name]${kinds};way(around:30,${at})[building][operator];way(pivot.a)[name][landuse~"^(industrial|commercial|retail)$"];);out geom 60;`;
  const { elements } = await getJson(OVERPASS, { method: "POST", body: new URLSearchParams({ data: query }) });
  return readFeatures(elements, [lat, lon]);
}

async function esriBusiness(lat, lon) {
  const { address, location } = await esri(lat, lon, { featureTypes: "POI" });
  const name = address?.PlaceName;
  if (!name) return null;
  const metres = distance([lat, lon], [location.y, location.x]);
  if (metres > NEAR_METRES) return null;
  // Its road, town and postcode also describe this spot; its house number does not.
  const road = (address.Address || "").replace(/^\d[\w/-]*\s+/, "");
  return { name, metres, area: road && address.City ? `Near ${join([road, address.District, address.City, address.Region, address.Postal])}` : "" };
}

async function esriAddress(lat, lon) {
  const { address: a } = await esri(lat, lon);
  return a ? { street: Boolean(a.Address), text: join([a.Address, a.Sector, a.Neighborhood, a.District, a.City, a.Region, a.Postal]) } : null;
}

async function photonAddress(lat, lon) {
  const { features } = await getJson(`${PHOTON}?${new URLSearchParams({ lat, lon, limit: 1, lang: "en" })}`);
  const [feature] = features;
  if (!feature) return null;
  const [x, y] = feature.geometry.coordinates;
  const p = feature.properties;
  const street = distance([lat, lon], [y, x]) <= 100 ? join([[p.housenumber, p.street].filter(Boolean).join(" ")]) : "";
  return { street: Boolean(street), text: join([street, p.locality, p.district, p.city, p.county, p.state, p.postcode]) };
}

const cache = new Map();

/** { building, site, near: { name, metres } | null, address }. Missing pieces stay empty. */
export async function lookUp([lat, lon]) {
  const key = `${lat.toFixed(5)},${lon.toFixed(5)}`;
  if (cache.has(key)) return cache.get(key);
  const results = await Promise.allSettled([osmFeatures(lat, lon), esriBusiness(lat, lon), esriAddress(lat, lon), photonAddress(lat, lon)]);
  const [osm, business, esriPlace, photonPlace] = results.map((r) => (r.status === "fulfilled" ? r.value : null));
  const near = [...(osm?.near || []), business].filter(Boolean).sort((a, b) => a.metres - b.metres)[0] || null;
  // Prefer whichever service knows the street.
  const place = [esriPlace, photonPlace].find((a) => a?.street) || (business?.area && { text: business.area }) || esriPlace || photonPlace;
  const details = { building: osm?.building || "", site: osm?.site || "", near, address: place?.text || "" };
  if (results.every((r) => r.status === "fulfilled")) cache.set(key, details);
  return details;
}
