import test from "node:test";
import assert from "node:assert/strict";
import { readFeatures } from "./details.js";

const box = (size) => [[-size, -size], [-size, size], [size, size], [size, -size]].map(([lat, lon]) => ({ lat, lon }));

test("tells the building apart from the estate and the neighbours", () => {
  const found = readFeatures([
    { tags: { landuse: "industrial", name: "Big Estate" }, geometry: box(0.01) },
    { tags: { building: "industrial", name: "Acme Foods" }, geometry: box(0.0002) },
    { tags: { office: "company", name: "Next Door Ltd" }, lat: 0.0005, lon: 0 },
    { tags: { office: "company", name: "Far Away Ltd" }, lat: 0.005, lon: 0 },
    { tags: { building: "yes" }, geometry: box(0.0002) },
  ], [0, 0]);
  assert.equal(found.building, "Acme Foods");
  assert.equal(found.site, "Big Estate");
  assert.deepEqual(found.near.map((n) => n.name), ["Next Door Ltd"]);
});
