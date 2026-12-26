import { mkdir, rm, copyFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";
import * as esbuild from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const isTestMode = process.argv.includes("--test");

const DIST_DIR = path.join(__dirname, "dist");
const DIST_TESTS_DIR = path.join(__dirname, "dist-tests");

// ---------------------------------------------------------------------------
// Minimal pure-Node PNG encoder (zero external deps) for geometric vector icon
// ---------------------------------------------------------------------------

const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[i] = c >>> 0;
}

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgba) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter type None
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }

  const idat = deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function clamp01(v) {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function distToSegment(px, py, ax, ay, bx, by) {
  const vx = bx - ax;
  const vy = by - ay;
  const wx = px - ax;
  const wy = py - ay;
  const lenSq = vx * vx + vy * vy;
  const t = lenSq === 0 ? 0 : clamp01((wx * vx + wy * vy) / lenSq);
  const dx = px - (ax + t * vx);
  const dy = py - (ay + t * vy);
  return Math.hypot(dx, dy);
}

function roundedRectSdf(px, py, cx, cy, halfW, halfH, r) {
  const qx = Math.abs(px - cx) - (halfW - r);
  const qy = Math.abs(py - cy) - (halfH - r);
  return (
    Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) +
    Math.min(Math.max(qx, qy), 0) -
    r
  );
}

function pointInPolygon(px, py, pts) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const xi = pts[i][0];
    const yi = pts[i][1];
    const xj = pts[j][0];
    const yj = pts[j][1];
    const intersect =
      yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

/**
 * Renders the exact razor-sharp yoink packet-chevron mark from assets/logo.svg:
 * matte #F2F2F2 tile with subtle #27272A edge, floating square packet,
 * sharp downward snatch chevron, and crisp baseline catch bar (#09090B).
 */
function renderIconPng(size) {
  const samples = 4;
  const rgba = Buffer.alloc(size * size * 4);
  const borderWidth = size <= 16 ? 0.055 : 0.032;
  const chevronPts = [
    [27 / 128, 50 / 128],
    [64 / 128, 87 / 128],
    [101 / 128, 50 / 128],
    [89 / 128, 38 / 128],
    [64 / 128, 63 / 128],
    [39 / 128, 38 / 128],
  ];

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let sumR = 0;
      let sumG = 0;
      let sumB = 0;
      let sumA = 0;

      for (let sy = 0; sy < samples; sy++) {
        for (let sx = 0; sx < samples; sx++) {
          const u = (x + (sx + 0.5) / samples) / size;
          const v = (y + (sy + 0.5) / samples) / size;

          const tileDist = roundedRectSdf(u, v, 0.5, 0.5, 0.468, 0.468, 0.125);
          if (tileDist > 0) {
            continue;
          }

          let r = 242;
          let g = 242;
          let b = 242;
          if (tileDist > -borderWidth) {
            r = 39;
            g = 39;
            b = 42;
          } else {
            const inPacket = u >= 52 / 128 && u <= 76 / 128 && v >= 24 / 128 && v <= 48 / 128;
            const inChevron = pointInPolygon(u, v, chevronPts);
            const inBar = u >= 27 / 128 && u <= 101 / 128 && v >= 96 / 128 && v <= 108 / 128;
            if (inPacket || inChevron || inBar) {
              r = 9;
              g = 9;
              b = 11;
            }
          }

          sumR += r;
          sumG += g;
          sumB += b;
          sumA += 255;
        }
      }

      const n = samples * samples;
      const offset = (y * size + x) * 4;
      if (sumA > 0) {
        const alphaSamples = sumA / 255;
        rgba[offset] = Math.round(sumR / alphaSamples);
        rgba[offset + 1] = Math.round(sumG / alphaSamples);
        rgba[offset + 2] = Math.round(sumB / alphaSamples);
        rgba[offset + 3] = Math.round(sumA / n);
      }
    }
  }

  return encodePng(size, size, rgba);
}

async function generateIcons(outDir) {
  const iconsDir = path.join(outDir, "icons");
  await mkdir(iconsDir, { recursive: true });
  for (const size of [16, 32, 48, 128]) {
    const png = renderIconPng(size);
    await writeFile(path.join(iconsDir, `icon-${size}.png`), png);
  }
}

async function buildExtension() {
  await rm(DIST_DIR, { recursive: true, force: true });
  await mkdir(DIST_DIR, { recursive: true });

  await Promise.all([
    esbuild.build({
      entryPoints: [path.join(__dirname, "src/background/service-worker.ts")],
      bundle: true,
      format: "esm",
      platform: "browser",
      target: ["chrome114"],
      outfile: path.join(DIST_DIR, "background.js"),
      sourcemap: false,
      minify: false,
      legalComments: "none",
    }),
    esbuild.build({
      entryPoints: [path.join(__dirname, "src/popup/popup.ts")],
      bundle: true,
      format: "esm",
      platform: "browser",
      target: ["chrome114"],
      outfile: path.join(DIST_DIR, "popup.js"),
      sourcemap: false,
      minify: false,
      legalComments: "none",
    }),
    esbuild.build({
      entryPoints: [path.join(__dirname, "src/options/options.ts")],
      bundle: true,
      format: "esm",
      platform: "browser",
      target: ["chrome114"],
      outfile: path.join(DIST_DIR, "options.js"),
      sourcemap: false,
      minify: false,
      legalComments: "none",
    }),
  ]);

  await Promise.all([
    copyFile(path.join(__dirname, "manifest.json"), path.join(DIST_DIR, "manifest.json")),
    copyFile(path.join(__dirname, "src/popup/popup.html"), path.join(DIST_DIR, "popup.html")),
    copyFile(path.join(__dirname, "src/popup/popup.css"), path.join(DIST_DIR, "popup.css")),
    copyFile(path.join(__dirname, "src/options/options.html"), path.join(DIST_DIR, "options.html")),
    copyFile(path.join(__dirname, "src/options/options.css"), path.join(DIST_DIR, "options.css")),
    generateIcons(DIST_DIR),
  ]);

  console.log("Built Yoink MV3 extension into dist/");
}

async function buildTests() {
  await rm(DIST_TESTS_DIR, { recursive: true, force: true });
  await mkdir(DIST_TESTS_DIR, { recursive: true });

  const testsDir = path.join(__dirname, "tests");
  const entries = (await readdir(testsDir))
    .filter((name) => name.endsWith(".test.ts"))
    .map((name) => path.join(testsDir, name));

  if (entries.length === 0) {
    throw new Error("No *.test.ts files found in tests/");
  }

  await esbuild.build({
    entryPoints: entries,
    bundle: true,
    format: "esm",
    platform: "node",
    target: ["node20"],
    outdir: DIST_TESTS_DIR,
    outExtension: { ".js": ".mjs" },
    sourcemap: false,
    legalComments: "none",
  });

  console.log(`Built ${entries.length} test bundle(s) into dist-tests/`);
}

if (isTestMode) {
  await buildTests();
} else {
  await buildExtension();
}
