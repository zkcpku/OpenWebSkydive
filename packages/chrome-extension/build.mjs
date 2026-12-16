import * as esbuild from "esbuild";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outdir = path.join(__dirname, "dist");
const iconsDir = path.join(outdir, "icons");
const isWatch = process.argv.includes("--watch");

fs.mkdirSync(iconsDir, { recursive: true });

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function generateOrbIconPng(size) {
  const stride = size * 4 + 1;
  const raw = Buffer.alloc(stride * size);
  const cx = (size - 1) / 2;
  const cy = (size - 1) / 2;
  const radius = size * 0.44;

  for (let y = 0; y < size; y++) {
    raw[y * stride] = 0; // filter None
    for (let x = 0; x < size; x++) {
      const dx = x - cx;
      const dy = y - cy;
      const dist = Math.hypot(dx, dy);
      const idx = y * stride + 1 + x * 4;
      if (dist > radius + 1) {
        raw[idx + 3] = 0;
        continue;
      }
      const edgeAlpha = Math.max(0, Math.min(1, radius + 1 - dist));
      const t = (x + y) / (2 * size);
      // Sky-blue (#38bdf8) -> Indigo (#6366f1) optical orb with inner highlight
      const glow = Math.max(0, 1 - Math.hypot(dx + radius * 0.28, dy + radius * 0.28) / (radius * 0.9));
      const r = Math.min(255, Math.round(56 * (1 - t) + 99 * t + glow * 85));
      const g = Math.min(255, Math.round(189 * (1 - t) + 102 * t + glow * 55));
      const b = Math.min(255, Math.round(248 * (1 - t) + 241 * t + glow * 15));
      raw[idx] = r;
      raw[idx + 1] = g;
      raw[idx + 2] = b;
      raw[idx + 3] = Math.round(edgeAlpha * 255);
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const idat = zlib.deflateSync(raw);

  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function copyStaticAssets() {
  fs.copyFileSync(path.join(__dirname, "manifest.json"), path.join(outdir, "manifest.json"));
  fs.copyFileSync(path.join(__dirname, "src/sidepanel.html"), path.join(outdir, "sidepanel.html"));
  fs.copyFileSync(path.join(__dirname, "src/sidepanel.css"), path.join(outdir, "sidepanel.css"));
  fs.copyFileSync(path.join(__dirname, "src/audio-worklet.js"), path.join(outdir, "audio-worklet.js"));
  fs.copyFileSync(
    path.join(__dirname, "src/mic-permission.html"),
    path.join(outdir, "mic-permission.html")
  );
  for (const sz of [16, 48, 128]) {
    fs.writeFileSync(path.join(iconsDir, `icon${sz}.png`), generateOrbIconPng(sz));
  }
}

copyStaticAssets();

const commonConfig = {
  bundle: true,
  sourcemap: true,
  target: "chrome120",
  logLevel: "info",
};

// Service worker & extension pages use ESM
const esmCtx = await esbuild.context({
  ...commonConfig,
  entryPoints: [
    path.join(__dirname, "src/background.ts"),
    path.join(__dirname, "src/sidepanel.ts"),
    path.join(__dirname, "src/mic-permission.ts"),
  ],
  outdir,
  format: "esm",
});

// Content script uses IIFE so it can be re-executed cleanly via `chrome.scripting.executeScript`
const contentCtx = await esbuild.context({
  ...commonConfig,
  entryPoints: [path.join(__dirname, "src/content-overlay.ts")],
  outdir,
  format: "iife",
});

if (isWatch) {
  await Promise.all([esmCtx.watch(), contentCtx.watch()]);
  console.log("[chrome-extension] Watching for changes...");
} else {
  await Promise.all([esmCtx.rebuild(), contentCtx.rebuild()]);
  await Promise.all([esmCtx.dispose(), contentCtx.dispose()]);
  console.log(`[chrome-extension] Unpacked MV3 extension built at ${outdir}`);
}
