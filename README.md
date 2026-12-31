# Solar Finder

Find solar panels around any place on a satellite map. No sign-in, no API keys.

**Live site:** https://solar-finder-zqpb6.ondigitalocean.app/

## Run it

    python3 serve.py

Then open http://localhost:5178 in a current version of Chrome or Edge.

## How it finds panels

1. **OpenStreetMap**: solar farms and rooftops that people have already mapped, refreshed every 10 minutes.
2. **Satellite photo scan**: an image detector runs inside the browser and checks every photo tile, from the centre outwards, up to 5 km.

The scan is an estimate. In testing against 64 known solar sites (US, India, Germany) at the most detailed photo level:

| Setting | Known sites found | Solar-free test tiles wrongly flagged |
| --- | --- | --- |
| Strong matches only (default) | 26 of 64 | 4 of 72 |
| Strong and fair | 34 of 64 | 9 of 72 |
| All, including weak | 40 of 64 | 15 of 72 |

The settings were tuned on these same sites, so expect real results to vary. Some known sites may be newer than the photo.
Remote areas often have no close-up photo; the site says so when that happens.

## Files

- `index.html`, `styles.css`, `app.js`: the page
- `detector-worker.js`: the photo scan
- `places.js`: address search, including Google Maps links and Plus Codes
- `details.js`: building name and address of one site
- `dates.js`: age of the photos and listings
- `kml.js`: the Google Earth download
- `geo.js`: map maths
- `*.test.mjs`: tests (`node --test`)
- `models/solar-segmentation.onnx`: the detector (161 MB). It is not in this repository; the page downloads it from Hugging Face.

## Hosting

It is a static site, published on DigitalOcean App Platform from the `main` branch. After a push, press Deploy in the dashboard.
The map, place search and OpenStreetMap lookups use free public services meant for light use.
Check Esri's terms for scanning its imagery, and get your own accounts for a busy or commercial site.

## Credits

Imagery: Esri, Vantor, Earthstar Geographics. Solar data: OpenStreetMap contributors (ODbL). Place search: Photon by Komoot, and Esri.
Detector: [Muemmel/solar-pv-segmentation-brandenburg](https://huggingface.co/Muemmel/solar-pv-segmentation-brandenburg), CC BY 4.0,
trained on © GeoBasis-DE/LGB (2021-2024), dl-de/by-2-0 imagery. Contrast adjustment and thresholds were added here.
