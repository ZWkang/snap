import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildOcrResult,
  canonicalizeSafeExternalQrUrl,
  formatOcrText,
  groupLinesIntoRows,
  isSafeExternalQrUrl,
  parseElementHitTestResult,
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

  it("attaches structured table data in buildOcrResult for aligned tables and omits it for prose", () => {
    const tableRes = buildOcrResult({
      engine: "macos-vision",
      mode: "smart",
      lines: [
        { text: "Metric", box: { x: 0.05, y: 0.1, width: 0.15, height: 0.05 }, confidence: 0.99 },
        { text: "Value", box: { x: 0.55, y: 0.1, width: 0.14, height: 0.05 }, confidence: 0.98 },
        { text: "Latency", box: { x: 0.05, y: 0.22, width: 0.16, height: 0.05 }, confidence: 0.97 },
        { text: "12ms", box: { x: 0.55, y: 0.22, width: 0.12, height: 0.05 }, confidence: 0.99 },
        { text: "FPS", box: { x: 0.05, y: 0.34, width: 0.1, height: 0.05 }, confidence: 0.96 },
        { text: "60", box: { x: 0.55, y: 0.34, width: 0.07, height: 0.05 }, confidence: 0.99 },
      ],
    });
    assert.equal(tableRes.ok, true);
    assert.ok(tableRes.table);
    assert.equal(tableRes.table.rowCount, 3);
    assert.equal(tableRes.table.columnCount, 2);
    assert.equal(
      tableRes.table.markdown,
      "| Metric | Value |\n| --- | --- |\n| Latency | 12ms |\n| FPS | 60 |",
    );
    assert.equal(tableRes.table.tsv, "Metric\tValue\nLatency\t12ms\nFPS\t60");

    const codeRes = buildOcrResult({
      engine: "macos-vision",
      mode: "code",
      lines: [
        { text: "1", box: { x: 0.02, y: 0.1, width: 0.02, height: 0.05 }, confidence: 0.99 },
        {
          text: "const a = 1;",
          box: { x: 0.1, y: 0.1, width: 0.3, height: 0.05 },
          confidence: 0.98,
        },
        { text: "2", box: { x: 0.02, y: 0.2, width: 0.02, height: 0.05 }, confidence: 0.99 },
        { text: "return a;", box: { x: 0.1, y: 0.2, width: 0.25, height: 0.05 }, confidence: 0.98 },
      ],
    });
    assert.equal(codeRes.table, undefined);
  });

  it("parses AX element hit-test payloads and ownerPid cleanly", () => {
    const windows = parseWindowTargets([
      {
        windowId: 42,
        ownerPid: 1234,
        appName: "Safari",
        title: "Docs",
        bounds: { x: 0, y: 0, width: 800, height: 600 },
      },
    ]);
    assert.equal(windows[0]?.ownerPid, 1234);

    assert.deepEqual(parseElementHitTestResult({ trusted: false, elements: [] }), {
      trusted: false,
      elements: [],
    });
    assert.deepEqual(parseElementHitTestResult(null), {
      trusted: false,
      elements: [],
    });

    const parsed = parseElementHitTestResult({
      trusted: true,
      elements: [
        {
          role: "AXButton",
          title: "Save",
          bounds: { x: 100, y: 200, width: 80, height: 32 },
        },
        {
          role: "AXGroup",
          title: "Invalid",
          bounds: { x: 10, y: 10, width: 0, height: 20 },
        },
      ],
    });
    assert.equal(parsed.trusted, true);
    assert.equal(parsed.elements.length, 1);
    assert.deepEqual(parsed.elements[0], {
      role: "AXButton",
      title: "Save",
      bounds: { x: 100, y: 200, width: 80, height: 32 },
      globalBounds: { x: 100, y: 200, width: 80, height: 32 },
    });
  });
});
