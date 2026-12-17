import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  canonicalizeSafeExternalQrUrl,
  formatOcrText,
  groupLinesIntoRows,
  isSafeExternalQrUrl,
  parseOcrLines,
  parseQrCodes,
  parseWindowTargets,
} from "./ocr-format";

describe("shared OCR and window target parsers", () => {
  it("parses valid window targets and filters malformed entries", () => {
    const targets = parseWindowTargets([
      {
        windowId: 100.4,
        appName: "Code",
        title: "index.ts",
        bounds: { x: 10, y: 20, width: 800, height: 600 },
      },
      { windowId: "bad", appName: "X", title: "Y", bounds: { x: 0, y: 0, width: 10, height: 10 } },
      {
        windowId: 200,
        appName: "BadBounds",
        title: "Z",
        bounds: { x: 0, y: 0, width: Number.NaN, height: 10 },
      },
    ]);
    assert.equal(targets.length, 1);
    assert.deepEqual(targets[0], {
      windowId: 100,
      appName: "Code",
      title: "index.ts",
      bounds: { x: 10, y: 20, width: 800, height: 600 },
    });
  });

  it("groups OCR fragments into visual rows and strips editor line numbers in code mode", () => {
    const raw = {
      lines: [
        { text: "1", box: { x: 0.02, y: 0.1, width: 0.02, height: 0.05 }, confidence: 0.99 },
        {
          text: "const x = 1;",
          box: { x: 0.08, y: 0.102, width: 0.3, height: 0.05 },
          confidence: 0.98,
        },
        { text: "2", box: { x: 0.02, y: 0.2, width: 0.02, height: 0.05 }, confidence: 0.99 },
        {
          text: "return x;",
          box: { x: 0.08, y: 0.201, width: 0.25, height: 0.05 },
          confidence: 0.97,
        },
      ],
    };
    const parsed = parseOcrLines(raw);
    assert.equal(parsed.length, 4);

    const rows = groupLinesIntoRows(parsed);
    assert.equal(rows.length, 2);
    assert.equal(formatOcrText(rows, "code"), "const x = 1;\nreturn x;");
    assert.equal(formatOcrText(rows, "smart"), "1 const x = 1;\n2 return x;");
  });

  it("parses QR code detections, deduplicates payloads, and strictly validates external URLs", () => {
    const qrCodes = parseQrCodes({
      qrCodes: [
        {
          payload: "https://example.com/docs",
          symbology: "VNBarcodeSymbologyQR",
          box: { x: 0.1, y: 0.2, width: 0.3, height: 0.3 },
        },
        {
          payload: "https://example.com/docs",
          symbology: "VNBarcodeSymbologyQR",
          box: { x: 0.1, y: 0.2, width: 0.3, height: 0.3 },
        },
        {
          payload: "javascript:alert(1)",
          symbology: "VNBarcodeSymbologyQR",
          box: { x: 0.5, y: 0.5, width: 0.2, height: 0.2 },
        },
        {
          payload: "file:///etc/passwd",
          symbology: "VNBarcodeSymbologyQR",
          box: { x: 0.5, y: 0.5, width: 0.2, height: 0.2 },
        },
      ],
    });
    assert.equal(qrCodes.length, 3);
    assert.equal(qrCodes[0]?.isUrl, true);
    assert.equal(qrCodes[1]?.isUrl, false);
    assert.equal(qrCodes[2]?.isUrl, false);
    assert.equal(isSafeExternalQrUrl("http://localhost:3000/test"), true);
    assert.equal(isSafeExternalQrUrl("javascript:void(0)"), false);
    assert.equal(isSafeExternalQrUrl("file:///Users/test"), false);
  });

  it("rejects ASCII control characters in QR URLs and returns canonical URL strings", () => {
    assert.equal(isSafeExternalQrUrl("https://example.com/a\nb"), false);
    assert.equal(isSafeExternalQrUrl("https://example.com/a\rb"), false);
    assert.equal(isSafeExternalQrUrl("https://ex\tample.com/path"), false);
    assert.equal(isSafeExternalQrUrl("https://example.com/path\u0000"), false);
    assert.equal(isSafeExternalQrUrl("https://example.com/path\u001f"), false);
    assert.equal(isSafeExternalQrUrl("https://example.com/path\u007f"), false);
    assert.equal(canonicalizeSafeExternalQrUrl("https://example.com/a\r\nb"), null);
    assert.equal(
      canonicalizeSafeExternalQrUrl("  https://Example.COM/docs?q=1  "),
      "https://example.com/docs?q=1",
    );
  });
});
