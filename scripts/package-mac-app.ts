import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { deflateSync } from "node:zlib";

const execFileAsync = promisify(execFile);

const REPO_ROOT = resolve(import.meta.dirname, "..");
const DESKTOP_DIR = join(REPO_ROOT, "apps", "desktop");
const DESKTOP_OUT_DIR = join(DESKTOP_DIR, "out");
const DIST_DIR = join(DESKTOP_DIR, "dist");
const TARGET_APP_DIR = join(DIST_DIR, "snap.app");
const SOURCE_ELECTRON_APP = join(DESKTOP_DIR, "node_modules", "electron", "dist", "Electron.app");

const BUNDLE_ID = "com.snap.desktop";
const APP_NAME = "snap";

const ICONSET_ENTRIES: readonly { readonly fileName: string; readonly size: number }[] = [
  { fileName: "icon_16x16.png", size: 16 },
  { fileName: "icon_16x16@2x.png", size: 32 },
  { fileName: "icon_32x32.png", size: 32 },
  { fileName: "icon_32x32@2x.png", size: 64 },
  { fileName: "icon_128x128.png", size: 128 },
  { fileName: "icon_128x128@2x.png", size: 256 },
  { fileName: "icon_256x256.png", size: 256 },
  { fileName: "icon_256x256@2x.png", size: 512 },
  { fileName: "icon_512x512.png", size: 512 },
  { fileName: "icon_512x512@2x.png", size: 1024 },
] as const;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i] ?? 0;
    c = (CRC_TABLE[(c ^ b) & 0xff] ?? 0) ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Uint8Array): Buffer {
  const typeBytes = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.byteLength, 0);

  const crcInput = Buffer.concat([typeBytes, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);

  return Buffer.concat([lenBuf, typeBytes, data, crcBuf]);
}

