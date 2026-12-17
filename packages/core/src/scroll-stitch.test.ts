import { describe, expect, test } from "bun:test";
import {
  DEFAULT_SCROLL_STITCH_OPTIONS,
  ScrollStitchSession,
  alignScrollFrames,
  validateRgbaFrame,
  type RgbaFrame,
} from "./index";

interface SyntheticViewportOptions {
  readonly stickyHeaderHeight?: number;
  readonly stickyFooterHeight?: number;
  readonly staticLeftSidebarWidth?: number;
  readonly noiseSeed?: number;
  readonly noiseAmplitude?: number;
  readonly brightnessOffset?: number;
}

function deterministicHash(a: number, b: number, c: number): number {
  let x = (a * 374_761_393 + b * 668_265_263 + c * 2_147_483_647) | 0;
  x = Math.imul(x ^ (x >>> 13), 1_274_126_177);
  return (x ^ (x >>> 16)) >>> 0;
}

function clampByte(value: number): number {
  if (value <= 0) return 0;
  if (value >= 255) return 255;
  return Math.round(value);
}

function slice2dViewport(
  doc: RgbaFrame,
  scrollX: number,
  scrollY: number,
  viewportWidth: number,
  viewportHeight: number,
): RgbaFrame {
  const data = new Uint8ClampedArray(viewportWidth * viewportHeight * 4);
  const srcRowBytes = doc.width * 4;
  const dstRowBytes = viewportWidth * 4;
  const srcXBytes = scrollX * 4;
  for (let y = 0; y < viewportHeight; y++) {
    const srcStart = (scrollY + y) * srcRowBytes + srcXBytes;
    data.set(doc.data.subarray(srcStart, srcStart + dstRowBytes), y * dstRowBytes);
  }
  return { width: viewportWidth, height: viewportHeight, data };
}

/**
 * Generates a realistic rich vertical document with distinct per-row text-like blocks,
 * varied indentation, color tags, and subtle background bands so every vertical window
 * has authentic spatial & vertical structure.
 */
function createRichDocument(width: number, totalHeight: number, seed = 1): RgbaFrame {
  const data = new Uint8ClampedArray(width * totalHeight * 4);
  for (let y = 0; y < totalHeight; y++) {
    const lineIndex = Math.floor(y / 14);
    const inLineY = y % 14;
    const hLine = deterministicHash(lineIndex, seed, 11);
    const isCardBand = (Math.floor(y / 56) + seed) % 2 === 0;
    const baseR = isCardBand ? 244 : 232;
    const baseG = isCardBand ? 246 : 237;
    const baseB = isCardBand ? 250 : 244;

    const indentPx = 8 + (hLine % 5) * 12;
    const textLengthPx = Math.min(
      width - indentPx - 8,
      36 + ((hLine >>> 4) % Math.max(24, width - 56)),
    );
    const accentWidth = 10 + ((hLine >>> 12) % 26);
    const accentR = 40 + ((hLine >>> 8) % 180);
    const accentG = 50 + ((hLine >>> 16) % 160);
    const accentB = 60 + ((hLine >>> 24) % 160);

    for (let x = 0; x < width; x++) {
      let r = baseR;
      let g = baseG;
      let b = baseB;

      // Subtle vertical position tint to mirror long-page gradients/sections
      const sectionTone = ((Math.floor(y / 28) * 19 + seed * 31) % 24) - 12;
      r = clampByte(r + sectionTone);
      g = clampByte(g + Math.floor(sectionTone / 2));

      // Simulated glyph strokes inside each 14px line (rows 3..10)
      if (inLineY >= 3 && inLineY <= 10 && x >= indentPx && x < indentPx + textLengthPx) {
        if (x < indentPx + accentWidth) {
          // Syntax-colored token / badge
          const glyphBit = deterministicHash(x >>> 1, y, seed) & 3;
          if (glyphBit !== 0) {
            r = accentR;
            g = accentG;
            b = accentB;
          }
        } else {
          const wordGap = (x - indentPx) % 22 >= 18;
          const glyphPattern = deterministicHash(x >>> 1, lineIndex * 17 + inLineY, seed) & 7;
          if (!wordGap && glyphPattern >= 2) {
            r = 28 + ((hLine >>> 2) % 25);
            g = 34 + ((hLine >>> 6) % 25);
            b = 46 + ((hLine >>> 10) % 25);
          }
        }
      }

      // Occasional horizontal divider / card rule
      if (y % 56 === 0 && x >= 6 && x < width - 6) {
        r = 165;
        g = 175;
        b = 190;
      }

      const offset = (y * width + x) * 4;
      data[offset] = r;
      data[offset + 1] = g;
      data[offset + 2] = b;
      data[offset + 3] = 255;
    }
  }
  return { width, height: totalHeight, data };
}

/**
 * Generates a dark-mode code screen (90% dark background, ~10% sparse bright syntax tokens)
 * to verify screen switches cannot fool alignment into false high confidence.
 */
function createDarkModeCodeFrame(width: number, height: number, seed: number): RgbaFrame {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    const lineIndex = Math.floor(y / 16);
    const inLineY = y % 16;
    const hLine = deterministicHash(lineIndex, seed, 99);
    const indent = 12 + (hLine % 4) * 14;
    const span = 24 + ((hLine >>> 5) % Math.max(20, Math.floor(width * 0.45)));

    for (let x = 0; x < width; x++) {
      let r = 28;
      let g = 30;
      let b = 36;

      if (inLineY >= 4 && inLineY <= 10 && x >= indent && x < indent + span) {
        const mask = deterministicHash(x, y, seed) & 7;
        if (mask >= 4) {
          r = 210;
          g = 220;
          b = 235;
        }
      }

      const offset = (y * width + x) * 4;
      data[offset] = r;
      data[offset + 1] = g;
      data[offset + 2] = b;
      data[offset + 3] = 255;
    }
  }
  return { width, height, data };
}

function drawStickyHeader(data: Uint8ClampedArray, width: number, headerHeight: number): void {
  for (let y = 0; y < headerHeight; y++) {
    for (let x = 0; x < width; x++) {
      const isBorder = y === headerHeight - 1;
      const isBrandPill = y >= 8 && y < headerHeight - 8 && x >= 10 && x < 54;
      const isNavItem =
        y >= 10 && y < headerHeight - 10 && x >= 72 && x < width - 16 && (x - 72) % 32 < 18;
      let r = 24;
      let g = 32;
      let b = 52;
      if (isBorder) {
        r = 90;
        g = 110;
        b = 150;
      } else if (isBrandPill) {
        r = 68;
        g = 148;
        b = 255;
      } else if (isNavItem) {
        r = 210;
        g = 220;
        b = 238;
      }
      const offset = (y * width + x) * 4;
      data[offset] = r;
      data[offset + 1] = g;
      data[offset + 2] = b;
      data[offset + 3] = 255;
    }
  }
}

function drawStickyFooter(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  footerHeight: number,
): void {
  const startY = height - footerHeight;
  for (let y = startY; y < height; y++) {
    const localY = y - startY;
    for (let x = 0; x < width; x++) {
      const isTopBorder = localY === 0;
      const isStatusChip = localY >= 6 && localY < footerHeight - 6 && x >= 12 && x < 68;
      let r = 34;
      let g = 40;
      let b = 48;
      if (isTopBorder) {
        r = 105;
        g = 115;
        b = 130;
      } else if (isStatusChip) {
        r = 76;
        g = 200;
        b = 140;
      }
      const offset = (y * width + x) * 4;
      data[offset] = r;
      data[offset + 1] = g;
      data[offset + 2] = b;
      data[offset + 3] = 255;
    }
  }
}

function drawStaticSidebar(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  sidebarWidth: number,
  topOffset = 0,
  bottomOffset = 0,
): void {
  for (let y = topOffset; y < height - bottomOffset; y++) {
    const itemRow = y % 18;
    const itemIdx = Math.floor(y / 18);
    const labelLen = Math.max(
      12,
      Math.min(sidebarWidth - 16, 18 + ((itemIdx * 17) % (sidebarWidth - 20))),
    );
    for (let x = 0; x < sidebarWidth; x++) {
      let r = 30;
      let g = 34;
      let b = 42;
      if (x === sidebarWidth - 1) {
        r = 74;
        g = 82;
        b = 98;
      } else if (itemRow >= 5 && itemRow <= 12 && x >= 8 && x < 8 + labelLen) {
        const bit = deterministicHash(x, itemIdx, 7) & 3;
        if (bit !== 0) {
          r = 185;
          g = 195;
          b = 212;
        }
      }
      const offset = (y * width + x) * 4;
      data[offset] = r;
      data[offset + 1] = g;
      data[offset + 2] = b;
      data[offset + 3] = 255;
    }
  }
}

function captureViewportFrame(
  doc: RgbaFrame,
  scrollY: number,
  viewportHeight: number,
  options: SyntheticViewportOptions = {},
): RgbaFrame {
  const headerH = options.stickyHeaderHeight ?? 0;
  const footerH = options.stickyFooterHeight ?? 0;
  const sidebarW = options.staticLeftSidebarWidth ?? 0;
  const noiseAmp = options.noiseAmplitude ?? 0;
  const noiseSeed = options.noiseSeed ?? 0;
  const brightnessOffset = options.brightnessOffset ?? 0;

  const data = new Uint8ClampedArray(doc.width * viewportHeight * 4);
  const bodyHeight = viewportHeight - headerH - footerH;

  for (let vy = 0; vy < bodyHeight; vy++) {
    const docY = scrollY + vy;
    const outY = headerH + vy;
    for (let x = 0; x < doc.width; x++) {
      const srcIdx = (docY * doc.width + x) * 4;
      const dstIdx = (outY * doc.width + x) * 4;
      const noise =
        noiseAmp > 0 ? (deterministicHash(x, outY, noiseSeed) % (noiseAmp * 2 + 1)) - noiseAmp : 0;
      data[dstIdx] = clampByte((doc.data[srcIdx] ?? 0) + brightnessOffset + noise);
      data[dstIdx + 1] = clampByte((doc.data[srcIdx + 1] ?? 0) + brightnessOffset + noise);
      data[dstIdx + 2] = clampByte((doc.data[srcIdx + 2] ?? 0) + brightnessOffset + noise);
      data[dstIdx + 3] = 255;
    }
  }

  if (sidebarW > 0) {
    drawStaticSidebar(data, doc.width, viewportHeight, sidebarW, headerH, footerH);
  }
  if (headerH > 0) {
    drawStickyHeader(data, doc.width, headerH);
  }
  if (footerH > 0) {
    drawStickyFooter(data, doc.width, viewportHeight, footerH);
  }

  return { width: doc.width, height: viewportHeight, data };
}

