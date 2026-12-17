import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { deflateSync } from "node:zlib";
import { decodePngToRgba, detectQrCodesInPngBuffer } from "./windows-qr";

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb8_8320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffff_ffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffff_ffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(data.length, 0);
  header.write(type, 4, 4, "ascii");
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([header.subarray(4), data])), 0);
  return Buffer.concat([header, data, crcBuf]);
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function encodePng(options: {
  readonly width: number;
  readonly height: number;
  readonly colorType: 0 | 2 | 3 | 4 | 6;
  readonly rawRows: readonly Uint8Array[];
  readonly filterType?: 0 | 1 | 2 | 3 | 4;
  readonly palette?: Uint8Array;
  readonly transparency?: Uint8Array;
}): Buffer {
  const { width, height, colorType, rawRows, filterType = 0, palette, transparency } = options;
  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : 1;
  const stride = width * bpp;
  const filtered = Buffer.alloc(height * (1 + stride));

  for (let y = 0; y < height; y += 1) {
    const row = rawRows[y]!;
    const prev = y > 0 ? rawRows[y - 1]! : new Uint8Array(stride);
    const outOff = y * (1 + stride);
    filtered[outOff] = filterType;
    for (let x = 0; x < stride; x += 1) {
      const cur = row[x]!;
      const left = x >= bpp ? row[x - bpp]! : 0;
      const up = prev[x]!;
      const upLeft = x >= bpp ? prev[x - bpp]! : 0;
      let val = cur;
      if (filterType === 1) val = (cur - left) & 0xff;
      else if (filterType === 2) val = (cur - up) & 0xff;
      else if (filterType === 3) val = (cur - ((left + up) >> 1)) & 0xff;
      else if (filterType === 4) val = (cur - paeth(left, up, upLeft)) & 0xff;
      filtered[outOff + 1 + x] = val;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = colorType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const chunks: Buffer[] = [
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
  ];
  if (palette) chunks.push(pngChunk("PLTE", Buffer.from(palette)));
  if (transparency) chunks.push(pngChunk("tRNS", Buffer.from(transparency)));
  chunks.push(pngChunk("IDAT", deflateSync(filtered)));
  chunks.push(pngChunk("IEND", Buffer.alloc(0)));
  return Buffer.concat(chunks);
}

function gfMul(a: number, b: number): number {
  let res = 0;
  let x = a;
  let y = b;
  for (let i = 0; i < 8; i += 1) {
    if ((y & 1) !== 0) res ^= x;
    const hi = x & 0x80;
    x = (x << 1) & 0xff;
    if (hi !== 0) x ^= 0x1d;
    y >>>= 1;
  }
  return res;
}

/**
 * Minimal ISO/IEC 18004 Version 2-L (25x25, up to 32 UTF-8 bytes) QR matrix generator for tests.
 */
function generateQrV2LMatrix(payload: string): readonly (readonly boolean[])[] {
  const bytes = Buffer.from(payload, "utf8");
  if (bytes.length > 32) {
    throw new Error(`Test QR payload too long for V2-L (${bytes.length} > 32)`);
  }

  const bits: number[] = [];
  const pushBits = (value: number, count: number): void => {
    for (let i = count - 1; i >= 0; i -= 1) {
      bits.push((value >>> i) & 1);
    }
  };
  pushBits(0b0100, 4); // Byte mode
  pushBits(bytes.length, 8);
  for (const byte of bytes) pushBits(byte, 8);
  const dataCapacityBits = 34 * 8;
  pushBits(0, Math.min(4, dataCapacityBits - bits.length));
  while (bits.length % 8 !== 0) bits.push(0);

  const dataCodewords: number[] = [];
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let k = 0; k < 8; k += 1) b = (b << 1) | bits[i + k]!;
    dataCodewords.push(b);
  }
  const padBytes = [0xec, 0x11];
  for (let i = 0; dataCodewords.length < 34; i += 1) {
    dataCodewords.push(padBytes[i % 2]!);
  }

  // GF(256) Reed-Solomon with primitive poly 0x11d, 10 EC codewords
  let gen = [1];
  let root = 1;
  for (let i = 0; i < 10; i += 1) {
    const next = Array.from({ length: gen.length + 1 }, () => 0);
    for (let j = 0; j < gen.length; j += 1) {
      next[j] = (next[j]! ^ gen[j]!) & 0xff;
      next[j + 1] = (next[j + 1]! ^ gfMul(gen[j]!, root)) & 0xff;
    }
    gen = next;
    root = gfMul(root, 2);
  }
  const ec = Array.from({ length: 10 }, () => 0);
  for (const cw of dataCodewords) {
    const factor = cw ^ ec[0]!;
    ec.shift();
    ec.push(0);
    for (let j = 0; j < 10; j += 1) {
      ec[j] = (ec[j]! ^ gfMul(gen[j + 1]!, factor)) & 0xff;
    }
  }
  const codewords = [...dataCodewords, ...ec];

  const size = 25;
  const modules: boolean[][] = Array.from({ length: size }, () =>
    Array.from({ length: size }, () => false),
  );
  const isFunction: boolean[][] = Array.from({ length: size }, () =>
    Array.from({ length: size }, () => false),
  );

  const setFunc = (x: number, y: number, dark: boolean): void => {
    if (x < 0 || y < 0 || x >= size || y >= size) return;
    modules[y]![x] = dark;
    isFunction[y]![x] = true;
  };

  // Finder patterns + separators
  const drawFinder = (ox: number, oy: number): void => {
    for (let dy = -1; dy <= 7; dy += 1) {
      for (let dx = -1; dx <= 7; dx += 1) {
        const dist = Math.max(Math.abs(dx - 3), Math.abs(dy - 3));
        setFunc(ox + dx, oy + dy, dist !== 2 && dist !== 4);
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(size - 7, 0);
  drawFinder(0, size - 7);

  // Alignment pattern at (18, 18) for Version 2
  for (let dy = -2; dy <= 2; dy += 1) {
    for (let dx = -2; dx <= 2; dx += 1) {
      const dist = Math.max(Math.abs(dx), Math.abs(dy));
      setFunc(18 + dx, 18 + dy, dist !== 1);
    }
  }

  // Timing patterns
  for (let i = 8; i < size - 8; i += 1) {
    setFunc(i, 6, i % 2 === 0);
    setFunc(6, i, i % 2 === 0);
  }

  // Format info reservation + dark module
  const formatData = (0b01 << 3) | 0b000; // EC Level L (01), Mask 0 (000)
  let rem = formatData;
  for (let i = 0; i < 10; i += 1) rem = (rem << 1) ^ (((rem >>> 9) & 1) * 0x537);
  const formatBits = ((formatData << 10) | rem) ^ 0x5412;
  const formatBit = (idx: number): boolean => ((formatBits >>> idx) & 1) !== 0;

  for (let i = 0; i <= 5; i += 1) setFunc(8, i, formatBit(i));
  setFunc(8, 7, formatBit(6));
  setFunc(8, 8, formatBit(7));
  setFunc(7, 8, formatBit(8));
  for (let i = 9; i < 15; i += 1) setFunc(14 - i, 8, formatBit(i));

  for (let i = 0; i < 8; i += 1) setFunc(size - 1 - i, 8, formatBit(i));
  for (let i = 8; i < 15; i += 1) setFunc(8, size - 15 + i, formatBit(i));
  setFunc(8, size - 8, true); // Dark module

  // Zigzag data placement with mask 0: (x + y) % 2 === 0
  let bitIdx = 0;
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert += 1) {
      const y = upward ? size - 1 - vert : vert;
      for (let dx = 0; dx < 2; dx += 1) {
        const x = right - dx;
        if (isFunction[y]![x]) continue;
        const cwIdx = bitIdx >>> 3;
        const dark =
          cwIdx < codewords.length ? ((codewords[cwIdx]! >>> (7 - (bitIdx & 7))) & 1) !== 0 : false;
        bitIdx += 1;
        modules[y]![x] = (x + y) % 2 === 0 ? !dark : dark;
      }
    }
    upward = !upward;
  }

  return modules;
}

function renderQrCodesToRgbaPng(
  placements: readonly {
    readonly payload: string;
    readonly offsetX: number;
    readonly offsetY: number;
    readonly modulePx?: number;
    readonly inverted?: boolean;
  }[],
  canvasW: number,
  canvasH: number,
  options?: {
    readonly colorType?: 0 | 2 | 3 | 4 | 6;
    readonly filterType?: 0 | 1 | 2 | 3 | 4;
    readonly bgGray?: number;
  },
): Buffer {
  const colorType = options?.colorType ?? 6;
  const filterType = options?.filterType ?? 0;
  const bg = options?.bgGray ?? 255;

  const grayPixels = new Uint8Array(canvasW * canvasH).fill(bg);
  for (const item of placements) {
    const matrix = generateQrV2LMatrix(item.payload);
    const modPx = item.modulePx ?? 6;
    const quiet = 4;
    const totalMods = matrix.length + quiet * 2;
    const darkVal = item.inverted ? 255 : 0;
    const lightVal = item.inverted ? 0 : 255;

    for (let my = 0; my < totalMods; my += 1) {
      for (let mx = 0; mx < totalMods; mx += 1) {
        const inMatrix =
          mx >= quiet && mx < quiet + matrix.length && my >= quiet && my < quiet + matrix.length;
        const isDark = inMatrix && matrix[my - quiet]![mx - quiet]!;
        const lum = isDark ? darkVal : lightVal;
        for (let py = 0; py < modPx; py += 1) {
          const y = item.offsetY + my * modPx + py;
          if (y < 0 || y >= canvasH) continue;
          for (let px = 0; px < modPx; px += 1) {
            const x = item.offsetX + mx * modPx + px;
            if (x < 0 || x >= canvasW) continue;
            grayPixels[y * canvasW + x] = lum;
          }
        }
      }
    }
  }

  const rawRows: Uint8Array[] = [];
  for (let y = 0; y < canvasH; y += 1) {
    if (colorType === 0) {
      rawRows.push(grayPixels.subarray(y * canvasW, (y + 1) * canvasW));
    } else if (colorType === 2) {
      const row = new Uint8Array(canvasW * 3);
      for (let x = 0; x < canvasW; x += 1) {
        const g = grayPixels[y * canvasW + x]!;
        row[x * 3] = g;
        row[x * 3 + 1] = g;
        row[x * 3 + 2] = g;
      }
      rawRows.push(row);
    } else if (colorType === 4) {
      const row = new Uint8Array(canvasW * 2);
      for (let x = 0; x < canvasW; x += 1) {
        row[x * 2] = grayPixels[y * canvasW + x]!;
        row[x * 2 + 1] = 255;
      }
      rawRows.push(row);
    } else if (colorType === 3) {
      const row = new Uint8Array(canvasW);
      for (let x = 0; x < canvasW; x += 1) {
        row[x] = grayPixels[y * canvasW + x]! < 128 ? 0 : 1;
      }
      rawRows.push(row);
    } else {
      const row = new Uint8Array(canvasW * 4);
      for (let x = 0; x < canvasW; x += 1) {
        const g = grayPixels[y * canvasW + x]!;
        row[x * 4] = g;
        row[x * 4 + 1] = g;
        row[x * 4 + 2] = g;
        row[x * 4 + 3] = 255;
      }
      rawRows.push(row);
    }
  }

  return encodePng({
    width: canvasW,
    height: canvasH,
    colorType,
    rawRows,
    filterType,
    ...(colorType === 3
      ? {
          palette: new Uint8Array([0, 0, 0, 255, 255, 255]),
          transparency: new Uint8Array([255, 255]),
        }
      : {}),
  });
}

describe("windows-qr PNG decoder & offline QR detection", () => {
  it("decodes 8-bit PNGs across color types (0, 2, 3, 4, 6) and filter types (0..4)", () => {
    for (const colorType of [0, 2, 3, 4, 6] as const) {
      for (const filterType of [0, 1, 2, 3, 4] as const) {
        const png = renderQrCodesToRgbaPng(
          [{ payload: "https://snap.dev/ok", offsetX: 12, offsetY: 12, modulePx: 4 }],
          160,
          160,
          { colorType, filterType },
        );
        const decoded = decodePngToRgba(png);
        assert.ok(decoded, `colorType=${colorType} filterType=${filterType} should decode`);
        assert.equal(decoded.width, 160);
        assert.equal(decoded.height, 160);
        assert.equal(decoded.data.length, 160 * 160 * 4);
      }
    }
  });

  it("detects URL QR codes with accurate normalized bounding box and isUrl=true", () => {
    const png = renderQrCodesToRgbaPng(
      [{ payload: "https://example.com/docs", offsetX: 40, offsetY: 20, modulePx: 6 }],
      320,
      260,
      { colorType: 6, filterType: 4 },
    );

    const detected = detectQrCodesInPngBuffer(png);
    assert.equal(detected.length, 1);
    const qr = detected[0]!;
    assert.equal(qr.payload, "https://example.com/docs");
    assert.equal(qr.symbology, "QR");
    assert.equal(qr.isUrl, true);
    // Quiet zone is 4*6=24px, QR matrix is 25*6=150px
    assert.ok(qr.box.x > 0.15 && qr.box.x < 0.25, `unexpected box.x=${qr.box.x}`);
    assert.ok(qr.box.y > 0.12 && qr.box.y < 0.22, `unexpected box.y=${qr.box.y}`);
    assert.ok(qr.box.width > 0.4 && qr.box.width < 0.55, `unexpected box.width=${qr.box.width}`);
    assert.ok(
      qr.box.height > 0.5 && qr.box.height < 0.65,
      `unexpected box.height=${qr.box.height}`,
    );
  });

  it("rejects unsafe schemes and ASCII control characters from isUrl", () => {
    const unsafeJs = renderQrCodesToRgbaPng(
      [{ payload: "javascript:alert(1)", offsetX: 10, offsetY: 10, modulePx: 5 }],
      200,
      200,
    );
    const jsRes = detectQrCodesInPngBuffer(unsafeJs);
    assert.equal(jsRes.length, 1);
    assert.equal(jsRes[0]!.payload, "javascript:alert(1)");
    assert.equal(jsRes[0]!.isUrl, false);

    const controlCharUrl = renderQrCodesToRgbaPng(
      [{ payload: "https://example.com/\x07bad", offsetX: 10, offsetY: 10, modulePx: 5 }],
      200,
      200,
    );
    const ctrlRes = detectQrCodesInPngBuffer(controlCharUrl);
    assert.equal(ctrlRes.length, 1);
    assert.equal(ctrlRes[0]!.isUrl, false);

    const trailingNewlineUrl = renderQrCodesToRgbaPng(
      [{ payload: "https://example.com/\n", offsetX: 10, offsetY: 10, modulePx: 5 }],
      200,
      200,
    );
    const nlRes = detectQrCodesInPngBuffer(trailingNewlineUrl);
    assert.equal(nlRes.length, 1);
    assert.equal(nlRes[0]!.payload, "https://example.com/");
    assert.equal(nlRes[0]!.isUrl, false);
  });

  it("detects multiple distinct QR codes (including inverted) and deduplicates identical payloads", () => {
    const png = renderQrCodesToRgbaPng(
      [
        { payload: "https://a.example/one", offsetX: 10, offsetY: 20, modulePx: 5 },
        { payload: "SNAP-TOKEN-42", offsetX: 220, offsetY: 20, modulePx: 5, inverted: true },
        { payload: "https://a.example/one", offsetX: 10, offsetY: 220, modulePx: 5 },
      ],
      420,
      420,
      { bgGray: 200 },
    );

    const detected = detectQrCodesInPngBuffer(png);
    assert.equal(detected.length, 2);
    const byPayload = new Map(detected.map((d) => [d.payload, d]));
    assert.equal(byPayload.get("https://a.example/one")?.isUrl, true);
    assert.equal(byPayload.get("SNAP-TOKEN-42")?.isUrl, false);
  });

  it("returns null / empty array cleanly on corrupt, truncated, or unsupported PNG buffers", () => {
    assert.equal(decodePngToRgba(Buffer.alloc(0)), null);
    assert.equal(decodePngToRgba(Buffer.from("not a png")), null);
    assert.deepEqual(
      detectQrCodesInPngBuffer(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a])),
      [],
    );

    // Interlaced PNG (interlaceMethod = 1) returns null gracefully
    const valid = renderQrCodesToRgbaPng(
      [{ payload: "hello", offsetX: 0, offsetY: 0, modulePx: 4 }],
      140,
      140,
    );
    const interlaced = Buffer.from(valid);
    interlaced[28] = 1;
    assert.equal(decodePngToRgba(interlaced), null);
    assert.deepEqual(detectQrCodesInPngBuffer(interlaced), []);

    // Corrupt zlib stream inside IDAT
    const corruptIdat = Buffer.concat([
      valid.subarray(0, 33),
      pngChunk("IDAT", Buffer.from([0x78, 0x9c, 0xff, 0xff, 0xff])),
      pngChunk("IEND", Buffer.alloc(0)),
    ]);
    assert.equal(decodePngToRgba(corruptIdat), null);
    assert.deepEqual(detectQrCodesInPngBuffer(corruptIdat), []);
  });

  it("downscales oversized (>2000px) PNGs with accurate normalized QR boxes and scans 4K non-QR frames fast", () => {
    // 2400x1800 canvas with a QR code at offset (480, 360), modulePx=12:
    // Quiet zone = 4*12 = 48px -> QR matrix spans [528..828] x [408..708]
    // Expected normalized box: x=528/2400=0.22, y=408/1800=0.2267, w=300/2400=0.125, h=300/1800=0.1667
    const largeQrPng = renderQrCodesToRgbaPng(
      [{ payload: "https://snap.dev/4k-qr", offsetX: 480, offsetY: 360, modulePx: 12 }],
      2400,
      1800,
      { colorType: 6, filterType: 0 },
    );

    const detected = detectQrCodesInPngBuffer(largeQrPng);
    assert.equal(detected.length, 1);
    const qr = detected[0]!;
    assert.equal(qr.payload, "https://snap.dev/4k-qr");
    assert.equal(qr.isUrl, true);
    assert.ok(Math.abs(qr.box.x - 0.22) < 0.02, `unexpected downscaled box.x=${qr.box.x}`);
    assert.ok(Math.abs(qr.box.y - 0.2267) < 0.02, `unexpected downscaled box.y=${qr.box.y}`);
    assert.ok(
      Math.abs(qr.box.width - 0.125) < 0.02,
      `unexpected downscaled box.width=${qr.box.width}`,
    );
    assert.ok(
      Math.abs(qr.box.height - 0.1667) < 0.02,
      `unexpected downscaled box.height=${qr.box.height}`,
    );

    // 4K (3840x2160) non-QR desktop frame must complete without multi-second main-thread stall
    const w = 3840;
    const h = 2160;
    const sidebarRow = new Uint8Array(w * 4);
    const headerRow = new Uint8Array(w * 4);
    for (let x = 0; x < w; x += 1) {
      const off = x * 4;
      const bodyV = x < 600 ? 32 : 245;
      sidebarRow[off] = bodyV;
      sidebarRow[off + 1] = bodyV;
      sidebarRow[off + 2] = bodyV;
      sidebarRow[off + 3] = 255;
      headerRow[off] = 48;
      headerRow[off + 1] = 48;
      headerRow[off + 2] = 54;
      headerRow[off + 3] = 255;
    }
    const rawRows: Uint8Array[] = [];
    for (let y = 0; y < h; y += 1) {
      rawRows.push(y < 120 ? headerRow : sidebarRow);
    }
    const png4k = encodePng({ width: w, height: h, colorType: 6, rawRows, filterType: 0 });

    const startMs = performance.now();
    const res4k = detectQrCodesInPngBuffer(png4k);
    const elapsedMs = performance.now() - startMs;
    assert.deepEqual(res4k, []);
    assert.ok(
      elapsedMs < 1000,
      `expected downscaled 4K non-QR scan to finish quickly, took ${elapsedMs.toFixed(1)}ms`,
    );
  });
});
