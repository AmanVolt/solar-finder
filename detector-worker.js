/* Scans satellite tiles for solar panels, off the main thread.
   Model: DeepLabV3+ RegNetY-080 RGB by "Muemmel" (Hugging Face), CC BY 4.0. */

const ORT = "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/";
const MODEL_LOCAL = "models/solar-segmentation.onnx";
const MODEL_HOSTED =
  "https://huggingface.co/Muemmel/solar-pv-segmentation-brandenburg/resolve/55651f570632bbe7a7ac3a19dfe8271208b62871/regnety_rgb_s44/best_timm-regnety_080_ch3_ep090.onnx";
const MODEL_CACHE = "solar-model-v1";
const MODEL_BYTES = 161035241;

const SIZE = 256;
const N = SIZE * SIZE;
const MASK_THRESHOLD = 0.3; // a pixel belongs to a shape above this
const MIN_PEAK = 0.5; // a shape is reported if its best pixel is above this
const MIN_AREA_M2 = 3;
const MIN_CONTRAST = 140; // gentle haze removal; lower values cause false alarms on plain land
const NO_IMAGERY_BYTES = 2521; // size of Esri's "Map data not yet available" tile
const PARALLEL_DOWNLOADS = 16;

let sessionPromise = null;
let currentScan = 0;
let running = Promise.resolve();

self.onmessage = async ({ data }) => {
  if (data.type === "stop") {
    currentScan++;
    return;
  }
  if (data.type !== "scan") return;
  const id = ++currentScan;
  try {
    sessionPromise ??= loadSession(data.id);
    const { session, device } = await sessionPromise;
    if (id !== currentScan) return;
    postMessage({ type: "ready", id: data.id, device });
    await running; // let a cancelled scan finish its last tile first
    if (id !== currentScan) return;
    const current = scan(session, data, () => id === currentScan);
    running = current.catch(() => {});
    await current;
  } catch (error) {
    if (!sessionPromise || !(await sessionPromise.catch(() => null))) sessionPromise = null;
    postMessage({ type: "error", id: data.id, message: String(error?.message || error) });
  }
};

async function loadSession(id) {
  importScripts(ORT + "ort.webgpu.min.js");
  ort.env.wasm.wasmPaths = ORT;
  ort.env.logLevel = "error";
  const bytes = await loadModel(id);
  postMessage({ type: "starting", id });
  const adapter = await self.navigator.gpu?.requestAdapter().catch(() => null);
  if (adapter) {
    try {
      const session = await ort.InferenceSession.create(bytes, { executionProviders: ["webgpu"] });
      return { session, device: "gpu" };
    } catch (error) {
      console.warn("Graphics chip unavailable, using the processor instead", error);
    }
  }
  const session = await ort.InferenceSession.create(bytes, { executionProviders: ["wasm"] });
  return { session, device: "cpu" };
}

async function loadModel(id) {
  const cache = await self.caches?.open(MODEL_CACHE).catch(() => null);
  const saved = await cache?.match(MODEL_HOSTED);
  if (saved) return new Uint8Array(await saved.arrayBuffer());

  let response = await fetch(MODEL_LOCAL).catch(() => null);
  const isModel = (r) => r?.ok && !(r.headers.get("content-type") || "").includes("text/html");
  if (!isModel(response)) response = await fetch(MODEL_HOSTED);
  if (!response.ok) throw new Error(`The detector could not be downloaded (${response.status}).`);

  const reader = response.body.getReader();
  const bytes = new Uint8Array(MODEL_BYTES);
  let loaded = 0;
  let lastReport = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (loaded + value.length > MODEL_BYTES) throw new Error("The detector file has an unexpected size.");
    bytes.set(value, loaded);
    loaded += value.length;
    if (loaded - lastReport > 2e6) {
      lastReport = loaded;
      postMessage({ type: "download", id, loaded, total: MODEL_BYTES });
    }
  }
  if (loaded !== MODEL_BYTES) throw new Error("The detector download was cut short. Please try again.");
  // Saving is an optimisation: a full disk must not stop the scan.
  await cache?.put(MODEL_HOSTED, new Response(bytes)).catch(() => {});
  return bytes;
}

async function scan(session, { id, tiles, zoom, tileUrls }, active) {
  const canvas = new OffscreenCanvas(SIZE, SIZE);
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  const stats = { done: 0, missing: 0, failed: 0, total: tiles.length };
  const downloads = new Map();
  let next = 0;

  const fillQueue = () => {
    while (next < tiles.length && downloads.size < PARALLEL_DOWNLOADS) {
      const index = next++;
      downloads.set(index, fetchTile(tileUrls[index % tileUrls.length], zoom, tiles[index]));
    }
  };

  fillQueue();
  for (let index = 0; index < tiles.length; index++) {
    const image = await downloads.get(index);
    downloads.delete(index);
    if (!active()) return;
    fillQueue();

    let shapes = [];
    if (image === "missing") stats.missing++;
    else if (image === "failed") stats.failed++;
    else {
      ctx.drawImage(image, 0, 0);
      image.close();
      const input = new ort.Tensor("float32", prepare(ctx.getImageData(0, 0, SIZE, SIZE).data), [1, 3, SIZE, SIZE]);
      const output = await session.run({ [session.inputNames[0]]: input });
      const tensor = output[session.outputNames[0]];
      const probabilities = await tensor.getData();
      shapes = findShapes(probabilities, tiles[index], zoom);
      tensor.dispose();
      if (!active()) return;
    }
    stats.done++;
    if (shapes.length || stats.done % 5 === 0 || stats.done === stats.total) {
      postMessage({ type: "progress", id, stats: { ...stats }, shapes });
    }
  }
  postMessage({ type: "done", id, stats });
}

