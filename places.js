/* Turns a typed place, address, Google Maps link or Plus Code into map coordinates.
   Two free services are asked, long addresses are retried in simpler forms, and every
   answer is checked against what was typed, so the wrong "Sector 56" is not accepted. */

import { distance, parseCoordinates } from "./geo.js";

const PHOTON = "https://photon.komoot.io/api/";
const ESRI = "https://geocode.arcgis.com/arcgis/rest/services/World/GeocodeServer/findAddressCandidates";

/* ---------- Links and codes ---------- */

const pair = (lat, lon) => parseCoordinates(`${lat},${lon}`);

/** Coordinates in a Google Maps, Apple Maps or OpenStreetMap link, or null. */
export function parseMapLink(text) {
  let link = text.trim();
  if (!/^https?:\/\//i.test(link)) return null;
  try {
    link = decodeURIComponent(link);
  } catch {
    /* Keep the link as typed. */
  }
  const n = "(-?\\d+(?:\\.\\d+)?)";
  const patterns = [`!3d${n}!4d${n}`, `[?&](?:q|query|ll|destination|daddr|center)=(?:loc:)?${n},\\s*\\+?${n}`, `@${n},${n}`, `#map=\\d+/${n}/${n}`, `/${n},\\+?${n}(?:[/?]|$)`];
  for (const pattern of patterns) {
    const match = link.match(new RegExp(pattern));
    if (match) return pair(match[1], match[2]);
  }
  return null;
}

const CODE = "23456789CFGHJMPQRVWX";

/** Centre of a full Plus Code such as 7JVWV4GP+3X, or null. */
export function decodePlusCode(code) {
  const digits = code.toUpperCase().replace("+", "");
  if (digits.length < 10 || [...digits].some((c) => !CODE.includes(c))) return null;
  let lat = -90;
  let lon = -180;
  let size = 20;
  for (let i = 0; i < 10; i += 2) {
    lat += CODE.indexOf(digits[i]) * size;
    lon += CODE.indexOf(digits[i + 1]) * size;
    if (i < 8) size /= 20;
  }
  return { lat: lat + size / 2, lon: lon + size / 2 };
}

/** Complete a short Plus Code (V4GP+3X) using a nearby point. */
export function recoverPlusCode(short, near) {
  const missing = 8 - short.indexOf("+");
  const step = 20 ** (2 - missing / 2);
  let prefix = "";
  let [lat, lon, size] = [near.lat + 90, near.lon + 180, 20];
  for (let i = 0; i < missing; i += 2) {
    const [a, b] = [Math.floor(lat / size), Math.floor(lon / size)];
    prefix += CODE[a] + CODE[b];
    lat -= a * size;
    lon -= b * size;
    size /= 20;
  }
  const point = decodePlusCode(prefix + short);
  if (!point) return null;
  for (const axis of ["lat", "lon"]) {
    if (point[axis] - near[axis] > step / 2) point[axis] -= step;
    else if (near[axis] - point[axis] > step / 2) point[axis] += step;
  }
  return point;
}

/* ---------- Reading an address ---------- */

const ROMAN = { i: "1", ii: "2", iii: "3", iv: "4", v: "5", vi: "6", vii: "7", viii: "8", ix: "9", x: "10" };
const SAME = {
  gurgaon: "gurugram", bangalore: "bengaluru", bombay: "mumbai", calcutta: "kolkata", madras: "chennai", baroda: "vadodara",
  poona: "pune", mysore: "mysuru", ahmadabad: "ahmedabad", sonepat: "sonipat", allahabad: "prayagraj", trivandrum: "thiruvananthapuram",
  st: "street", rd: "road", ave: "avenue", pkwy: "parkway", ind: "industrial", indl: "industrial", soc: "society", apt: "apartment", apartments: "apartment",
};
// Words that say what kind of thing something is, not which one.
const GENERIC = new Set(
  "plot no number flat shop house door unit office floor khasra survey gala shed block village vill tehsil taluka tal dist district near opp opposite behind beside post po road street avenue lane marg area industrial estate the of and at in india pin pincode code state city town via".split(" "),
);
const UNIT = /^(?:plot|flat|shop|house|h\.?\s*no|door|d\.?\s*no|unit|office|khasra|survey|s\.?\s*no|gala|shed|room|floor|near|opp|opposite|behind|beside|next to|c\/o)\b/i;

const plain = (text) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

/** The parts of a text that identify a place: names, numbers, "sector:56", "phase:4". */
export function tokens(text) {
  const found = new Set();
  let rest = plain(text)
    .replace(/\b(\d+)(?:st|nd|rd|th)\s+(phase|sector)\b/g, "$2 $1")
    .replace(/\b(sector|sec|phase|ph)\b[\s.\-:]*(?:no\.?\s*)?([a-z]?-?\d+[a-z]?|[ivx]+)\b/g, (_, kind, id) => {
      found.add(`${kind.startsWith("s") ? "sector" : "phase"}:${ROMAN[id] || id.replace("-", "")}`);
      return " ";
    });
  rest = rest.replace(/\b(\d+)[\s-]+([a-z])\b/g, "$1$2").replace(/\b([a-z])-(\d+)\b/g, "$1$2");
  for (let word of rest.match(/[\p{L}\p{N}]+/gu) || []) {
    word = SAME[word] || word;
    if (GENERIC.has(word) || (word.length < 2 && !/\d/.test(word))) continue;
    found.add(word);
  }
  return found;
}

function similar(a, b) {
  if (a === b) return true;
  if (/[\d:]/.test(a + b) || Math.min(a.length, b.length) < 5 || Math.abs(a.length - b.length) > 1) return false;
  // One letter added, missing or changed.
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  let [x, y] = [a.length, b.length];
  while (x > i && y > i && a[x - 1] === b[y - 1]) x--, y--;
  return x - i <= 1 && y - i <= 1;
}
const has = (set, token) => set.has(token) || [...set].some((other) => similar(token, other));

const split = (text) => text.replace(/\s[-–]\s*(?=\d{5,6}\b)/g, ", ").split(/[,;\n]+/).map((part) => part.trim()).filter(Boolean);

/** Simpler versions of an address, most detailed first. */
export function simplify(text) {
  const parts = split(text);
  const kept = parts.filter((part) => !UNIT.test(part));
  const versions = [kept.join(", ")];
  const named = kept.filter((part) => ![...tokens(part)].every((t) => /\d/.test(t)));
  for (let i = 0; i < Math.min(named.length, 4); i++) versions.push(named.slice(i).join(", "));
  const pin = text.match(/\b\d{6}\b/)?.[0];
  if (pin && named.length) versions.push(`${pin}, ${named.at(-1)}`);
  return [...new Set(versions)].filter((v) => v && v !== text.trim());
}

/* ---------- Choosing the best answer ---------- */

const PRECISE = { PointAddress: 5, Subaddress: 5, StreetAddress: 5, POI: 4, house: 4, StreetAddressExt: 3, StreetName: 1, street: 1, Locality: 2, PostalLoc: 1.5, locality: 2, district: 2 };

// "Plot No. 118-D", "Sector 56", "2nd Phase" inside a longer piece of text.
const NUMBERED = /\b(?:(?:plot|flat|shop|house|h|door|unit|khasra|survey|sector|sec|phase)\b[\s.\-:]*(?:no\b\.?\s*)?(?:\d+[\w/-]*|[ivx]+\b)|\d+(?:st|nd|rd|th)\s+(?:phase|sector)\b)/gi;

/** The pieces of the typed text that an answer does not cover. */
function notCovered(text, label) {
  return split(text).flatMap((part) => {
    const own = [...tokens(part)];
    // A postcode the service leaves out is not worth a warning.
    if (!own.length || /^\d{5,6}$/.test(part)) return [];
    if (!own.some((t) => has(label, t))) return [part];
    if (own.length <= 2) return own.some((t) => /^\d+[a-z]?$/.test(t) && !has(label, t)) ? [part] : [];
    return (part.match(NUMBERED) || []).filter((piece) => {
      const ids = [...tokens(piece)];
      return ids.length && !ids.some((t) => has(label, t));
    });
  });
}

/** Rate answers by how much of the typed text they cover. Best first; unrelated ones are dropped. */
export function rank(text, answers) {
  const wanted = tokens(text);
  const long = wanted.size > 2;
  const barePin = /^\s*[1-9]\d{5}\s*$/.test(text);
  // The first named part ("HSIIDC", "Shanti Apartments") says the most about where it is.
  const first = split(text).find((part) => !UNIT.test(part) && [...tokens(part)].some((t) => !/\d/.test(t)));
  const key = long && first && split(text).length > 1 ? tokens(first) : new Set();
  const seen = [];
  return answers
    .map((answer, index) => {
      const label = tokens(`${answer.name}, ${answer.detail}`);
      const matched = [...wanted].filter((t) => has(label, t));
      const extra = [...tokens(answer.name)].filter((t) => !has(wanted, t)).length;
      // Another sector or phase than the one asked for is a different place.
      const clash = ["sector:", "phase:"].some((kind) => {
        const asked = [...wanted].filter((t) => t.startsWith(kind));
        const given = [...label].filter((t) => t.startsWith(kind));
        return asked.length && given.length && !given.some((t) => asked.includes(t));
      });
      const names = matched.filter((t) => !/^(sector|phase):/.test(t)).length;
      const score = matched.length + 0.3 * matched.filter((t) => key.has(t)).length - 0.25 * Math.min(extra, 3) - (clash ? 1.2 : 0) - 0.02 * index
        + (barePin && /\bIndia\b/.test(answer.detail) ? 0.5 : 0)
        + (long ? (extra ? 0 : 0.08) * (PRECISE[answer.type] || 0) : ["city", "City"].includes(answer.kind || answer.type) ? 0.3 : 0);
      const missing = notCovered(text, label);
      return { ...answer, score, names, missing, coverage: matched.length / Math.max(1, wanted.size) };
    })
    // Services also understand abbreviations and other languages, so a lone word may be trusted without a match.
    .filter((a) => a.names > 0 || (!long && a.trusted))
    .sort((a, b) => b.score - a.score)
    .filter((a) => {
      const twin = seen.some((b) => distance([a.lat, a.lon], [b.lat, b.lon]) < 150);
      if (!twin) seen.push(a);
      return !twin;
    });
}

/* ---------- Asking the services ---------- */

async function getJson(url, params) {
  const response = await fetch(`${url}?${new URLSearchParams(params)}`, { signal: AbortSignal.timeout(9000) });
  if (!response.ok) throw new Error(`Place search failed (${response.status})`);
  return response.json();
}

export function photonLabel(p) {
  const street = p.street ? [p.housenumber, p.street].filter(Boolean).join(" ") : "";
  const detail = [street, p.district, p.city, p.county, p.state, p.country, p.postcode].filter(Boolean);
  const name = p.name || detail.shift() || "Unnamed place";
  return { name, detail: [...new Set(detail)].filter((part) => part !== name).join(", ") };
}

async function askPhoton(text) {
  const { features = [] } = await getJson(PHOTON, { q: text, limit: 5, lang: "en" });
  return features.map((f) => ({
    ...photonLabel(f.properties),
    lat: f.geometry.coordinates[1],
    lon: f.geometry.coordinates[0],
    type: f.properties.type,
    trusted: true,
  }));
}

async function askEsri(text) {
  const { candidates = [], error } = await getJson(ESRI, { SingleLine: text, f: "json", maxLocations: 6, outFields: "Addr_type,Type,LongLabel,CntryName", forStorage: false });
  if (error) throw new Error(error.message);
  return candidates.map((c) => {
    const [name, ...detail] = (c.attributes.LongLabel || c.address).split(", ");
    // The label ends in a code such as IND; show the country's name.
    if (c.attributes.CntryName && /^[A-Z]{3}$/.test(detail.at(-1))) detail[detail.length - 1] = c.attributes.CntryName;
    return { name, detail: detail.join(", "), lat: c.location.y, lon: c.location.x, type: c.attributes.Addr_type, kind: c.attributes.Type, trusted: c.score >= 95 };
  });
}

/** Run several requests; fail only if every one of them failed. */
async function gather(requests) {
  const results = await Promise.allSettled(requests);
  if (results.every((r) => r.status === "rejected")) throw results[0].reason;
  return results.flatMap((r) => (r.status === "fulfilled" ? r.value : []));
}

/** Find places for a text. `thorough` also retries simpler versions of an incomplete match. */
export async function findPlaces(text, { limit = 5, thorough = false } = {}) {
  const query = text.trim();
  const code = query.match(/(?:^|\s)([23456789CFGHJMPQRVWX]{2,8}\+[23456789CFGHJMPQRVWX]{2,3})(?=$|[\s,])/i);
  if (code) {
    const rest = query.replace(code[1], "").replace(/^[\s,]+|[\s,]+$/g, "");
    let point = code[1].indexOf("+") === 8 ? decodePlusCode(code[1]) : null;
    if (!point && rest) {
      const [near] = await findPlaces(rest, { limit: 1, thorough: true });
      if (near && code[1].indexOf("+") % 2 === 0) point = recoverPlusCode(code[1].toUpperCase(), near);
    }
    if (point) return [{ name: code[1].toUpperCase(), detail: rest, ...point, missing: [], exact: true }];
  }

  const requests = [askPhoton(query), askEsri(query)];
  if (/^[1-9]\d{5}$/.test(query)) requests.push(askEsri(`${query}, India`));
  let answers = await gather(requests);
  let ranked = rank(query, answers);
  if (thorough && (!ranked.length || ranked[0].coverage < 1)) {
    const more = await gather(simplify(query).slice(0, 5).flatMap((v, i) => (i < 2 ? [askEsri(v), askPhoton(v)] : [askEsri(v)]))).catch(() => []);
    answers = answers.concat(more);
    ranked = rank(query, answers);
  }
  return ranked.slice(0, limit);
}