function encodeRgbaPng(rgba: Uint8Array, width: number, height: number): Buffer {
  const rowBytes = width * 4;
  const raw = Buffer.alloc((rowBytes + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const destRow = y * (rowBytes + 1);
    raw[destRow] = 0;
    const srcStart = y * rowBytes;
    raw.set(rgba.subarray(srcStart, srcStart + rowBytes), destRow + 1);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const compressed = deflateSync(raw, { level: 6 });

  return Buffer.concat([
    signature,
    makePngChunk("IHDR", ihdr),
    makePngChunk("IDAT", compressed),
    makePngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function clampByte(value: number): number {
  return Math.max(0, Math.min(255, Math.round(value)));
}

function sdfRoundedRect(
  px: number,
  py: number,
  cx: number,
  cy: number,
  halfW: number,
  halfH: number,
  radius: number,
): number {
  const dx = Math.abs(px - cx) - (halfW - radius);
  const dy = Math.abs(py - cy) - (halfH - radius);
  const outside = Math.hypot(Math.max(dx, 0), Math.max(dy, 0));
  const inside = Math.min(Math.max(dx, dy), 0);
  return outside + inside - radius;
}

function sdfSegment(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const pax = px - ax;
  const pay = py - ay;
  const bax = bx - ax;
  const bay = by - ay;
  const denom = bax * bax + bay * bay;
  const t = denom > 0 ? Math.max(0, Math.min(1, (pax * bax + pay * bay) / denom)) : 0;
  return Math.hypot(pax - bax * t, pay - bay * t);
}

function renderSnapIconPng(size: number): Buffer {
  const rgba = new Uint8Array(size * size * 4);
  const half = size / 2;
  // Standard macOS Big Sur+ icon inset (~9.5% margin around the squircle)
  const squircleHalf = size * 0.405;
  const squircleRadius = size * 0.185;
  const borderWidth = Math.max(1, size * 0.014);

  const reticleMin = size * 0.285;
  const reticleMax = size - reticleMin;
  const arm = size * 0.13;
  const strokeRadius = Math.max(0.75, size * 0.025);
  const dotRadius = Math.max(1.1, size * 0.058);

  const segments: readonly (readonly [number, number, number, number])[] = [
    [reticleMin, reticleMin + arm, reticleMin, reticleMin],
    [reticleMin, reticleMin, reticleMin + arm, reticleMin],
    [reticleMax - arm, reticleMin, reticleMax, reticleMin],
    [reticleMax, reticleMin, reticleMax, reticleMin + arm],
    [reticleMax, reticleMax - arm, reticleMax, reticleMax],
    [reticleMax, reticleMax, reticleMax - arm, reticleMax],
    [reticleMin + arm, reticleMax, reticleMin, reticleMax],
    [reticleMin, reticleMax, reticleMin, reticleMax - arm],
  ];

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const px = x + 0.5;
      const py = y + 0.5;
      const boxDist = sdfRoundedRect(
        px,
        py,
        half,
        half,
        squircleHalf,
        squircleHalf,
        squircleRadius,
      );
      const boxAlpha = Math.max(0, Math.min(1, 0.5 - boxDist));
      if (boxAlpha <= 0) continue;

      // Subtle top-down sheen + crisp 1px white hairline border on Pure Black #0a0a0a
      const verticalNorm = Math.max(
        0,
        Math.min(1, (py - (half - squircleHalf)) / (squircleHalf * 2)),
      );
      const baseBg = 18 - verticalNorm * 10;
      const borderAlpha =
        Math.max(0, Math.min(1, 1 - Math.abs(boxDist + borderWidth * 0.8) / borderWidth)) * 0.26;

      let minDist = Math.hypot(px - half, py - half) - dotRadius;
      for (const [ax, ay, bx, by] of segments) {
        const d = sdfSegment(px, py, ax, ay, bx, by) - strokeRadius;
        if (d < minDist) minDist = d;
      }
      const fgCov = Math.max(0, Math.min(1, 0.5 - minDist));

      const withBorder = baseBg * (1 - borderAlpha) + 255 * borderAlpha;
      const gray = clampByte(withBorder * (1 - fgCov) + 250 * fgCov);
      const alpha = clampByte(boxAlpha * 255);

      const offset = (y * size + x) * 4;
      rgba[offset] = gray;
      rgba[offset + 1] = gray;
      rgba[offset + 2] = gray;
      rgba[offset + 3] = alpha;
    }
  }

  return encodeRgbaPng(rgba, size, size);
}

async function generateIcns(outputIcnsPath: string): Promise<void> {
  const workDir = await mkdtemp(join(tmpdir(), "snap-icns-"));
  const iconsetDir = join(workDir, "snap.iconset");
  try {
    await mkdir(iconsetDir, { recursive: true });
    const cache = new Map<number, Buffer>();
    for (const entry of ICONSET_ENTRIES) {
      let png = cache.get(entry.size);
      if (!png) {
        png = renderSnapIconPng(entry.size);
        cache.set(entry.size, png);
      }
      await writeFile(join(iconsetDir, entry.fileName), png);
    }
    await execFileAsync("/usr/bin/iconutil", ["-c", "icns", iconsetDir, "-o", outputIcnsPath]);
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function setPlistValue(
  plistPath: string,
  key: string,
  type: "string" | "bool",
  value: string,
): Promise<void> {
  await execFileAsync("/usr/bin/plutil", ["-replace", key, `-${type}`, value, plistPath]);
}

async function main(): Promise<void> {
  if (process.platform !== "darwin") {
    throw new Error("scripts/package-mac-app.ts only supports macOS.");
  }
  if (!existsSync(SOURCE_ELECTRON_APP)) {
    throw new Error(`Electron.app not found at ${SOURCE_ELECTRON_APP}`);
  }
  if (!existsSync(join(DESKTOP_OUT_DIR, "main", "index.js"))) {
    throw new Error("Built desktop output not found. Run `bun run desktop:build` first.");
  }

  await mkdir(DIST_DIR, { recursive: true });
  await rm(TARGET_APP_DIR, { recursive: true, force: true });

  // Use native `cp -R` to preserve macOS Framework symlinks cleanly
  await execFileAsync("/bin/cp", ["-R", SOURCE_ELECTRON_APP, TARGET_APP_DIR]);

  const contentsDir = join(TARGET_APP_DIR, "Contents");
  const macOsDir = join(contentsDir, "MacOS");
  const resourcesDir = join(contentsDir, "Resources");
  const appResourcesDir = join(resourcesDir, "app");

  await rename(join(macOsDir, "Electron"), join(macOsDir, APP_NAME));
  await rm(join(resourcesDir, "default_app.asar"), { force: true });
  await rm(join(resourcesDir, "electron.icns"), { force: true });

  await mkdir(appResourcesDir, { recursive: true });
  await cp(DESKTOP_OUT_DIR, join(appResourcesDir, "out"), { recursive: true });

  const packagedManifest = {
    name: APP_NAME,
    version: "0.1.0",
    private: true,
    type: "module",
    main: "./out/main/index.js",
  };
  await writeFile(
    join(appResourcesDir, "package.json"),
    `${JSON.stringify(packagedManifest, null, 2)}\n`,
    "utf8",
  );

  await generateIcns(join(resourcesDir, `${APP_NAME}.icns`));

  const infoPlistPath = join(contentsDir, "Info.plist");
  await setPlistValue(infoPlistPath, "CFBundleName", "string", APP_NAME);
  await setPlistValue(infoPlistPath, "CFBundleDisplayName", "string", APP_NAME);
  await setPlistValue(infoPlistPath, "CFBundleExecutable", "string", APP_NAME);
  await setPlistValue(infoPlistPath, "CFBundleIdentifier", "string", BUNDLE_ID);
  await setPlistValue(infoPlistPath, "CFBundleIconFile", "string", APP_NAME);
  await setPlistValue(
    infoPlistPath,
    "NSScreenCaptureUsageDescription",
    "string",
    "snap 需要屏幕录制权限以捕获屏幕区域、识别窗口边界与离线 OCR。所有数据仅保存在本机。",
  );
  await setPlistValue(infoPlistPath, "ApplePersistenceIgnoreState", "bool", "true");

  // Ad-hoc sign nested frameworks first, then bind outer snap.app Info.plist with stable bundle ID
  await execFileAsync("/usr/bin/codesign", ["--force", "--deep", "--sign", "-", TARGET_APP_DIR]);
  await execFileAsync("/usr/bin/codesign", [
    "--force",
    "--sign",
    "-",
    "--identifier",
    BUNDLE_ID,
    TARGET_APP_DIR,
  ]);
  await execFileAsync("/usr/bin/codesign", ["--verify", "--deep", "--strict", TARGET_APP_DIR]);

  console.log(`Built standalone macOS app: ${TARGET_APP_DIR}`);
}

await main();
