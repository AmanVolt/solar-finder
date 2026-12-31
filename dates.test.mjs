import test from "node:test";
import assert from "node:assert/strict";
import { age, readPhotos, photoDateAt, photoShares } from "./dates.js";

const day = (text) => new Date(`${text}T00:00:00Z`);
const box = (w, s, e, n) => [[w, s], [w, n], [e, n], [e, s], [w, s]];
const feature = (SRC_DATE, ...rings) => ({ attributes: { SRC_DATE, DrawOrder: 80 }, geometry: { rings } });

test("writes ages in years and months", () => {
  const now = day("2026-12-31");
  assert.equal(age(day("2025-10-23"), now), "1 year 2 months");
  assert.equal(age(day("2024-12-31"), now), "2 years");
  assert.equal(age(day("2026-11-30"), now), "1 month");
  assert.equal(age(day("2026-12-20"), now), "under a month");
});

test("finds the photo under a point, also around holes", () => {
  const photos = readPhotos([
    feature(20251023, box(-1, -1, 1, 1), box(-0.1, -0.1, 0.1, 0.1)),
    feature(20211117, box(-0.1, -0.1, 0.1, 0.1)),
    { attributes: { SRC_DATE: null }, geometry: { rings: [box(-9, -9, 9, 9)] } },
  ]);
  assert.equal(photos.length, 2);
  assert.equal(+photoDateAt(photos, [0.5, 0.5]), +day("2025-10-23"));
  assert.equal(+photoDateAt(photos, [0, 0]), +day("2021-11-17"));
  assert.equal(photoDateAt(photos, [5, 5]), null);
});

test("splits the circle between photo dates", () => {
  const photos = readPhotos([feature(20211117, box(-1, -1, 0.00001, 1)), feature(20251023, box(0.00001, -1, 1, 1))]);
  const shares = photoShares(photos, { lat: 0, lon: 0, radius: 1000 });
  assert.deepEqual(shares.map((s) => s.date.getUTCFullYear()), [2025, 2021]);
  assert.ok(Math.abs(shares[0].share - 0.5) < 0.05);
});
