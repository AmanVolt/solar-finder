import test from "node:test";
import assert from "node:assert/strict";
import { parseMapLink, decodePlusCode, recoverPlusCode, tokens, simplify, rank } from "./places.js";

const ADDRESS = "Plot No. 118-D, Phase-IV, Sector-56, HSIIDC, Kundli, Sonipat, Haryana - 131028";

test("reads the identifying parts of an Indian address", () => {
  assert.deepEqual([...tokens(ADDRESS)].sort(), ["118d", "131028", "haryana", "hsiidc", "kundli", "phase:4", "sector:56", "sonipat"]);
});

test("simplifies without the plot number, down to the place names", () => {
  const versions = simplify(ADDRESS);
  assert.ok(versions.every((v) => !v.includes("118")));
  assert.ok(versions.includes("HSIIDC, Kundli, Sonipat, Haryana"));
  assert.ok(versions.includes("Kundli, Sonipat, Haryana"));
});

test("prefers the estate over the PIN area and over the wrong sector", () => {
  const at = (name, detail, lat, lon, type) => ({ name, detail, lat, lon, type });
  const best = rank(ADDRESS, [
    at("131028", "Sonipat, Haryana", 28.88, 77.14, "Postal"),
    at("Sector 56", "Gurgaon, Haryana", 28.42, 77.09, "district"),
    at("Kundli", "Sector 49, Sonipat, Haryana", 28.869, 77.119, "Locality"),
    at("HSIIDC Kundli", "Kundli, Sonipat, Haryana", 28.8757, 77.1285, "Locality"),
  ]);
  assert.equal(best[0].name, "HSIIDC Kundli");
  assert.deepEqual(best[0].missing, ["Plot No. 118-D", "Phase-IV", "Sector-56"]);
});

test("drops answers that share nothing with the text", () => {
  assert.equal(rank("Rasoi village near Kundli Haryana", [{ name: "Berlin", detail: "Germany", lat: 1, lon: 1 }]).length, 0);
});

test("map links", () => {
  assert.deepEqual(parseMapLink("https://www.google.com/maps/place/X/@28.1,77.1,17z/data=!3m1!4b1!8m2!3d28.8757!4d77.1285"), { lat: 28.8757, lon: 77.1285 });
  assert.deepEqual(parseMapLink("https://www.google.com/maps?q=28.8757%2C77.1285"), { lat: 28.8757, lon: 77.1285 });
  assert.deepEqual(parseMapLink("https://www.google.com/maps/@28.8757,77.1285,17z"), { lat: 28.8757, lon: 77.1285 });
  assert.equal(parseMapLink("https://maps.app.goo.gl/abc"), null);
  assert.equal(parseMapLink("Kundli"), null);
});

test("Plus Codes", () => {
  // Reference values from Google's Open Location Code project.
  const full = decodePlusCode("8FVC9G8F+6X");
  assert.ok(Math.abs(full.lat - 47.365562) < 1e-4 && Math.abs(full.lon - 8.524937) < 1e-4);
  const short = recoverPlusCode("9G8F+6X", { lat: 47.4, lon: 8.6 });
  assert.ok(Math.abs(short.lat - full.lat) < 1e-6 && Math.abs(short.lon - full.lon) < 1e-6);
  const near = recoverPlusCode("8F+6X", { lat: 47.36, lon: 8.52 });
  assert.ok(Math.abs(near.lat - full.lat) < 1e-6);
});

test("warns about unfound numbers in an address typed without commas", () => {
  const text = "Plot No. 118-D Phase-IV Sector-56 HSIIDC Kundli Sonipat Haryana 131028";
  const [best] = rank(text, [{ name: "HSIIDC Kundli", detail: "Kundli, Sonipat, Haryana, India", lat: 28.8757, lon: 77.1285, type: "Locality" }]);
  assert.deepEqual(best.missing, ["Plot No. 118-D", "Phase-IV", "Sector-56"]);
});

test("reads ordinal phases", () => assert.ok(tokens("Peenya 2nd Phase").has("phase:2")));