function meanAbsRegionDiff(
  a: RgbaFrame,
  aStartY: number,
  b: RgbaFrame,
  bStartY: number,
  rows: number,
  xStart = 0,
  xEnd = a.width,
): number {
  let sum = 0;
  let count = 0;
  for (let r = 0; r < rows; r++) {
    const ay = aStartY + r;
    const by = bStartY + r;
    for (let x = xStart; x < xEnd; x++) {
      const ai = (ay * a.width + x) * 4;
      const bi = (by * b.width + x) * 4;
      sum +=
        Math.abs((a.data[ai] ?? 0) - (b.data[bi] ?? 0)) +
        Math.abs((a.data[ai + 1] ?? 0) - (b.data[bi + 1] ?? 0)) +
        Math.abs((a.data[ai + 2] ?? 0) - (b.data[bi + 2] ?? 0));
      count += 3;
    }
  }
  return count === 0 ? 0 : sum / count;
}

function addFrameNoise(frame: RgbaFrame, amp: number, seed: number): RgbaFrame {
  const out = new Uint8ClampedArray(frame.data);
  for (let y = 0; y < frame.height; y++) {
    for (let x = 0; x < frame.width; x++) {
      const n = (deterministicHash(x, y, seed) % (amp * 2 + 1)) - amp;
      const off = (y * frame.width + x) * 4;
      out[off] = clampByte((out[off] ?? 0) + n);
      out[off + 1] = clampByte((out[off + 1] ?? 0) + n);
      out[off + 2] = clampByte((out[off + 2] ?? 0) + n);
    }
  }
  return { width: frame.width, height: frame.height, data: out };
}

