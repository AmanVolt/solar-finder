import test from "node:test";
import assert from "node:assert/strict";
import { toKml } from "./kml.js";

test("writes longitude first, closed outlines, escaped text and KML colours", () => {
  const kml = toKml("Sites", [{
    name: "A & B <Ltd>", style: "both", center: [28.5, 77.1], outlines: [[[28, 77], [28, 78], [29, 78]]], facts: [["Size", "10 m²"], ["Output", ""]],
  }], { both: "#ff5fa2" });
  assert.ok(kml.includes("<name>A &#38; B &#60;Ltd&#62;</name>"));
  assert.ok(kml.includes("<Point><coordinates>77.100000,28.500000</coordinates>"));
  assert.ok(kml.includes("77.000000,28.000000 78.000000,28.000000 78.000000,29.000000 77.000000,28.000000<"));
  assert.ok(kml.includes("<color>ffa25fff</color>"));
  assert.ok(kml.includes("<description>Size: 10 m²</description>"));
});