async function fetchTile(tileUrl, z, [x, y]) {
  const url = tileUrl.replace("{z}", z).replace("{x}", x).replace("{y}", y);
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await fetch(url);
      if (response.status === 404) return "missing";
      if (!response.ok) throw new Error(response.status);
      const blob = await response.blob();
      if (blob.size === NO_IMAGERY_BYTES) return "missing";
      return await createImageBitmap(blob);
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 400 * 3 ** attempt));
    }
  }
  return "failed";
}

/* Stretch contrast a little per colour channel, then apply the model's normalisation. */
function prepare(rgba) {
  const mean = [0.485, 0.456, 0.406];
  const std = [0.229, 0.224, 0.225];
  const out = new Float32Array(3 * N);
  for (let c = 0; c < 3; c++) {
    const histogram = new Uint32Array(256);
    for (let i = 0; i < N; i++) histogram[rgba[i * 4 + c]]++;
    let low = 0;
    let high = 255;
    for (let v = 0, sum = 0; v < 256; v++) {
      sum += histogram[v];
      if (sum < N * 0.01) low = v;
      if (sum < N * 0.99) high = v;
    }
    if (high - low < MIN_CONTRAST) {
      low -= ((MIN_CONTRAST - (high - low)) * low) / 255;
      high = low + MIN_CONTRAST;
    }
    for (let i = 0; i < N; i++) {
      const value = Math.min(1, Math.max(0, (rgba[i * 4 + c] - low) / (high - low)));
      out[c * N + i] = (value - mean[c]) / std[c];
    }
  }
  return out;
}

/* Group touching solar pixels into shapes and convert them to map coordinates. */
function findShapes(p, [tileX, tileY], zoom) {
  const world = 2 ** zoom * SIZE;
  const toLatLon = (px, py) => {
    const lon = ((tileX * SIZE + px) / world) * 360 - 180;
    const lat = (Math.atan(Math.sinh(Math.PI * (1 - (2 * (tileY * SIZE + py)) / world))) * 180) / Math.PI;
    return [lat, lon];
  };
  const metresPerPixel = (40075016.686 / world) * Math.cos((toLatLon(128, 128)[0] * Math.PI) / 180);
  const minPixels = MIN_AREA_M2 / metresPerPixel ** 2;
  const seen = new Uint8Array(N);
  const shapes = [];

  for (let start = 0; start < N; start++) {
    if (seen[start] || p[start] <= MASK_THRESHOLD) continue;
    const stack = [start];
    const pixels = [];
    seen[start] = 1;
    let peak = 0;
    while (stack.length) {
      const i = stack.pop();
      const x = i % SIZE;
      const y = (i / SIZE) | 0;
      pixels.push([x, y]);
      if (p[i] > peak) peak = p[i];
      const visit = (j) => {
        if (!seen[j] && p[j] > MASK_THRESHOLD) {
          seen[j] = 1;
          stack.push(j);
        }
      };
      if (x > 0) visit(i - 1);
      if (x < SIZE - 1) visit(i + 1);
      if (y > 0) visit(i - SIZE);
      if (y < SIZE - 1) visit(i + SIZE);
    }
    if (peak < MIN_PEAK || pixels.length < minPixels) continue;
    let sumX = 0;
    let sumY = 0;
    for (const [x, y] of pixels) {
      sumX += x + 0.5;
      sumY += y + 0.5;
    }
    shapes.push({
      center: toLatLon(sumX / pixels.length, sumY / pixels.length),
      outline: hull(pixels).map(([x, y]) => toLatLon(x, y)),
      area: pixels.length * metresPerPixel ** 2,
      peak,
    });
  }
  return shapes;
}

/* Convex hull (monotone chain) around pixel corners. */
function hull(pixels) {
  const rows = new Map();
  for (const [x, y] of pixels) {
    const row = rows.get(y);
    if (!row) rows.set(y, [x, x]);
    else {
      if (x < row[0]) row[0] = x;
      if (x > row[1]) row[1] = x;
    }
  }
  const points = [];
  for (const [y, [a, b]] of rows) points.push([a, y], [a, y + 1], [b + 1, y], [b + 1, y + 1]);
  points.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const half = (list) => {
    const out = [];
    for (const point of list) {
      while (out.length > 1 && cross(out[out.length - 2], out[out.length - 1], point) <= 0) out.pop();
      out.push(point);
    }
    out.pop();
    return out;
  };
  return [...half(points), ...half(points.reverse())];
}
