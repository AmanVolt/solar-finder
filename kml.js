/* Writes places as a KML file, the format Google Earth opens. */

const escape = (text) => String(text).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
// KML colours run alpha, blue, green, red.
const kmlColour = (hex, alpha) => alpha + hex.slice(5, 7) + hex.slice(3, 5) + hex.slice(1, 3);
const position = ([lat, lon]) => `${lon.toFixed(6)},${lat.toFixed(6)}`;

/** places: [{ name, style, center, outlines, facts: [[label, value]] }], colours: { style: "#rrggbb" } */
export function toKml(title, places, colours) {
  const styles = Object.entries(colours).map(([id, hex]) => `<Style id="${id}"><IconStyle><color>${kmlColour(hex, "ff")}</color><Icon><href>https://maps.google.com/mapfiles/kml/paddle/wht-blank.png</href></Icon></IconStyle><LineStyle><color>${kmlColour(hex, "ff")}</color><width>3</width></LineStyle><PolyStyle><color>${kmlColour(hex, "33")}</color></PolyStyle></Style>`);
  const marks = places.map((p) => {
    const rings = p.outlines.map((ring) => {
      const [first, last] = [ring[0], ring.at(-1)];
      const closed = first[0] === last[0] && first[1] === last[1] ? ring : [...ring, first];
      return `<Polygon><outerBoundaryIs><LinearRing><coordinates>${closed.map(position).join(" ")}</coordinates></LinearRing></outerBoundaryIs></Polygon>`;
    });
    const about = p.facts.filter(([, value]) => value).map(([label, value]) => `${label}: ${value}`).join("\n");
    return `<Placemark><name>${escape(p.name)}</name><description>${escape(about)}</description><styleUrl>#${p.style}</styleUrl><MultiGeometry><Point><coordinates>${position(p.center)}</coordinates></Point>${rings.join("")}</MultiGeometry></Placemark>`;
  });
  return `<?xml version="1.0" encoding="UTF-8"?>\n<kml xmlns="http://www.opengis.net/kml/2.2"><Document><name>${escape(title)}</name>\n${[...styles, ...marks].join("\n")}\n</Document></kml>\n`;
}
