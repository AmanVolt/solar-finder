import test from "node:test";
import assert from "node:assert/strict";
import { distance, bearing, inside, nearestPoint, parseCoordinate, parseCoordinates, tilesInCircle, project } from "./geo.js";

test("distance and direction", () => {
  const d = distance([23, 72], [24, 72]);
  assert.ok(Math.abs(d - 111195) < 50);
  assert.equal(bearing([23, 72], [24, 72]), "north");
  assert.equal(bearing([23, 72], [23, 71]), "west");
});

test("coordinates in the formats people paste", () => {
  assert.equal(parseCoordinate("23.02", "lat"), 23.02);
  assert.equal(parseCoordinate("-0.5", "lat"), -0.5);
  assert.equal(parseCoordinate("72.5 W", "lon"), -72.5);
  assert.ok(Math.abs(parseCoordinate(`23°01'17"N`, "lat") - 23.02139) < 1e-4);
  for (const bad of ["", "abc", "91", "23.0.1", "12 E"]) assert.equal(parseCoordinate(bad, "lat"), null, bad);
  assert.deepEqual(parseCoordinates("23.02, 72.57"), { lat: 23.02, lon: 72.57 });
  assert.deepEqual(parseCoordinates("23.02 72.57"), { lat: 23.02, lon: 72.57 });
  assert.equal(parseCoordinates("Paris, France"), null);
});

test("point in outline", () => {
  const square = [[0, 0], [0, 2], [2, 2], [2, 0]];
  assert.ok(inside([1, 1], square));
  assert.ok(!inside([3, 1], square));
});

test("nearest point on an outline", () => {
  const square = [[0, 0], [0, 2], [2, 2], [2, 0]];
  const [lat, lon] = nearestPoint([1, 3], [square]);
  assert.ok(Math.abs(lat - 1) < 1e-9 && Math.abs(lon - 2) < 1e-9);
});

test("tiles cover the circle, start at the centre and do not repeat", () => {
  const tiles = tilesInCircle(23, 72.5, 1000, 19);
  const [x, y] = project(23, 72.5, 19);
  assert.ok(Math.hypot(tiles[0][0] + 0.5 - x / 256, tiles[0][1] + 0.5 - y / 256) < 1);
  assert.equal(new Set(tiles.map(String)).size, tiles.length);
  const size = (40075016.686 / 2 ** 19) * Math.cos((23 * Math.PI) / 180);
  const exact = (Math.PI * 1e6) / size ** 2;
  assert.ok(tiles.length > exact && tiles.length < exact * 1.2, `${tiles.length} vs ${exact}`);
});

test("tiles wrap across the date line", () => {
  for (const [x] of tilesInCircle(-17, 179.9999, 500, 19)) assert.ok(x >= 0 && x < 2 ** 19);
});