describe("scroll-stitch engine", () => {
  test("validates RgbaFrame dimensions and buffer byte length explicitly", () => {
    const valid: RgbaFrame = { width: 10, height: 10, data: new Uint8Array(10 * 10 * 4) };
    expect(validateRgbaFrame(valid)).toBeNull();

    const zeroWidth: RgbaFrame = { width: 0, height: 10, data: new Uint8ClampedArray(0) };
    expect(validateRgbaFrame(zeroWidth)).not.toBeNull();

    const badLength: RgbaFrame = {
      width: 10,
      height: 10,
      data: new Uint8ClampedArray(10 * 10 * 4 - 4),
    };
    expect(validateRgbaFrame(badLength)).not.toBeNull();

    const fractional: RgbaFrame = { width: 10.5, height: 10, data: new Uint8ClampedArray(420) };
    expect(validateRgbaFrame(fractional)).not.toBeNull();

    const alignRes = alignScrollFrames(valid, badLength);
    expect(alignRes.status).toBe("invalid-frame");
    expect(alignRes.reason).toBeTruthy();

    const session = new ScrollStitchSession();
    const appendRes = session.appendFrame(badLength);
    expect(appendRes.status).toBe("invalid-frame");
    expect(appendRes.reason).toBeTruthy();
    expect(session.getStats().frameCount).toBe(0);
  });

  test("stitches normal multi-frame uniform and variable scroll accurately", () => {
    const width = 180;
    const viewportHeight = 140;
    const doc = createRichDocument(width, 460, 3);
    const offsets = [0, 48, 96, 130, 210, 290];

    const session = new ScrollStitchSession();
    const initRes = session.appendFrame(captureViewportFrame(doc, offsets[0] ?? 0, viewportHeight));
    expect(initRes.status).toBe("initialized");
    expect(initRes.totalHeight).toBe(viewportHeight);
    expect(initRes.frameCount).toBe(1);

    for (let i = 1; i < offsets.length; i++) {
      const expectedDelta = (offsets[i] ?? 0) - (offsets[i - 1] ?? 0);
      const frame = captureViewportFrame(doc, offsets[i] ?? 0, viewportHeight);
      const res = session.appendFrame(frame);
      expect(res.status).toBe("appended");
      expect(res.deltaY).toBe(expectedDelta);
      expect(res.confidence).toBeGreaterThanOrEqual(0.95);
      expect(res.stickyTopRows).toBe(0);
      expect(res.stickyBottomRows).toBe(0);
      expect(res.frameCount).toBe(i + 1);
    }

    const expectedTotalHeight = (offsets[offsets.length - 1] ?? 0) + viewportHeight;
    const stitched = session.buildResult();
    expect(stitched.width).toBe(width);
    expect(stitched.height).toBe(expectedTotalHeight);
    expect(stitched.data.byteLength).toBe(width * expectedTotalHeight * 4);

    // Clean frames produce exact pixel-for-pixel reconstruction even with seam feathering enabled
    const diff = meanAbsRegionDiff(stitched, 0, doc, 0, expectedTotalHeight);
    expect(diff).toBe(0);
  });

  test("handles slight capture noise and smooths seam transitions via feathering", () => {
    const width = 160;
    const viewportHeight = 120;
    const doc = createRichDocument(width, 320, 7);

    // Frame 1 slightly brighter than Frame 0 to verify subtle 3px seam feathering
    const f0 = captureViewportFrame(doc, 0, viewportHeight, { brightnessOffset: 0 });
    const f1 = captureViewportFrame(doc, 50, viewportHeight, { brightnessOffset: 12 });

    const featheredSession = new ScrollStitchSession({ seamFeatherRows: 3 });
    featheredSession.appendFrame(f0);
    const resFeathered = featheredSession.appendFrame(f1);
    expect(resFeathered.status).toBe("appended");
    expect(resFeathered.deltaY).toBe(50);

    const sharpSession = new ScrollStitchSession({ seamFeatherRows: 0 });
    sharpSession.appendFrame(f0);
    const resSharp = sharpSession.appendFrame(f1);
    expect(resSharp.status).toBe("appended");
    expect(resSharp.deltaY).toBe(50);

    const feathered = featheredSession.buildResult();
    const sharp = sharpSession.buildResult();

    // At seam row (viewportHeight - 2), feathered output blends ~50% (+6) while sharp jumps directly from 0 to +12
    const seamRow = viewportHeight - 2;
    const featheredShift = meanAbsRegionDiff(feathered, seamRow, doc, seamRow, 1);
    const sharpBeforeSeamShift = meanAbsRegionDiff(sharp, seamRow, doc, seamRow, 1);
    expect(sharpBeforeSeamShift).toBe(0);
    expect(featheredShift).toBeGreaterThan(3);
    expect(featheredShift).toBeLessThan(9);

    // Also confirm random ±2 capture noise aligns accurately
    const noisySession = new ScrollStitchSession();
    noisySession.appendFrame(
      captureViewportFrame(doc, 0, viewportHeight, { noiseAmplitude: 2, noiseSeed: 1 }),
    );
    const noisyRes = noisySession.appendFrame(
      captureViewportFrame(doc, 54, viewportHeight, { noiseAmplitude: 2, noiseSeed: 2 }),
    );
    expect(noisyRes.status).toBe("appended");
    expect(noisyRes.deltaY).toBe(54);
    expect(noisyRes.confidence).toBeGreaterThan(0.85);
  });

  test("excludes sticky header and sticky footer without ghost repetition", () => {
    const width = 200;
    const viewportHeight = 180;
    const headerH = 34;
    const footerH = 26;
    const bodyViewportH = viewportHeight - headerH - footerH; // 120
    const doc = createRichDocument(width, 420, 12);
    const scrollOffsets = [0, 52, 118, 175];

    const session = new ScrollStitchSession();
    const firstFrame = captureViewportFrame(doc, 0, viewportHeight, {
      stickyHeaderHeight: headerH,
      stickyFooterHeight: footerH,
    });
    expect(session.appendFrame(firstFrame).status).toBe("initialized");

    for (let i = 1; i < scrollOffsets.length; i++) {
      const frame = captureViewportFrame(doc, scrollOffsets[i] ?? 0, viewportHeight, {
        stickyHeaderHeight: headerH,
        stickyFooterHeight: footerH,
      });
      const res = session.appendFrame(frame);
      expect(res.status).toBe("appended");
      expect(res.deltaY).toBe((scrollOffsets[i] ?? 0) - (scrollOffsets[i - 1] ?? 0));
      expect(res.stickyTopRows).toBe(headerH);
      expect(res.stickyBottomRows).toBe(footerH);
    }

    const expectedBodyRows = (scrollOffsets[scrollOffsets.length - 1] ?? 0) + bodyViewportH;
    const expectedTotalHeight = headerH + expectedBodyRows + footerH;
    const stitched = session.buildResult();

    expect(stitched.height).toBe(expectedTotalHeight);
    // Header matches top of firstFrame
    expect(meanAbsRegionDiff(stitched, 0, firstFrame, 0, headerH)).toBe(0);
    // Middle body matches ground-truth document continuously with ZERO ghost headers or footers
    expect(meanAbsRegionDiff(stitched, headerH, doc, 0, expectedBodyRows)).toBe(0);
    // Footer matches bottom of firstFrame and appears only at the very bottom
    expect(
      meanAbsRegionDiff(
        stitched,
        headerH + expectedBodyRows,
        firstFrame,
        viewportHeight - footerH,
        footerH,
      ),
    ).toBe(0);

    const stats = session.getStats();
    expect(stats.stickyTopRows).toBe(headerH);
    expect(stats.stickyBottomRows).toBe(footerH);
    expect(stats.totalHeight).toBe(expectedTotalHeight);
  });

  test("aligns IDE two-column layout with 35% static left sidebar and 65% scrolling pane", () => {
    const width = 240;
    const viewportHeight = 160;
    const sidebarWidth = Math.round(width * 0.35); // 84px static left file tree
    const doc = createRichDocument(width, 400, 19);
    const offsets = [0, 44, 102, 150];

    const session = new ScrollStitchSession();
    const f0 = captureViewportFrame(doc, 0, viewportHeight, {
      staticLeftSidebarWidth: sidebarWidth,
    });
    expect(session.appendFrame(f0).status).toBe("initialized");

    for (let i = 1; i < offsets.length; i++) {
      const frame = captureViewportFrame(doc, offsets[i] ?? 0, viewportHeight, {
        staticLeftSidebarWidth: sidebarWidth,
      });
      const res = session.appendFrame(frame);
      expect(res.status).toBe("appended");
      expect(res.deltaY).toBe((offsets[i] ?? 0) - (offsets[i - 1] ?? 0));
      expect(res.confidence).toBeGreaterThanOrEqual(0.95);
      // Active horizontal band must exclude the static 35% left sidebar
      expect(res.activeXRange.start).toBeGreaterThanOrEqual(sidebarWidth - 4);
      expect(res.activeXRange.end).toBeGreaterThan(width - 12);
    }

    const stitched = session.buildResult();
    const expectedHeight = (offsets[offsets.length - 1] ?? 0) + viewportHeight;
    expect(stitched.height).toBe(expectedHeight);
    // Right scrolling code pane matches ground-truth scrolling document pixel-for-pixel
    expect(meanAbsRegionDiff(stitched, 0, doc, 0, expectedHeight, sidebarWidth, width)).toBe(0);
  });

  test("combines 35% static sidebar with sticky header and sticky footer simultaneously", () => {
    const width = 220;
    const viewportHeight = 180;
    const sidebarWidth = Math.round(width * 0.35);
    const headerH = 28;
    const footerH = 22;
    const doc = createRichDocument(width, 360, 29);

    const f0 = captureViewportFrame(doc, 0, viewportHeight, {
      stickyHeaderHeight: headerH,
      stickyFooterHeight: footerH,
      staticLeftSidebarWidth: sidebarWidth,
    });
    const f1 = captureViewportFrame(doc, 50, viewportHeight, {
      stickyHeaderHeight: headerH,
      stickyFooterHeight: footerH,
      staticLeftSidebarWidth: sidebarWidth,
    });

    const alignment = alignScrollFrames(f0, f1);
    expect(alignment.status).toBe("matched");
    expect(alignment.deltaY).toBe(50);
    expect(alignment.stickyTopRows).toBe(headerH);
    expect(alignment.stickyBottomRows).toBe(footerH);
    expect(alignment.activeXRange.start).toBeGreaterThanOrEqual(sidebarWidth - 4);
  });

  test("converges sticky header/footer cleanly when transient divider or margin rows coincide on one frame", () => {
    const width = 200;
    const viewportHeight = 180;
    const headerH = 28;
    const footerH = 22;
    const bodyViewportH = viewportHeight - headerH - footerH;
    const doc = createRichDocument(width, 400, 29);

    const session = new ScrollStitchSession();
    const f0 = captureViewportFrame(doc, 0, viewportHeight, {
      stickyHeaderHeight: headerH,
      stickyFooterHeight: footerH,
    });
    // scrollY = 56 aligns the 56px divider row right beneath the sticky header on f0 -> f1
    const f1 = captureViewportFrame(doc, 56, viewportHeight, {
      stickyHeaderHeight: headerH,
      stickyFooterHeight: footerH,
    });
    const f2 = captureViewportFrame(doc, 100, viewportHeight, {
      stickyHeaderHeight: headerH,
      stickyFooterHeight: footerH,
    });

    expect(session.appendFrame(f0).status).toBe("initialized");
    const r1 = session.appendFrame(f1);
    expect(r1.status).toBe("appended");
    expect(r1.deltaY).toBe(56);

    const r2 = session.appendFrame(f2);
    expect(r2.status).toBe("appended");
    expect(r2.deltaY).toBe(44);
    expect(r2.stickyTopRows).toBe(headerH);
    expect(r2.stickyBottomRows).toBe(footerH);

    const stitched = session.buildResult();
    const expectedBodyRows = 100 + bodyViewportH;
    expect(stitched.height).toBe(headerH + expectedBodyRows + footerH);
    expect(meanAbsRegionDiff(stitched, 0, f0, 0, headerH)).toBe(0);
    expect(meanAbsRegionDiff(stitched, headerH, doc, 0, expectedBodyRows)).toBe(0);
    expect(
      meanAbsRegionDiff(
        stitched,
        headerH + expectedBodyRows,
        f2,
        viewportHeight - footerH,
        footerH,
      ),
    ).toBe(0);
  });

  test("returns duplicate-no-movement at bottom of page, micro-jitter, or blinking cursor", () => {
    const width = 160;
    const viewportHeight = 140;
    const doc = createRichDocument(width, 260, 5);

    const session = new ScrollStitchSession();
    const f0 = captureViewportFrame(doc, 0, viewportHeight);
    const f1 = captureViewportFrame(doc, 60, viewportHeight);
    session.appendFrame(f0);
    expect(session.appendFrame(f1).status).toBe("appended");

    // Identical consecutive frame (reached bottom of page)
    const dupRes = session.appendFrame(captureViewportFrame(doc, 60, viewportHeight));
    expect(dupRes.status).toBe("duplicate-no-movement");
    expect(dupRes.deltaY).toBe(0);
    expect(dupRes.frameCount).toBe(2);
    expect(dupRes.totalHeight).toBe(200);

    // Micro-scroll smaller than minScrollDeltaPx (2px < 4px)
    const microRes = session.appendFrame(captureViewportFrame(doc, 62, viewportHeight));
    expect(microRes.status).toBe("duplicate-no-movement");
    expect(microRes.frameCount).toBe(2);

    // Static page with a tiny 2x14px blinking cursor toggle
    const cursorFrame: RgbaFrame = {
      width,
      height: viewportHeight,
      data: new Uint8ClampedArray(f1.data),
    };
    for (let y = 40; y < 54; y++) {
      for (let x = 30; x < 32; x++) {
        const idx = (y * width + x) * 4;
        cursorFrame.data[idx] = 0;
        cursorFrame.data[idx + 1] = 0;
        cursorFrame.data[idx + 2] = 0;
      }
    }
    const cursorRes = session.appendFrame(cursorFrame);
    expect(cursorRes.status).toBe("duplicate-no-movement");
    expect(cursorRes.frameCount).toBe(2);
  });

  test("rejects fast jump with no overlap, screen switch, and dark-mode mismatch without corrupting output", () => {
    const width = 180;
    const viewportHeight = 140;
    const docA = createRichDocument(width, 500, 101);
    const docB = createRichDocument(width, 200, 777);

    const session = new ScrollStitchSession();
    session.appendFrame(captureViewportFrame(docA, 0, viewportHeight));
    expect(session.appendFrame(captureViewportFrame(docA, 50, viewportHeight)).status).toBe(
      "appended",
    );
    const beforeSnapshot = session.buildResult();

    // Fast jump with zero overlap (50 -> 260 is a 210px jump > 140px viewport)
    const jumpRes = session.appendFrame(captureViewportFrame(docA, 260, viewportHeight));
    expect(jumpRes.status).toBe("low-confidence-mismatch");
    expect(jumpRes.reason).toBeTruthy();
    expect(jumpRes.frameCount).toBe(2);
    expect(jumpRes.totalHeight).toBe(190);

    // Completely different page (screen switch)
    const switchRes = session.appendFrame(captureViewportFrame(docB, 0, viewportHeight));
    expect(switchRes.status).toBe("low-confidence-mismatch");
    expect(switchRes.frameCount).toBe(2);

    // Reverse (upward) scroll must be rejected cleanly instead of corrupting output
    const reverseRes = session.appendFrame(captureViewportFrame(docA, 10, viewportHeight));
    expect(reverseRes.status).toBe("low-confidence-mismatch");
    expect(reverseRes.frameCount).toBe(2);

    // Unrelated dark-mode code screens must NOT falsely pass with high confidence
    const darkA = createDarkModeCodeFrame(width, viewportHeight, 10);
    const darkB = createDarkModeCodeFrame(width, viewportHeight, 20);
    const darkAlign = alignScrollFrames(darkA, darkB);
    expect(darkAlign.status).toBe("low-confidence-mismatch");
    expect(darkAlign.confidence).toBeLessThan(DEFAULT_SCROLL_STITCH_OPTIONS.minConfidence);

    // Solid flat different-color frames have zero vertical texture and must be rejected
    const whiteFrame: RgbaFrame = {
      width,
      height: viewportHeight,
      data: new Uint8ClampedArray(width * viewportHeight * 4).fill(255),
    };
    const grayFrame: RgbaFrame = {
      width,
      height: viewportHeight,
      data: new Uint8ClampedArray(width * viewportHeight * 4).fill(200),
    };
    expect(alignScrollFrames(whiteFrame, grayFrame).status).toBe("low-confidence-mismatch");

    // Existing stitched output remains completely uncorrupted after rejections
    const afterReject = session.buildResult();
    expect(afterReject.height).toBe(beforeSnapshot.height);
    expect(meanAbsRegionDiff(afterReject, 0, beforeSnapshot, 0, beforeSnapshot.height)).toBe(0);

    // Session can still recover cleanly when a valid next frame arrives
    const recoverRes = session.appendFrame(captureViewportFrame(docA, 100, viewportHeight));
    expect(recoverRes.status).toBe("appended");
    expect(recoverRes.deltaY).toBe(50);
    expect(recoverRes.totalHeight).toBe(240);
  });

  test("rejects dimension mismatches and enforces maxOutputHeightPx and maxFrames limits", () => {
    const doc = createRichDocument(140, 600, 42);
    const session = new ScrollStitchSession({ maxOutputHeightPx: 220, maxFrames: 4 });

    expect(session.appendFrame(captureViewportFrame(doc, 0, 120)).status).toBe("initialized");

    // Dimension mismatch
    const wrongDimDoc = createRichDocument(120, 140, 42);
    const dimRes = session.appendFrame(captureViewportFrame(wrongDimDoc, 0, 120));
    expect(dimRes.status).toBe("dimension-mismatch");
    expect(dimRes.frameCount).toBe(1);

    // Within height limit: 120 + 60 = 180 <= 220
    expect(session.appendFrame(captureViewportFrame(doc, 60, 120)).status).toBe("appended");

    // Exceeds height limit: 180 + 60 = 240 > 220
    const heightLimitRes = session.appendFrame(captureViewportFrame(doc, 120, 120));
    expect(heightLimitRes.status).toBe("height-limit-reached");
    expect(heightLimitRes.totalHeight).toBe(180);
    expect(heightLimitRes.frameCount).toBe(2);

    // Separate session testing maxFrames cap
    const frameLimitSession = new ScrollStitchSession({ maxOutputHeightPx: 20_000, maxFrames: 3 });
    expect(frameLimitSession.appendFrame(captureViewportFrame(doc, 0, 120)).status).toBe(
      "initialized",
    );
    expect(frameLimitSession.appendFrame(captureViewportFrame(doc, 40, 120)).status).toBe(
      "appended",
    );
    expect(frameLimitSession.appendFrame(captureViewportFrame(doc, 80, 120)).status).toBe(
      "appended",
    );
    const frameCapRes = frameLimitSession.appendFrame(captureViewportFrame(doc, 120, 120));
    expect(frameCapRes.status).toBe("height-limit-reached");
    expect(frameCapRes.frameCount).toBe(3);
  });

  test("supports undoLastFrame accurately and bounds streaming memory usage", () => {
    const width = 160;
    const viewportHeight = 140;
    const headerH = 24;
    const footerH = 20;
    const doc = createRichDocument(width, 900, 61);

    const session = new ScrollStitchSession();
    expect(session.undoLastFrame()).toBe(false);
    expect(() => session.buildResult()).toThrow();

    // Append 12 frames scrolling by 36px each
    for (let i = 0; i < 12; i++) {
      const frame = captureViewportFrame(doc, i * 36, viewportHeight, {
        stickyHeaderHeight: headerH,
        stickyFooterHeight: footerH,
      });
      const res = session.appendFrame(frame);
      expect(res.status).toBe(i === 0 ? "initialized" : "appended");
    }

    const fullFrameBytes = width * viewportHeight * 4;
    const statsAt12 = session.getStats();
    expect(statsAt12.frameCount).toBe(12);
    expect(statsAt12.stripCount).toBe(11);
    expect(statsAt12.totalHeight).toBe(viewportHeight + 11 * 36);
    // Streaming strip storage must stay far below storing 12 full frame copies
    expect(statsAt12.estimatedMemoryBytes).toBeLessThan(fullFrameBytes * 12 * 0.65);

    // Undo 1 frame and re-append an alternative scroll delta
    expect(session.undoLastFrame()).toBe(true);
    expect(session.getStats().frameCount).toBe(11);
    expect(session.getStats().totalHeight).toBe(viewportHeight + 10 * 36);

    const altFrame = captureViewportFrame(doc, 10 * 36 + 50, viewportHeight, {
      stickyHeaderHeight: headerH,
      stickyFooterHeight: footerH,
    });
    const reappendRes = session.appendFrame(altFrame);
    expect(reappendRes.status).toBe("appended");
    expect(reappendRes.deltaY).toBe(50);
    expect(reappendRes.totalHeight).toBe(viewportHeight + 10 * 36 + 50);

    // Multi-step undo (beyond 1-frame cache, exercising viewport reconstruction) + resume
    expect(session.undoLastFrame()).toBe(true);
    expect(session.undoLastFrame()).toBe(true);
    expect(session.undoLastFrame()).toBe(true);
    expect(session.getStats().frameCount).toBe(9);
    const resumedFrame = captureViewportFrame(doc, 8 * 36 + 44, viewportHeight, {
      stickyHeaderHeight: headerH,
      stickyFooterHeight: footerH,
    });
    const resumeRes = session.appendFrame(resumedFrame);
    expect(resumeRes.status).toBe("appended");
    expect(resumeRes.deltaY).toBe(44);
    expect(resumeRes.totalHeight).toBe(viewportHeight + 8 * 36 + 44);

    // Multi-step undo all the way back to frame 0, then empty
    while (session.getStats().frameCount > 1) {
      expect(session.undoLastFrame()).toBe(true);
    }
    const backToFirst = session.buildResult();
    expect(backToFirst.height).toBe(viewportHeight);
    expect(
      meanAbsRegionDiff(
        backToFirst,
        0,
        captureViewportFrame(doc, 0, viewportHeight, {
          stickyHeaderHeight: headerH,
          stickyFooterHeight: footerH,
        }),
        0,
        viewportHeight,
      ),
    ).toBe(0);

    expect(session.undoLastFrame()).toBe(true);
    expect(session.getStats().frameCount).toBe(0);
    expect(session.undoLastFrame()).toBe(false);
  });

  test("rejects shrinking sticky bottom + large deltaY when stripStartY underflows stickyTop or zero", () => {
    const width = 180;
    const viewportHeight = 200;
    const bodyDoc = createRichDocument(width, 600, 88);
    const richFooterDoc = createRichDocument(width, 100, 144);
    const rowBytes = width * 4;

    const buildFrameWithRichFooter = (
      scrollY: number,
      headerH: number,
      footerH: number,
    ): RgbaFrame => {
      const frame = captureViewportFrame(bodyDoc, scrollY, viewportHeight, {
        stickyHeaderHeight: headerH,
        stickyFooterHeight: 0,
      });
      const out = new Uint8ClampedArray(frame.data);
      out.set(
        richFooterDoc.data.subarray(0, footerH * rowBytes),
        (viewportHeight - footerH) * rowBytes,
      );
      return { width, height: viewportHeight, data: out };
    };

    const buildUnstuckLargeJumpFrame = (
      prevFrame: RgbaFrame,
      headerH: number,
      deltaY: number,
      newBodyScrollY: number,
    ): RgbaFrame => {
      const out = new Uint8ClampedArray(viewportHeight * rowBytes);
      if (headerH > 0) {
        out.set(prevFrame.data.subarray(0, headerH * rowBytes), 0);
      }
      const overlapRows = viewportHeight - headerH - deltaY;
      out.set(
        prevFrame.data.subarray((headerH + deltaY) * rowBytes, viewportHeight * rowBytes),
        headerH * rowBytes,
      );
      const tailStartY = headerH + overlapRows;
      const tailRows = viewportHeight - tailStartY;
      out.set(
        bodyDoc.data.subarray(newBodyScrollY * rowBytes, (newBodyScrollY + tailRows) * rowBytes),
        tailStartY * rowBytes,
      );
      return { width, height: viewportHeight, data: out };
    };

    // Case A: 0 <= stripStartY < nextStickyTop (prevCutBottom=152, deltaY=130 -> stripStartY=22 < headerH=30)
    const headerH = 30;
    const footerH = 48;
    const sessionA = new ScrollStitchSession();
    const a0 = buildFrameWithRichFooter(0, headerH, footerH);
    const a1 = buildFrameWithRichFooter(40, headerH, footerH);
    const a2 = buildUnstuckLargeJumpFrame(a1, headerH, 130, 320);

    expect(sessionA.appendFrame(a0).status).toBe("initialized");
    const a1Res = sessionA.appendFrame(a1);
    expect(a1Res.status).toBe("appended");
    expect(a1Res.stickyTopRows).toBe(headerH);
    expect(a1Res.stickyBottomRows).toBe(footerH);

    // Confirm raw alignment genuinely matches with stickyBottomRows=0 and deltaY=130
    const rawAlignA = alignScrollFrames(a1, a2);
    expect(rawAlignA.status).toBe("matched");
    expect(rawAlignA.deltaY).toBe(130);
    expect(rawAlignA.stickyBottomRows).toBe(0);

    const beforeA = sessionA.buildResult();
    const a2Res = sessionA.appendFrame(a2);
    expect(a2Res.status).toBe("low-confidence-mismatch");
    expect(a2Res.reason).toBeTruthy();
    expect(a2Res.frameCount).toBe(2);
    expect(a2Res.totalHeight).toBe(beforeA.height);
    expect(a2Res.stickyTopRows).toBe(headerH);
    expect(a2Res.stickyBottomRows).toBe(footerH);
    const afterA = sessionA.buildResult();
    expect(afterA.height).toBe(beforeA.height);
    expect(meanAbsRegionDiff(afterA, 0, beforeA, 0, beforeA.height)).toBe(0);

    // Case B: stripStartY < 0 (prevCutBottom=120, deltaY=130 -> stripStartY=-10)
    const tallFooterH = 80;
    const sessionB = new ScrollStitchSession({ maxStickyFooterRatio: 0.45 });
    const b0 = buildFrameWithRichFooter(0, 0, tallFooterH);
    const b1 = buildFrameWithRichFooter(40, 0, tallFooterH);
    const b2 = buildUnstuckLargeJumpFrame(b1, 0, 130, 360);

    expect(sessionB.appendFrame(b0).status).toBe("initialized");
    const b1Res = sessionB.appendFrame(b1);
    expect(b1Res.status).toBe("appended");
    expect(b1Res.stickyBottomRows).toBe(tallFooterH);

    const rawAlignB = alignScrollFrames(b1, b2, { maxStickyFooterRatio: 0.45 });
    expect(rawAlignB.status).toBe("matched");
    expect(rawAlignB.deltaY).toBe(130);
    expect(rawAlignB.stickyBottomRows).toBe(0);

    const beforeB = sessionB.buildResult();
    const b2Res = sessionB.appendFrame(b2);
    expect(b2Res.status).toBe("low-confidence-mismatch");
    expect(b2Res.reason).toBeTruthy();
    expect(b2Res.frameCount).toBe(2);
    expect(b2Res.totalHeight).toBe(beforeB.height);
    const afterB = sessionB.buildResult();
    expect(afterB.height).toBe(beforeB.height);
    expect(meanAbsRegionDiff(afterB, 0, beforeB, 0, beforeB.height)).toBe(0);
  });

  test("aligns desktop-height viewports (260px..1080px) at arbitrary pixel-exact deltas without coarse-stride drops", () => {
    const width = 400;
    const totalH = 1800;
    const rowBytes = width * 4;

    const crispData = new Uint8ClampedArray(width * totalH * 4);
    for (let y = 0; y < totalH; y++) {
      const lineIdx = Math.floor(y / 16);
      const inLine = y % 16;
      const len = 80 + (deterministicHash(lineIdx, 13, 29) % 260);
      for (let x = 0; x < width; x++) {
        let r = 252;
        let g = 252;
        let b = 254;
        if (inLine === 0) {
          r = 140;
          g = 148;
          b = 160;
        } else if ((inLine === 6 || inLine === 7) && x >= 16 && x < 16 + len) {
          if ((deterministicHash(x >>> 1, lineIdx * 11 + inLine, 7) & 3) !== 0) {
            r = 20;
            g = 24;
            b = 32;
          }
        }
        const off = (y * width + x) * 4;
        crispData[off] = r;
        crispData[off + 1] = g;
        crispData[off + 2] = b;
        crispData[off + 3] = 255;
      }
    }

    const darkData = new Uint8ClampedArray(width * totalH * 4);
    for (let y = 0; y < totalH; y++) {
      const lineIdx = Math.floor(y / 18);
      const inLine = y % 18;
      const h = deterministicHash(lineIdx, 17, 99);
      const indent = 24 + (h % 5) * 14;
      const len = 40 + ((h >>> 4) % Math.max(40, width - indent - 40));
      const tokR = 110 + ((h >>> 8) % 130);
      const tokG = 140 + ((h >>> 16) % 100);
      const tokB = 180 + ((h >>> 24) % 70);
      for (let x = 0; x < width; x++) {
        let r = 20;
        let g = 22;
        let b = 28;
        if (
          x >= 4 &&
          x <= 16 &&
          inLine >= 5 &&
          inLine <= 12 &&
          (deterministicHash(x, lineIdx, 5) & 1) === 1
        ) {
          r = 90;
          g = 96;
          b = 110;
        } else if (inLine >= 5 && inLine <= 12 && x >= indent && x < indent + len) {
          if (
            (x - indent) % 24 < 19 &&
            (deterministicHash(x >>> 1, lineIdx * 13 + inLine, 17) & 3) !== 0
          ) {
            r = tokR;
            g = tokG;
            b = tokB;
          }
        }
        const off = (y * width + x) * 4;
        darkData[off] = r;
        darkData[off + 1] = g;
        darkData[off + 2] = b;
        darkData[off + 3] = 255;
      }
    }

    const slice = (data: Uint8ClampedArray, y0: number, h: number): RgbaFrame => ({
      width,
      height: h,
      data: data.subarray(y0 * rowBytes, (y0 + h) * rowBytes),
    });

    for (const [vh, dy] of [
      [200, 33],
      [260, 33],
      [260, 139],
      [900, 50],
      [900, 102],
      [900, 250],
    ] as const) {
      const res = alignScrollFrames(slice(crispData, 0, vh), slice(crispData, dy, vh));
      expect(res.status).toBe("matched");
      expect(res.deltaY).toBe(dy);
      expect(res.confidence).toBeGreaterThanOrEqual(0.99);
    }

    for (const [vh, dy] of [
      [300, 138],
      [700, 138],
      [1080, 402],
    ] as const) {
      const res = alignScrollFrames(slice(darkData, 0, vh), slice(darkData, dy, vh));
      expect(res.status).toBe("matched");
      expect(res.deltaY).toBe(dy);
      expect(res.confidence).toBeGreaterThanOrEqual(0.99);
    }
  });

  test("preserves static sidebar columns across multi-step undoLastFrame() so continuation frames align", () => {
    const width = 220;
    const viewportHeight = 160;
    const sidebarWidth = Math.round(width * 0.35);
    const doc = createRichDocument(width, 900, 31);
    const session = new ScrollStitchSession();

    for (const scrollY of [0, 36, 72, 108, 144]) {
      const res = session.appendFrame(
        captureViewportFrame(doc, scrollY, viewportHeight, {
          staticLeftSidebarWidth: sidebarWidth,
        }),
      );
      expect(res.status).toBe(scrollY === 0 ? "initialized" : "appended");
    }

    // 2nd consecutive undo exercises reconstructLatestViewport()
    expect(session.undoLastFrame()).toBe(true);
    expect(session.undoLastFrame()).toBe(true);
    expect(session.getStats().frameCount).toBe(3);
    expect(session.getStats().totalHeight).toBe(viewportHeight + 72);

    const resumed = session.appendFrame(
      captureViewportFrame(doc, 112, viewportHeight, {
        staticLeftSidebarWidth: sidebarWidth,
      }),
    );
    expect(resumed.status).toBe("appended");
    expect(resumed.deltaY).toBe(40);
    expect(resumed.confidence).toBeGreaterThanOrEqual(0.99);
    expect(resumed.activeXRange.start).toBeGreaterThanOrEqual(sidebarWidth - 4);

    const stitched = session.buildResult();
    expect(stitched.height).toBe(viewportHeight + 112);
    expect(meanAbsRegionDiff(stitched, 0, doc, 0, stitched.height, sidebarWidth, width)).toBe(0);
  });

  test("rejects sticky-cut underflow against alignment.stickyTopRows when prior stickyTopRows was zero", () => {
    const width = 200;
    const viewportHeight = 400;
    const headerH = 28;
    const footerH = 96;
    const rowBytes = width * 4;
    const bodyDoc = createRichDocument(width, 1400, 88);
    const richFooterDoc = createRichDocument(width, 120, 144);

    const f0Data = new Uint8ClampedArray(viewportHeight * rowBytes);
    f0Data.set(bodyDoc.data.subarray(0, viewportHeight * rowBytes), 0);
    drawStickyHeader(f0Data, width, headerH);
    // Transient 4px loading bar masks sticky header on f0 -> f1
    for (let y = 0; y < 4; y++) {
      for (let x = 0; x < width; x++) {
        const off = (y * width + x) * 4;
        f0Data[off] = 60;
        f0Data[off + 1] = 130;
        f0Data[off + 2] = 240;
      }
    }
    f0Data.set(
      richFooterDoc.data.subarray(0, footerH * rowBytes),
      (viewportHeight - footerH) * rowBytes,
    );
    const f0: RgbaFrame = { width, height: viewportHeight, data: f0Data };

    const f1Data = new Uint8ClampedArray(viewportHeight * rowBytes);
    f1Data.set(bodyDoc.data.subarray(40 * rowBytes, (40 + viewportHeight) * rowBytes), 0);
    drawStickyHeader(f1Data, width, headerH);
    f1Data.set(
      richFooterDoc.data.subarray(0, footerH * rowBytes),
      (viewportHeight - footerH) * rowBytes,
    );
    const f1: RgbaFrame = { width, height: viewportHeight, data: f1Data };

    // f2: header static (28px), footer unsticks (0px), deltaY=292 -> stripStartY = 304 - 292 = 12 < 28
    const deltaY = 292;
    const f2Data = new Uint8ClampedArray(viewportHeight * rowBytes);
    f2Data.set(f1Data.subarray(0, headerH * rowBytes), 0);
    const overlapRows = viewportHeight - headerH - deltaY;
    f2Data.set(
      f1Data.subarray((headerH + deltaY) * rowBytes, viewportHeight * rowBytes),
      headerH * rowBytes,
    );
    const tailStartY = headerH + overlapRows;
    f2Data.set(
      bodyDoc.data.subarray(600 * rowBytes, (600 + viewportHeight - tailStartY) * rowBytes),
      tailStartY * rowBytes,
    );
    const f2: RgbaFrame = { width, height: viewportHeight, data: f2Data };

    const session = new ScrollStitchSession({ seamFeatherRows: 0 });
    expect(session.appendFrame(f0).status).toBe("initialized");
    const r1 = session.appendFrame(f1);
    expect(r1.status).toBe("appended");
    expect(r1.stickyTopRows).toBe(0);
    expect(r1.stickyBottomRows).toBe(footerH);

    const raw12 = alignScrollFrames(f1, f2);
    expect(raw12.status).toBe("matched");
    expect(raw12.deltaY).toBe(deltaY);
    expect(raw12.stickyTopRows).toBe(headerH);

    const before = session.buildResult();
    const r2 = session.appendFrame(f2);
    expect(r2.status).toBe("low-confidence-mismatch");
    expect(r2.frameCount).toBe(2);
    expect(r2.totalHeight).toBe(before.height);

    const after = session.buildResult();
    expect(meanAbsRegionDiff(after, 0, before, 0, before.height)).toBe(0);
  });

  test("recovers sticky footer tracking after a transient mid-session update without ghost footers", () => {
    const width = 200;
    const viewportHeight = 400;
    const headerH = 24;
    const footerH = 24;
    const doc = createRichDocument(width, 1400, 55);
    const offsets = [0, 40, 80, 120, 160, 200, 240];
    const frames = offsets.map((y) =>
      captureViewportFrame(doc, y, viewportHeight, {
        stickyHeaderHeight: headerH,
        stickyFooterHeight: footerH,
      }),
    );

    // Transient 4px progress bar at the bottom of frame 3's sticky footer
    const transientFrame = frames[3];
    if (!transientFrame) throw new Error("Missing transient test frame");
    for (let y = viewportHeight - 4; y < viewportHeight; y++) {
      for (let x = 0; x < width; x++) {
        const off = (y * width + x) * 4;
        transientFrame.data[off] = 60;
        transientFrame.data[off + 1] = 130;
        transientFrame.data[off + 2] = 240;
      }
    }

    const session = new ScrollStitchSession({ seamFeatherRows: 0 });
    for (let i = 0; i < frames.length; i++) {
      const frame = frames[i];
      if (!frame) continue;
      const res = session.appendFrame(frame);
      expect(res.status).toBe(i === 0 ? "initialized" : "appended");
      if (i > 0) {
        expect(res.deltaY).toBe(40);
        if (i >= 2) {
          expect(res.stickyBottomRows).toBe(footerH);
        }
      }
    }

    const stitched = session.buildResult();
    const expectedBodyRows = 240 + (viewportHeight - headerH - footerH);
    expect(stitched.height).toBe(headerH + expectedBodyRows + footerH);
    expect(meanAbsRegionDiff(stitched, headerH, doc, 0, expectedBodyRows)).toBe(0);

    // Sticky footer top-border color (105, 115, 130) must appear ONLY once at the final footer row
    const footerBorderYs: number[] = [];
    for (let y = headerH; y < stitched.height; y++) {
      let matches = 0;
      for (let x = 0; x < width; x++) {
        const off = (y * width + x) * 4;
        if (
          stitched.data[off] === 105 &&
          stitched.data[off + 1] === 115 &&
          stitched.data[off + 2] === 130
        ) {
          matches++;
        }
      }
      if (matches > width * 0.9) footerBorderYs.push(y);
    }
    expect(footerBorderYs).toEqual([headerH + expectedBodyRows]);
  });

  test("weights overlap support and rejects reverse scrolls and coincidental shared UI bars", () => {
    // (a) True forward deltaY=40 (280px overlap, ±5 noise) beats a coincidental 32px repeated banner
    {
      const width = 200;
      const vh = 320;
      const rowBytes = width * 4;
      const doc = createRichDocument(width, 900, 77);
      const banner = createRichDocument(width, 32, 999);
      const f0 = addFrameNoise({ width, height: vh, data: doc.data.slice(0, vh * rowBytes) }, 5, 1);
      const f1 = addFrameNoise(
        { width, height: vh, data: doc.data.slice(40 * rowBytes, (40 + vh) * rowBytes) },
        5,
        2,
      );
      f0.data.set(banner.data, 288 * rowBytes);
      f1.data.set(banner.data, 0);

      const res = alignScrollFrames(f0, f1);
      expect(res.status).toBe("matched");
      expect(res.deltaY).toBe(40);
      expect(res.overlapRows).toBe(280);
    }

    // (b1) Striped table with unique per-row IDs: forward +32px matches, reverse -32px is rejected
    {
      const width = 200;
      const totalH = 600;
      const vh = 240;
      const rowBytes = width * 4;
      const data = new Uint8ClampedArray(width * totalH * 4);
      for (let y = 0; y < totalH; y++) {
        const rowIdx = Math.floor(y / 32);
        const inRow = y % 32;
        const even = rowIdx % 2 === 0;
        for (let x = 0; x < width; x++) {
          let r = even ? 245 : 225;
          let g = even ? 248 : 232;
          let b = even ? 252 : 242;
          if (inRow === 0) {
            r = 180;
            g = 190;
            b = 205;
          }
          if (inRow >= 10 && inRow <= 22 && x >= 10 && x <= 140) {
            if (x < 110 && (deterministicHash(x >>> 1, inRow, 3) & 3) !== 0) {
              r = 40;
              g = 50;
              b = 65;
            } else if (x >= 115 && (deterministicHash(x, rowIdx * 31 + inRow, 5) & 1) === 0) {
              r = 200;
              g = 60;
              b = 60;
            }
          }
          const off = (y * width + x) * 4;
          data[off] = r;
          data[off + 1] = g;
          data[off + 2] = b;
          data[off + 3] = 255;
        }
      }
      const prev: RgbaFrame = {
        width,
        height: vh,
        data: data.subarray(160 * rowBytes, (160 + vh) * rowBytes),
      };
      const nextDown: RgbaFrame = {
        width,
        height: vh,
        data: data.subarray(192 * rowBytes, (192 + vh) * rowBytes),
      };
      const nextUp: RgbaFrame = {
        width,
        height: vh,
        data: data.subarray(128 * rowBytes, (128 + vh) * rowBytes),
      };

      const fwd = alignScrollFrames(prev, nextDown);
      expect(fwd.status).toBe("matched");
      expect(fwd.deltaY).toBe(32);

      const rev = alignScrollFrames(prev, nextUp);
      expect(rev.status).toBe("low-confidence-mismatch");
    }

    // (b2) Reverse scroll (-40px UP) on rich doc with repeated 32px banner is rejected
    {
      const width = 200;
      const vh = 320;
      const rowBytes = width * 4;
      const doc = createRichDocument(width, 900, 77);
      const banner = createRichDocument(width, 32, 999);
      doc.data.set(banner.data, 40 * rowBytes);
      doc.data.set(banner.data, 368 * rowBytes);
      const prev: RgbaFrame = {
        width,
        height: vh,
        data: doc.data.subarray(80 * rowBytes, (80 + vh) * rowBytes),
      };
      const nextUp: RgbaFrame = {
        width,
        height: vh,
        data: doc.data.subarray(40 * rowBytes, (40 + vh) * rowBytes),
      };
      expect(alignScrollFrames(prev, nextUp).status).toBe("low-confidence-mismatch");
    }

    // (c) Two completely unrelated screens sharing only a 28px bar are rejected
    {
      const width = 240;
      const vh = 320;
      const rowBytes = width * 4;
      const screenA = createRichDocument(width, vh, 101);
      const screenB = createRichDocument(width, vh, 202);
      const sharedBar = createRichDocument(width, 28, 777);
      screenA.data.set(sharedBar.data, (vh - 28) * rowBytes);
      screenB.data.set(sharedBar.data, 0);
      expect(alignScrollFrames(screenA, screenB).status).toBe("low-confidence-mismatch");
    }
  });

  test("detects dark sticky header when a narrow high-contrast scrollbar thumb moves across the edge", () => {
    const width = 400;
    const vh = 200;
    const headerH = 24;
    const footerH = 24;
    const doc = createRichDocument(width, 600, 91);

    const captureWithScrollbar = (scrollY: number, thumbStartY: number): RgbaFrame => {
      const data = new Uint8ClampedArray(width * vh * 4);
      for (let y = 0; y < vh; y++) {
        for (let x = 0; x < width; x++) {
          let r = 0;
          let g = 0;
          let b = 0;
          if (y < headerH) {
            r = 24;
            g = 28;
            b = 38;
          } else if (y >= vh - footerH) {
            r = 22;
            g = 25;
            b = 33;
          } else {
            const src = ((scrollY + y) * width + x) * 4;
            r = doc.data[src] ?? 0;
            g = doc.data[src + 1] ?? 0;
            b = doc.data[src + 2] ?? 0;
          }
          if (x >= width - 14 && y >= thumbStartY && y < thumbStartY + 40) {
            r = 240;
            g = 240;
            b = 240;
          }
          const dst = (y * width + x) * 4;
          data[dst] = r;
          data[dst + 1] = g;
          data[dst + 2] = b;
          data[dst + 3] = 255;
        }
      }
      return { width, height: vh, data };
    };

    const res = alignScrollFrames(captureWithScrollbar(0, 0), captureWithScrollbar(40, 30));
    expect(res.status).toBe("matched");
    expect(res.deltaY).toBe(40);
    expect(res.stickyTopRows).toBe(headerH);
    expect(res.stickyBottomRows).toBe(footerH);
    expect(res.confidence).toBeGreaterThan(0.95);
  });

  test("aligns scrolling transparent RGBA frames using alpha channel differences", () => {
    const width = 120;
    const totalH = 240;
    const vh = 120;
    const data = new Uint8ClampedArray(width * totalH * 4);
    for (let y = 0; y < totalH; y++) {
      const lineIdx = Math.floor(y / 14);
      const inLine = y % 14;
      const len = 30 + (deterministicHash(lineIdx, 5, 9) % 70);
      for (let x = 0; x < width; x++) {
        const isInk =
          inLine >= 3 &&
          inLine <= 10 &&
          x >= 10 &&
          x < 10 + len &&
          (deterministicHash(x, y, 3) & 1) === 1;
        const off = (y * width + x) * 4;
        data[off] = 0;
        data[off + 1] = 0;
        data[off + 2] = 0;
        data[off + 3] = isInk ? 255 : 0;
      }
    }

    const f0: RgbaFrame = { width, height: vh, data: data.subarray(0, width * vh * 4) };
    const f1: RgbaFrame = {
      width,
      height: vh,
      data: data.subarray(width * 30 * 4, width * (30 + vh) * 4),
    };
    const res = alignScrollFrames(f0, f1);
    expect(res.status).toBe("matched");
    expect(res.deltaY).toBe(30);
    expect(res.overlapRows).toBe(90);
    expect(res.confidence).toBe(1);
  });

  test("getTailPreviewFrame matches bottom rows of buildResult bit-for-bit across strips, footer, feather boundary, and undo", () => {
    const width = 160;
    const viewportHeight = 140;
    const headerH = 20;
    const footerH = 18;
    const doc = createRichDocument(width, 600, 42);
    const session = new ScrollStitchSession();

    expect(session.getTailPreviewFrame(80)).toBeNull();

    const f0 = captureViewportFrame(doc, 0, viewportHeight, {
      stickyHeaderHeight: headerH,
      stickyFooterHeight: footerH,
    });
    expect(session.appendFrame(f0).status).toBe("initialized");

    for (const scrollY of [40, 80, 120, 160]) {
      const f = captureViewportFrame(doc, scrollY, viewportHeight, {
        stickyHeaderHeight: headerH,
        stickyFooterHeight: footerH,
      });
      expect(session.appendFrame(f).status).toBe("appended");
    }

    const assertMatchesBuildResult = (maxRows: number) => {
      const full = session.buildResult();
      const tail = session.getTailPreviewFrame(maxRows);
      expect(tail).not.toBeNull();
      const expectedRows = Math.min(full.height, maxRows);
      expect(tail!.width).toBe(full.width);
      expect(tail!.height).toBe(expectedRows);
      const rowBytes = full.width * 4;
      const expectedSlice = full.data.subarray((full.height - expectedRows) * rowBytes);
      expect(tail!.data).toEqual(expectedSlice);
    };

    // Test footer-only, mid-strip, right across feather boundary, multi-strip, and larger than total height
    for (const maxRows of [10, 18, 25, 58, 59, 60, 100, 220, 1000]) {
      assertMatchesBuildResult(maxRows);
    }

    // Also verify after undoLastFrame()
    expect(session.undoLastFrame()).toBe(true);
    for (const maxRows of [18, 58, 120, 400]) {
      assertMatchesBuildResult(maxRows);
    }
  });

  describe("2D horizontal-drift scroll stitching", () => {
    test("1D fast path stays unchanged with deltaX === 0 on pure vertical scroll", () => {
      const doc = createRichDocument(180, 420, 101);
      const f0 = slice2dViewport(doc, 0, 0, 180, 160);
      const f1 = slice2dViewport(doc, 0, 52, 180, 160);

      const res = alignScrollFrames(f0, f1);
      expect(res.status).toBe("matched");
      expect(res.deltaY).toBe(52);
      expect(res.deltaX).toBe(0);
      expect(res.confidence).toBeGreaterThan(0.95);
    });

    test("detects positive (+8px) and negative (-12px) horizontal drift accurately", () => {
      const doc = createRichDocument(240, 460, 102);
      const vw = 180;
      const vh = 160;
      const f0 = slice2dViewport(doc, 30, 0, vw, vh);
      const fRight = slice2dViewport(doc, 38, 48, vw, vh); // dx = +8
      const fLeft = slice2dViewport(doc, 18, 44, vw, vh); // dx = -12

      const resRight = alignScrollFrames(f0, fRight);
      expect(resRight.status).toBe("matched");
      expect(resRight.deltaY).toBe(48);
      expect(resRight.deltaX).toBe(8);
      expect(resRight.confidence).toBeGreaterThan(0.95);

      const resLeft = alignScrollFrames(f0, fLeft);
      expect(resLeft.status).toBe("matched");
      expect(resLeft.deltaY).toBe(44);
      expect(resLeft.deltaX).toBe(-12);
      expect(resLeft.confidence).toBeGreaterThan(0.95);
    });

    test("stitches cumulative 4-frame drift in crop mode with exact pixels and zero edge artifacts", () => {
      const doc = createRichDocument(240, 500, 103);
      const vw = 160;
      const vh = 140;
      // Frame offsets relative to base x=30: 0, +8, +14, +2 => minOffset=0, maxOffset=+14
      // Common overlap in base coords: [14, 160) => width = 146, doc X = [44, 190)
      const frames = [
        slice2dViewport(doc, 30, 0, vw, vh),
        slice2dViewport(doc, 38, 44, vw, vh), // dx=+8, dy=44
        slice2dViewport(doc, 44, 92, vw, vh), // dx=+6, dy=48
        slice2dViewport(doc, 32, 136, vw, vh), // dx=-12, dy=44
      ];

      const session = new ScrollStitchSession({
        horizontalAlignMode: "crop",
        seamFeatherRows: 0,
      });

      const r0 = session.appendFrame(frames[0]!);
      expect(r0.status).toBe("initialized");
      expect(r0.deltaX).toBe(0);

      const r1 = session.appendFrame(frames[1]!);
      expect(r1.status).toBe("appended");
      expect(r1.deltaY).toBe(44);
      expect(r1.deltaX).toBe(8);

      const r2 = session.appendFrame(frames[2]!);
      expect(r2.status).toBe("appended");
      expect(r2.deltaY).toBe(48);
      expect(r2.deltaX).toBe(6);

      const r3 = session.appendFrame(frames[3]!);
      expect(r3.status).toBe("appended");
      expect(r3.deltaY).toBe(44);
      expect(r3.deltaX).toBe(-12);

      const stitched = session.buildResult();
      const expectedHeight = 140 + 44 + 48 + 44; // 276
      expect(stitched.width).toBe(146);
      expect(stitched.height).toBe(expectedHeight);
      expect(session.getStats().width).toBe(146);

      // Compare every single pixel against ground-truth cropped document slice [44..190) x [0..276)
      const expected = slice2dViewport(doc, 44, 0, 146, expectedHeight);
      expect(stitched.data).toEqual(expected.data);

      // Tail preview matches bottom rows of buildResult bit-for-bit
      const tail = session.getTailPreviewFrame(90);
      expect(tail).not.toBeNull();
      expect(tail!.width).toBe(146);
      expect(tail!.height).toBe(90);
      expect(tail!.data).toEqual(stitched.data.subarray((expectedHeight - 90) * 146 * 4));
    });

    test("stitches cumulative 4-frame drift in pad mode preserving full horizontal span without edge loss", () => {
      const doc = createRichDocument(240, 500, 104);
      const vw = 160;
      const vh = 140;
      // Base at x=30 (offset 0), +8 (x=38), -4 (x=26), +6 (x=36) => minOffset=-4, maxOffset=+8
      // Union width = 8 - (-4) + 160 = 172, doc X = [26, 198)
      const frames = [
        slice2dViewport(doc, 30, 0, vw, vh),
        slice2dViewport(doc, 38, 40, vw, vh), // dx=+8, cum=+8
        slice2dViewport(doc, 26, 84, vw, vh), // dx=-12, cum=-4
        slice2dViewport(doc, 36, 128, vw, vh), // dx=+10, cum=+6
      ];

      const session = new ScrollStitchSession({
        horizontalAlignMode: "pad",
        seamFeatherRows: 2,
      });

      for (const f of frames) {
        const res = session.appendFrame(f);
        expect(res.status === "initialized" || res.status === "appended").toBe(true);
      }

      const stitched = session.buildResult();
      expect(stitched.width).toBe(172);
      expect(stitched.height).toBe(140 + 40 + 44 + 44);
      expect(session.getStats().width).toBe(172);

      // Frame 0 occupies [4, 164) in row 10 => left margin [0..3] transparent, [4..163] matches doc[30..189]
      for (let x = 0; x < 4; x++) {
        expect(stitched.data[(10 * 172 + x) * 4 + 3]).toBe(0);
      }
      for (let x = 4; x < 164; x++) {
        const outOff = (10 * 172 + x) * 4;
        const docOff = (10 * doc.width + (26 + x)) * 4;
        expect(stitched.data[outOff]).toBe(doc.data[docOff]);
        expect(stitched.data[outOff + 1]).toBe(doc.data[docOff + 1]);
        expect(stitched.data[outOff + 2]).toBe(doc.data[docOff + 2]);
        expect(stitched.data[outOff + 3]).toBe(255);
      }
      for (let x = 164; x < 172; x++) {
        expect(stitched.data[(10 * 172 + x) * 4 + 3]).toBe(0);
      }

      // Frame 2 (cum=-4) occupies [0, 160) in row 200 (140 + 40 + 20) => leftmost edge [0..159] opaque & exact!
      for (let x = 0; x < 160; x++) {
        const outOff = (200 * 172 + x) * 4;
        const docOff = (200 * doc.width + (26 + x)) * 4;
        expect(stitched.data[outOff]).toBe(doc.data[docOff]);
        expect(stitched.data[outOff + 3]).toBe(255);
      }
      for (let x = 160; x < 172; x++) {
        expect(stitched.data[(200 * 172 + x) * 4 + 3]).toBe(0);
      }
    });

    test("maxHorizontalDriftPx: 0 disables 2D fallback", () => {
      const doc = createRichDocument(240, 420, 105);
      const f0 = slice2dViewport(doc, 30, 0, 180, 160);
      const fDrifted = slice2dViewport(doc, 40, 48, 180, 160); // dx = +10

      const disabled = alignScrollFrames(f0, fDrifted, { maxHorizontalDriftPx: 0 });
      expect(disabled.status).toBe("low-confidence-mismatch");
      expect(disabled.deltaX).toBe(0);

      const enabled = alignScrollFrames(f0, fDrifted, { maxHorizontalDriftPx: 16 });
      expect(enabled.status).toBe("matched");
      expect(enabled.deltaX).toBe(10);
      expect(enabled.deltaY).toBe(48);
    });

    test("anti-jitter hysteresis keeps deltaX === 0 on repeating horizontal stripes", () => {
      const width = 160;
      const totalHeight = 360;
      const data = new Uint8ClampedArray(width * totalHeight * 4);
      // Purely horizontal stripes varying along Y (with slight periodic vertical variation), identical across X
      for (let y = 0; y < totalHeight; y++) {
        const h = deterministicHash(Math.floor(y / 6), 77, 13);
        const r = 40 + (h % 180);
        const g = 40 + ((h >>> 8) % 180);
        const b = 40 + ((h >>> 16) % 180);
        for (let x = 0; x < width; x++) {
          const off = (y * width + x) * 4;
          data[off] = r;
          data[off + 1] = g;
          data[off + 2] = b;
          data[off + 3] = 255;
        }
      }
      const stripes: RgbaFrame = { width, height: totalHeight, data };
      const f0 = captureViewportFrame(stripes, 0, 150, { noiseSeed: 1, noiseAmplitude: 12 });
      const f1 = captureViewportFrame(stripes, 42, 150, { noiseSeed: 2, noiseAmplitude: 12 });

      const res = alignScrollFrames(f0, f1, { maxHorizontalDriftPx: 20 });
      expect(res.status).toBe("matched");
      expect(res.deltaY).toBe(42);
      expect(res.deltaX).toBe(0);
    });

    test("undoLastFrame restores cumulativeDeltaX accurately across single and multi-step undo", () => {
      const doc = createRichDocument(240, 560, 106);
      const vw = 160;
      const vh = 140;

      const f0 = slice2dViewport(doc, 30, 0, vw, vh); // cum=0
      const f1 = slice2dViewport(doc, 38, 40, vw, vh); // dx=+8, cum=+8
      const f2 = slice2dViewport(doc, 46, 80, vw, vh); // dx=+8, cum=+16
      const f3 = slice2dViewport(doc, 54, 120, vw, vh); // dx=+8, cum=+24

      const session = new ScrollStitchSession({
        horizontalAlignMode: "crop",
        seamFeatherRows: 0,
      });

      expect(session.appendFrame(f0).status).toBe("initialized");
      expect(session.appendFrame(f1).deltaX).toBe(8);
      expect(session.appendFrame(f2).deltaX).toBe(8);
      expect(session.appendFrame(f3).deltaX).toBe(8);
      expect(session.buildResult().width).toBe(160 - 24); // 136

      // Undo twice: 2nd undo triggers reconstructLatestViewport() at cum=+8 (f1's coordinate space!)
      expect(session.undoLastFrame()).toBe(true); // now at f2 (cum=+16)
      expect(session.buildResult().width).toBe(160 - 16); // 144
      expect(session.undoLastFrame()).toBe(true); // now at f1 (cum=+8), reconstructed viewport!
      expect(session.buildResult().width).toBe(160 - 8); // 152

      // Append a new continuation frame at x=38 (same x as f1 => dx must be 0, cum stays +8!)
      const f2Clean = slice2dViewport(doc, 38, 84, vw, vh);
      const rCont = session.appendFrame(f2Clean);
      expect(rCont.status).toBe("appended");
      expect(rCont.deltaY).toBe(44);
      expect(rCont.deltaX).toBe(0);

      const finalFrame = session.buildResult();
      expect(finalFrame.width).toBe(152);
      expect(finalFrame.height).toBe(140 + 40 + 44);
      const expected = slice2dViewport(doc, 38, 0, 152, finalFrame.height);
      expect(finalFrame.data).toEqual(expected.data);
    });

    test("falls back to pad layout in crop mode when cumulative drift shrinks overlap below 16px", () => {
      const vw = 80;
      const vh = 140;
      const footerH = 16;
      const doc = createRichDocument(240, 520, 107);
      // Cumulative drift: 0 -> +14 -> +28 -> +42 -> +56 -> +70 -> +84 (commonWidth = 80 - 84 = -4 < 16)
      const makeFrame = (scrollX: number, scrollY: number): RgbaFrame => {
        const frame = slice2dViewport(doc, scrollX, scrollY, vw, vh);
        const data = new Uint8ClampedArray(frame.data);
        drawStickyFooter(data, vw, vh, footerH);
        return { width: vw, height: vh, data };
      };
      const frames = [
        makeFrame(10, 0),
        makeFrame(24, 32), // dx = +14, dy = 32
        makeFrame(38, 64), // dx = +14, dy = 32
        makeFrame(52, 96), // dx = +14, dy = 32
        makeFrame(66, 128), // dx = +14, dy = 32
        makeFrame(80, 160), // dx = +14, dy = 32
        makeFrame(94, 192), // dx = +14, dy = 32
      ];
      const baseFrame = frames[0]!;

      const session = new ScrollStitchSession({
        horizontalAlignMode: "crop",
        maxHorizontalDriftPx: 24,
        seamFeatherRows: 0,
      });

      expect(session.appendFrame(frames[0]!).status).toBe("initialized");
      for (let i = 1; i < frames.length; i++) {
        const res = session.appendFrame(frames[i]!);
        expect(res.status).toBe("appended");
        expect(res.deltaY).toBe(32);
        expect(res.deltaX).toBe(14);
      }

      // Pad fallback layout: outWidth = maxOffset (84) - minOffset (0) + vw (80) = 164, originBaseX = 0
      const expectedWidth = 84 + vw;
      const expectedHeight = vh + 6 * 32;
      const stitched = session.buildResult();
      expect(stitched.width).toBe(expectedWidth);
      expect(stitched.height).toBe(expectedHeight);
      expect(session.getStats().width).toBe(expectedWidth);

      // Base frame rows stay intact at x in [0, 80)
      for (let x = 0; x < vw; x++) {
        const outOff = (20 * expectedWidth + x) * 4;
        const docOff = (20 * doc.width + (10 + x)) * 4;
        expect(stitched.data[outOff]).toBe(doc.data[docOff]);
        expect(stitched.data[outOff + 1]).toBe(doc.data[docOff + 1]);
        expect(stitched.data[outOff + 2]).toBe(doc.data[docOff + 2]);
        expect(stitched.data[outOff + 3]).toBe(255);
      }

      // Final drifted strip body rows stay completely preserved at x in [84, 164) instead of being clipped away
      const lastStripBodyRow = expectedHeight - footerH - 8;
      for (let x = 0; x < vw; x++) {
        const outOff = (lastStripBodyRow * expectedWidth + (84 + x)) * 4;
        const docOff = (lastStripBodyRow * doc.width + (94 + x)) * 4;
        expect(stitched.data[outOff]).toBe(doc.data[docOff]);
        expect(stitched.data[outOff + 1]).toBe(doc.data[docOff + 1]);
        expect(stitched.data[outOff + 2]).toBe(doc.data[docOff + 2]);
        expect(stitched.data[outOff + 3]).toBe(255);
      }

      // Stationary sticky footer remains preserved at x in [0, 80)
      const footerOutRow = expectedHeight - Math.floor(footerH / 2);
      const footerSrcRow = vh - Math.floor(footerH / 2);
      for (let x = 0; x < vw; x++) {
        const outOff = (footerOutRow * expectedWidth + x) * 4;
        const srcOff = (footerSrcRow * vw + x) * 4;
        expect(stitched.data[outOff]).toBe(baseFrame.data[srcOff]);
        expect(stitched.data[outOff + 1]).toBe(baseFrame.data[srcOff + 1]);
        expect(stitched.data[outOff + 2]).toBe(baseFrame.data[srcOff + 2]);
        expect(stitched.data[outOff + 3]).toBe(255);
      }

      const tail = session.getTailPreviewFrame(60);
      expect(tail).not.toBeNull();
      expect(tail!.width).toBe(expectedWidth);
      expect(tail!.height).toBe(60);
      expect(tail!.data).toEqual(stitched.data.subarray((expectedHeight - 60) * expectedWidth * 4));
    });

    test("keeps stationary sticky footer horizontally aligned with sticky header under 2D drift in crop and pad modes", () => {
      const vw = 160;
      const vh = 150;
      const headerH = 22;
      const footerH = 20;
      const doc = createRichDocument(240, 500, 108);

      const makeSticky2dFrame = (scrollX: number, scrollY: number): RgbaFrame => {
        const frame = slice2dViewport(doc, scrollX, scrollY, vw, vh);
        const data = new Uint8ClampedArray(frame.data);
        drawStickyHeader(data, vw, headerH);
        drawStickyFooter(data, vw, vh, footerH);
        return { width: vw, height: vh, data };
      };

      const frames = [
        makeSticky2dFrame(30, 0),
        makeSticky2dFrame(38, 36), // dx = +8, dy = 36
        makeSticky2dFrame(46, 72), // dx = +8, dy = 36, cumDeltaX = +16
      ];
      const baseFrame = frames[0]!;

      for (const mode of ["crop", "pad"] as const) {
        const session = new ScrollStitchSession({
          horizontalAlignMode: mode,
          seamFeatherRows: 0,
        });

        expect(session.appendFrame(frames[0]!).status).toBe("initialized");
        const r1 = session.appendFrame(frames[1]!);
        expect(r1.status).toBe("appended");
        expect(r1.deltaY).toBe(36);
        expect(r1.deltaX).toBe(8);
        expect(r1.stickyTopRows).toBeGreaterThanOrEqual(headerH - 2);
        expect(r1.stickyBottomRows).toBeGreaterThanOrEqual(footerH - 2);

        const r2 = session.appendFrame(frames[2]!);
        expect(r2.status).toBe("appended");
        expect(r2.deltaY).toBe(36);
        expect(r2.deltaX).toBe(8);

        const stitched = session.buildResult();
        const expectedWidth = mode === "crop" ? vw - 16 : vw + 16;
        const originBaseX = mode === "crop" ? 16 : 0;
        expect(stitched.width).toBe(expectedWidth);

        // Verify sticky header rows and sticky footer rows share exact srcOffsetX = 0 alignment
        const checkHeaderY = Math.floor(headerH / 2);
        const checkFooterLocalY = Math.floor(footerH / 2);
        const checkFooterOutY = stitched.height - footerH + checkFooterLocalY;
        const checkFooterSrcY = vh - footerH + checkFooterLocalY;

        for (let outX = 0; outX < expectedWidth; outX++) {
          const srcX = outX + originBaseX;
          const headerOutOff = (checkHeaderY * expectedWidth + outX) * 4;
          const footerOutOff = (checkFooterOutY * expectedWidth + outX) * 4;

          if (srcX >= 0 && srcX < vw) {
            const headerSrcOff = (checkHeaderY * vw + srcX) * 4;
            const footerSrcOff = (checkFooterSrcY * vw + srcX) * 4;
            expect(stitched.data[headerOutOff]).toBe(baseFrame.data[headerSrcOff]);
            expect(stitched.data[headerOutOff + 1]).toBe(baseFrame.data[headerSrcOff + 1]);
            expect(stitched.data[headerOutOff + 2]).toBe(baseFrame.data[headerSrcOff + 2]);
            expect(stitched.data[footerOutOff]).toBe(baseFrame.data[footerSrcOff]);
            expect(stitched.data[footerOutOff + 1]).toBe(baseFrame.data[footerSrcOff + 1]);
            expect(stitched.data[footerOutOff + 2]).toBe(baseFrame.data[footerSrcOff + 2]);
            expect(stitched.data[footerOutOff + 3]).toBe(255);
          } else {
            expect(stitched.data[headerOutOff + 3]).toBe(0);
            expect(stitched.data[footerOutOff + 3]).toBe(0);
          }
        }

        // Tail preview matches bottom rows of buildResult bit-for-bit (including sticky footer)
        const tail = session.getTailPreviewFrame(footerH + 16);
        expect(tail).not.toBeNull();
        expect(tail!.width).toBe(expectedWidth);
        expect(tail!.data).toEqual(
          stitched.data.subarray((stitched.height - (footerH + 16)) * expectedWidth * 4),
        );
      }
    });
  });
});
