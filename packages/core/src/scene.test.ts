import { describe, expect, test } from "bun:test";
import {
  FRAME_PRESETS,
  addAnnotationNode,
  addCutoutStrip,
  canRedo,
  canUndo,
  clearCutoutStrips,
  collectBurnInNodeIds,
  computeCutoutLayout,
  createDocumentHistory,
  createSnapDocument,
  detectSensitiveInText,
  findSensitiveRectsInOcrLines,
  getHitTestOrder,
  mapCutoutCoordToSource,
  mapSourceCoordToCutout,
  nextStepNumber,
  partitionSceneRenderLayers,
  pushDocumentState,
  redoDocument,
  removeAnnotationNode,
  removeCutoutStrip,
  resetDocumentHistory,
  setDocumentBackdrop,
  setDocumentCrop,
  stripBurnedNodes,
  undoDocument,
  updateAnnotationNode,
  type AnnotationNode,
  type ArrowAnnotationNode,
  type RectAnnotationNode,
  type RedactAnnotationNode,
  type SensitiveCategory,
  type SnapDocument,
  type SnapDocumentSource,
  type SpotlightAnnotationNode,
  type StepCounterAnnotationNode,
  type TextAnnotationNode,
} from "./index";

const SAMPLE_SOURCE: SnapDocumentSource = {
  width: 1440,
  height: 900,
  scaleFactor: 2,
  colorSpace: "display-p3",
  appName: "Ghostty",
  windowTitle: "snap — zsh",
};

function makeDoc(id = "doc-1"): SnapDocument {
  return createSnapDocument(id, SAMPLE_SOURCE, "2026-12-14T00:00:00.000Z");
}

function makeRectNode(id: string, x = 20, y = 30): RectAnnotationNode {
  return {
    id,
    type: "rect",
    ink: "crimson",
    strokeWidth: 3,
    halo: true,
    rect: { x, y, width: 120, height: 80 },
    radius: 6,
    fillOpacity: 0,
  };
}

function makeStepNode(id: string, stepNumber: number, x = 40, y = 50): StepCounterAnnotationNode {
  return {
    id,
    type: "step",
    ink: "cobalt",
    strokeWidth: 2,
    halo: true,
    position: { x, y },
    stepNumber,
  };
}

function makeTextNode(id: string): TextAnnotationNode {
  return {
    id,
    type: "text",
    ink: "crimson",
    strokeWidth: 3.5,
    halo: true,
    position: { x: 100, y: 100 },
    text: "label",
    fontSize: 14,
    fontFamily: "sans",
    withPill: true,
    background: "obsidian",
  };
}

function makeRedactNode(id: string, mode: RedactAnnotationNode["mode"]): RedactAnnotationNode {
  return {
    id,
    type: "redact",
    ink: "obsidian",
    strokeWidth: 2,
    halo: false,
    rect: { x: 80, y: 80, width: 160, height: 60 },
    mode,
    blockSize: 12,
    source: "manual",
  };
}

function makeSpotlightNode(id: string): SpotlightAnnotationNode {
  return {
    id,
    type: "spotlight",
    ink: "crimson",
    strokeWidth: 2,
    halo: false,
    rect: { x: 40, y: 40, width: 400, height: 300 },
    dimOpacity: 0.58,
    radius: 8,
  };
}

function makeArrowNode(id: string): ArrowAnnotationNode {
  return {
    id,
    type: "arrow",
    ink: "cobalt",
    strokeWidth: 3.5,
    halo: true,
    start: { x: 20, y: 20 },
    end: { x: 120, y: 120 },
  };
}

function approxNodeBounds(node: AnnotationNode) {
  if (node.type === "redact" || node.type === "spotlight") return node.rect;
  if (node.type === "text") {
    return { x: node.position.x - 8, y: node.position.y - 4, width: 60, height: 27 };
  }
  if (node.type === "arrow") {
    const minX = Math.min(node.start.x, node.end.x);
    const minY = Math.min(node.start.y, node.end.y);
    return {
      x: minX,
      y: minY,
      width: Math.abs(node.end.x - node.start.x),
      height: Math.abs(node.end.y - node.start.y),
    };
  }
  return { x: 0, y: 0, width: 10, height: 10 };
}

describe("@snap/core scene document", () => {
  test("createSnapDocument initializes defaults and full-source crop", () => {
    const doc = makeDoc("capture-42");

    expect(doc.schemaVersion).toBe(1);
    expect(doc.id).toBe("capture-42");
    expect(doc.createdAt).toBe("2026-12-14T00:00:00.000Z");
    expect(doc.source).toEqual(SAMPLE_SOURCE);
    expect(doc.cropRect).toEqual({ x: 0, y: 0, width: 1440, height: 900 });
    expect(doc.backdrop).toEqual(FRAME_PRESETS.none);
    expect(doc.nodes).toEqual({});
    expect(doc.nodeOrder).toEqual([]);
    expect(doc.burnedInRedactions).toBe(false);
  });

  test("addAnnotationNode, updateAnnotationNode, and removeAnnotationNode stay immutable", () => {
    const base = makeDoc();
    const first = makeRectNode("n-1", 10, 20);
    const second = makeRectNode("n-2", 60, 80);

    const withFirst = addAnnotationNode(base, first);
    const withBoth = addAnnotationNode(withFirst, second);

    expect(base.nodeOrder).toEqual([]);
    expect(withBoth.nodeOrder).toEqual(["n-1", "n-2"]);
    expect(withBoth.nodes["n-1"]).toEqual(first);
    expect(withBoth.nodes["n-2"]).toEqual(second);

    // Re-adding an existing ID updates the node without duplicating nodeOrder
    const replacedFirst = makeRectNode("n-1", 99, 101);
    const afterReAdd = addAnnotationNode(withBoth, replacedFirst);
    expect(afterReAdd.nodeOrder).toEqual(["n-1", "n-2"]);
    expect(afterReAdd.nodes["n-1"]).toEqual(replacedFirst);

    const updated = updateAnnotationNode(afterReAdd, "n-2", (node) =>
      node.type === "rect" ? { ...node, ink: "emerald", strokeWidth: 5 } : node,
    );
    expect(updated.nodes["n-2"]?.ink).toBe("emerald");
    expect(updated.nodes["n-2"]?.strokeWidth).toBe(5);
    expect(afterReAdd.nodes["n-2"]?.ink).toBe("crimson");

    // Updating a missing node returns the exact original document reference
    expect(updateAnnotationNode(updated, "missing", (n) => n)).toBe(updated);

    const removed = removeAnnotationNode(updated, "n-1");
    expect(removed.nodeOrder).toEqual(["n-2"]);
    expect(removed.nodes["n-1"]).toBeUndefined();
    expect(removed.nodes["n-2"]?.id).toBe("n-2");

    // Removing a missing node returns the exact original document reference
    expect(removeAnnotationNode(removed, "missing")).toBe(removed);
  });

  test("nextStepNumber tracks the highest step counter across mixed nodes", () => {
    let doc = makeDoc();
    expect(nextStepNumber(doc)).toBe(1);

    doc = addAnnotationNode(doc, makeRectNode("r-1"));
    expect(nextStepNumber(doc)).toBe(1);

    doc = addAnnotationNode(doc, makeStepNode("s-1", 1));
    doc = addAnnotationNode(doc, makeStepNode("s-3", 3));
    expect(nextStepNumber(doc)).toBe(4);

    doc = removeAnnotationNode(doc, "s-3");
    expect(nextStepNumber(doc)).toBe(2);
  });

  test("setDocumentBackdrop and setDocumentCrop update frame and crop immutably", () => {
    const base = makeDoc();
    const framed = setDocumentBackdrop(base, "pr-compact");
    expect(framed.backdrop).toEqual(FRAME_PRESETS["pr-compact"]);
    expect(base.backdrop).toEqual(FRAME_PRESETS.none);

    const cropped = setDocumentCrop(framed, { x: 100, y: 50, width: 800, height: 500 });
    expect(cropped.cropRect).toEqual({ x: 100, y: 50, width: 800, height: 500 });
    expect(framed.cropRect).toEqual({ x: 0, y: 0, width: 1440, height: 900 });
  });

  test("partitionSceneRenderLayers and getHitTestOrder follow draw order across redactions and annotations", () => {
    // Later solid redaction covers earlier text and wins hit-testing
    let textThenRedact = makeDoc("t-r");
    textThenRedact = addAnnotationNode(textThenRedact, makeTextNode("text-1"));
    textThenRedact = addAnnotationNode(textThenRedact, makeRedactNode("redact-1", "solid"));
    expect(partitionSceneRenderLayers(textThenRedact).preSpotlightNodes.map((n) => n.id)).toEqual(
      [],
    );
    expect(partitionSceneRenderLayers(textThenRedact).postSpotlightNodes.map((n) => n.id)).toEqual([
      "text-1",
      "redact-1",
    ]);
    expect(getHitTestOrder(textThenRedact).map((n) => n.id)).toEqual(["redact-1", "text-1"]);

    // Later text renders above earlier redaction and wins hit-testing
    let redactThenText = makeDoc("r-t");
    redactThenText = addAnnotationNode(redactThenText, makeRedactNode("redact-1", "solid"));
    redactThenText = addAnnotationNode(redactThenText, makeTextNode("text-1"));
    expect(partitionSceneRenderLayers(redactThenText).preSpotlightNodes.map((n) => n.id)).toEqual([
      "redact-1",
    ]);
    expect(partitionSceneRenderLayers(redactThenText).postSpotlightNodes.map((n) => n.id)).toEqual([
      "text-1",
    ]);
    expect(getHitTestOrder(redactThenText).map((n) => n.id)).toEqual(["text-1", "redact-1"]);

    // Interleaved redactions, spotlight, and annotations keep exact draw order & spotlight below foreground
    let mixed = makeDoc("mixed");
    mixed = addAnnotationNode(mixed, makeRedactNode("redact-1", "mosaic"));
    mixed = addAnnotationNode(mixed, makeSpotlightNode("spot-1"));
    mixed = addAnnotationNode(mixed, makeTextNode("text-1"));
    mixed = addAnnotationNode(mixed, makeRedactNode("redact-2", "solid"));
    mixed = addAnnotationNode(mixed, makeArrowNode("arrow-1"));

    const mixedLayers = partitionSceneRenderLayers(mixed);
    expect(mixedLayers.preSpotlightNodes.map((n) => n.id)).toEqual(["redact-1"]);
    expect(mixedLayers.spotlightNodes.map((n) => n.id)).toEqual(["spot-1"]);
    expect(mixedLayers.postSpotlightNodes.map((n) => n.id)).toEqual([
      "text-1",
      "redact-2",
      "arrow-1",
    ]);
    expect(getHitTestOrder(mixed).map((n) => n.id)).toEqual([
      "arrow-1",
      "redact-2",
      "text-1",
      "redact-1",
      "spot-1",
    ]);

    // Spotlight drawn last never blocks clicking earlier text or redactions inside its cutout
    let spotlightLast = makeDoc("spot-last");
    spotlightLast = addAnnotationNode(spotlightLast, makeRedactNode("redact-1", "solid"));
    spotlightLast = addAnnotationNode(spotlightLast, makeTextNode("text-1"));
    spotlightLast = addAnnotationNode(spotlightLast, makeSpotlightNode("spot-1"));
    expect(getHitTestOrder(spotlightLast).map((n) => n.id)).toEqual([
      "text-1",
      "redact-1",
      "spot-1",
    ]);
  });

  test("collectBurnInNodeIds and stripBurnedNodes bake redactions, covered earlier nodes, and spotlights only when needed", () => {
    let doc = makeDoc("burn-order");
    const farArrow = makeArrowNode("arrow-far"); // [20..120, 20..120] -> adjusted to far away below
    const unrelatedArrow: ArrowAnnotationNode = {
      ...farArrow,
      start: { x: 600, y: 500 },
      end: { x: 760, y: 560 },
    };
    const coveredText = makeTextNode("text-under"); // position (100, 100), inside redact [80..240, 80..140]
    const redact = makeRedactNode("redact-1", "solid");
    const topText = makeTextNode("text-above"); // drawn AFTER redact
    const spotlight = makeSpotlightNode("spot-1");

    doc = addAnnotationNode(doc, unrelatedArrow);
    doc = addAnnotationNode(doc, coveredText);
    doc = addAnnotationNode(doc, redact);
    doc = addAnnotationNode(doc, topText);
    doc = addAnnotationNode(doc, spotlight);

    // Post-spotlight redact/text must also bake spotlight so burned nodes never flip below the dim scrim
    const burnedIds = collectBurnInNodeIds(doc, approxNodeBounds);
    expect([...burnedIds].toSorted()).toEqual(["redact-1", "spot-1", "text-under"]);

    const stripped = stripBurnedNodes(doc, burnedIds);
    expect(stripped.burnedInRedactions).toBe(true);
    expect(stripped.nodeOrder).toEqual(["arrow-far", "text-above"]);
    expect(stripped.nodes["text-under"]).toBeUndefined();
    expect(stripped.nodes["redact-1"]).toBeUndefined();
    expect(stripped.nodes["spot-1"]).toBeUndefined();
    expect(stripped.nodes["text-above"]).toEqual(topText);
    expect(stripped.nodes["arrow-far"]).toEqual(unrelatedArrow);

    // Pre-spotlight-only redactions keep spotlight live and editable
    let preOnlyDoc = makeDoc("burn-pre-spotlight");
    preOnlyDoc = addAnnotationNode(preOnlyDoc, redact);
    preOnlyDoc = addAnnotationNode(preOnlyDoc, spotlight);
    preOnlyDoc = addAnnotationNode(preOnlyDoc, unrelatedArrow);
    const preOnlyBurned = collectBurnInNodeIds(preOnlyDoc, approxNodeBounds);
    expect([...preOnlyBurned].toSorted()).toEqual(["redact-1"]);
    const preOnlyStripped = stripBurnedNodes(preOnlyDoc, preOnlyBurned);
    expect(preOnlyStripped.burnedInRedactions).toBe(true);
    expect(preOnlyStripped.nodeOrder).toEqual(["spot-1", "arrow-far"]);
  });

  test("collectBurnInNodeIds normalizes negative rects and ignores zero-area redacts during overlap propagation", () => {
    let negDoc = makeDoc("burn-neg");
    const negRect: RectAnnotationNode = {
      ...makeRectNode("rect-neg"),
      rect: { x: 200, y: 200, width: -100, height: -100 },
    };
    const overRedact: RedactAnnotationNode = {
      ...makeRedactNode("redact-over", "solid"),
      rect: { x: 110, y: 110, width: 80, height: 80 },
    };
    negDoc = addAnnotationNode(negDoc, negRect);
    negDoc = addAnnotationNode(negDoc, overRedact);
    const burnedNeg = collectBurnInNodeIds(negDoc, (node) =>
      node.type === "rect" || node.type === "redact" ? node.rect : approxNodeBounds(node),
    );
    expect([...burnedNeg].toSorted()).toEqual(["rect-neg", "redact-over"]);

    // Zero-area unrendered redaction is stripped without burning nearby editable annotations or spotlights
    let zeroDoc = makeDoc("burn-zero");
    zeroDoc = addAnnotationNode(zeroDoc, makeSpotlightNode("spot-1"));
    zeroDoc = addAnnotationNode(zeroDoc, makeTextNode("text-near"));
    zeroDoc = addAnnotationNode(zeroDoc, {
      ...makeRedactNode("redact-zero", "solid"),
      rect: { x: 100, y: 100, width: 0, height: 0 },
    });
    const burnedZero = collectBurnInNodeIds(zeroDoc, approxNodeBounds);
    expect([...burnedZero]).toEqual(["redact-zero"]);
  });

  test("stripBurnedNodes leaves document and burnedInRedactions unchanged when nothing is stripped", () => {
    let cleanDoc = makeDoc("clean-doc");
    cleanDoc = addAnnotationNode(cleanDoc, makeTextNode("text-1"));
    const burnedIds = collectBurnInNodeIds(cleanDoc, approxNodeBounds);
    expect(burnedIds.size).toBe(0);

    const afterEmpty = stripBurnedNodes(cleanDoc, burnedIds);
    expect(afterEmpty).toBe(cleanDoc);
    expect(afterEmpty.burnedInRedactions).toBe(false);

    const afterUnknown = stripBurnedNodes(cleanDoc, new Set(["missing-id"]));
    expect(afterUnknown).toBe(cleanDoc);
    expect(afterUnknown.burnedInRedactions).toBe(false);
  });
});

describe("@snap/core document history", () => {
  test("createDocumentHistory, undoDocument, redoDocument, and resetDocumentHistory", () => {
    const d0 = makeDoc();
    const d1 = addAnnotationNode(d0, makeRectNode("n-1", 10, 10));
    const d2 = addAnnotationNode(d1, makeRectNode("n-2", 40, 40));
    const d3 = setDocumentBackdrop(d1, "light-card");

    const initial = createDocumentHistory(d0);
    expect(initial.maxDepth).toBe(100);
    expect(canUndo(initial)).toBe(false);
    expect(canRedo(initial)).toBe(false);
    expect(undoDocument(initial)).toBe(initial);
    expect(redoDocument(initial)).toBe(initial);

    // Pushing identical reference is a no-op
    expect(pushDocumentState(initial, d0)).toBe(initial);

    const h1 = pushDocumentState(initial, d1, { timestamp: 1000 });
    const h2 = pushDocumentState(h1, d2, { timestamp: 2000 });
    expect(canUndo(h2)).toBe(true);
    expect(canRedo(h2)).toBe(false);
    expect(h2.past).toHaveLength(2);
    expect(h2.present).toBe(d2);

    const afterUndo1 = undoDocument(h2);
    expect(afterUndo1.present).toBe(d1);
    expect(canUndo(afterUndo1)).toBe(true);
    expect(canRedo(afterUndo1)).toBe(true);

    const afterUndo2 = undoDocument(afterUndo1);
    expect(afterUndo2.present).toBe(d0);
    expect(canUndo(afterUndo2)).toBe(false);
    expect(canRedo(afterUndo2)).toBe(true);

    const afterRedo1 = redoDocument(afterUndo2);
    expect(afterRedo1.present).toBe(d1);

    // Pushing a new branch clears future stack
    const branched = pushDocumentState(afterRedo1, d3, { timestamp: 3000 });
    expect(branched.present).toBe(d3);
    expect(branched.future).toHaveLength(0);
    expect(canRedo(branched)).toBe(false);

    const reset = resetDocumentHistory(d3, 25);
    expect(reset.present).toBe(d3);
    expect(reset.past).toHaveLength(0);
    expect(reset.future).toHaveLength(0);
    expect(reset.maxDepth).toBe(25);
  });

  test("pushDocumentState coalesces continuous edits within 400ms window into one undo step", () => {
    const d0 = makeDoc();
    const drag1 = addAnnotationNode(d0, makeRectNode("n-1", 10, 10));
    const drag2 = addAnnotationNode(d0, makeRectNode("n-1", 25, 18));
    const drag3 = addAnnotationNode(d0, makeRectNode("n-1", 40, 26));
    const afterPause = addAnnotationNode(d0, makeRectNode("n-1", 100, 80));
    const otherKey = setDocumentBackdrop(afterPause, "presentation-16-9");

    let history = createDocumentHistory(d0);
    history = pushDocumentState(history, drag1, { coalesceKey: "drag:n-1", timestamp: 1000 });
    history = pushDocumentState(history, drag2, { coalesceKey: "drag:n-1", timestamp: 1180 });
    history = pushDocumentState(history, drag3, { coalesceKey: "drag:n-1", timestamp: 1580 });

    // All three drag frames remain a single undo step
    expect(history.past).toHaveLength(1);
    expect(history.past[0]).toBe(d0);
    expect(history.present).toBe(drag3);

    // Exceeding the 400ms window commits a new undo frame
    history = pushDocumentState(history, afterPause, {
      coalesceKey: "drag:n-1",
      timestamp: 1981,
    });
    expect(history.past).toHaveLength(2);
    expect(history.past[1]).toBe(drag3);
    expect(history.present).toBe(afterPause);

    // Switching coalesceKey commits a new undo frame immediately even within 400ms
    history = pushDocumentState(history, otherKey, {
      coalesceKey: "backdrop",
      timestamp: 2050,
    });
    expect(history.past).toHaveLength(3);
    expect(history.present).toBe(otherKey);

    // Undoing resets coalesce state so subsequent edits with the same key do not coalesce
    const undone = undoDocument(history);
    const postUndo = pushDocumentState(undone, drag1, {
      coalesceKey: "backdrop",
      timestamp: 2100,
    });
    expect(postUndo.past).toHaveLength(3);
    expect(postUndo.present).toBe(drag1);
  });

  test("pushDocumentState prunes oldest past entries when exceeding maxDepth", () => {
    const docs = [
      makeDoc("d0"),
      makeDoc("d1"),
      makeDoc("d2"),
      makeDoc("d3"),
      makeDoc("d4"),
      makeDoc("d5"),
    ] as const;

    let history = createDocumentHistory(docs[0], 3);
    for (let i = 1; i < docs.length; i += 1) {
      const nextDoc = docs[i];
      if (nextDoc) {
        history = pushDocumentState(history, nextDoc, { timestamp: i * 1000 });
      }
    }

    expect(history.present.id).toBe("d5");
    expect(history.past.map((d) => d.id)).toEqual(["d2", "d3", "d4"]);
  });
});

describe("@snap/core privacy detector", () => {
  test("detects API keys, tokens, JWTs, private key headers, and env secrets", () => {
    const fakeOpenAi = ["sk", "AbCdEf1234567890GhIjKlMnOp"].join("-");
    const fakeAnthropic = ["sk", "ant", "api03", "9876543210abcdefghij_XYZ"].join("-");
    const fakeGithubPat = ["ghp", "1234567890abcdefghijklmnopqrstuvwxyz"].join("_");
    const fakeFineGithub = ["github", "pat", "11ABCDEFG0123456789_abcdef0123456789"].join("_");
    const fakeAwsKey = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
    const fakeSlack = ["xoxb", "1234567890", "abcdefghijklmno"].join("-");
    const fakeBearer = ["Bearer ", "tok_live_9876543210abcdef"].join("");
    const fakeJwt = [
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
      "eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IlNuYXAifQ",
      "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c",
    ].join(".");
    const fakePem = ["-----BEGIN ", "RSA PRIVATE KEY-----"].join("");
    const fakeEnvLine = ["DATABASE_PASSWORD", '"s3cr3t_p4ssw0rd_99"'].join("=");
    const fakeOverlapEnv = ["OPENAI_API_KEY", fakeOpenAi].join("=");

    const samples: ReadonlyArray<{
      readonly text: string;
      readonly expectedCategory: SensitiveCategory;
      readonly expectedValue: string;
    }> = [
      { text: `key=${fakeOpenAi}`, expectedCategory: "api-key", expectedValue: fakeOpenAi },
      { text: `key=${fakeAnthropic}`, expectedCategory: "api-key", expectedValue: fakeAnthropic },
      {
        text: `token: ${fakeGithubPat}`,
        expectedCategory: "api-key",
        expectedValue: fakeGithubPat,
      },
      { text: fakeFineGithub, expectedCategory: "api-key", expectedValue: fakeFineGithub },
      { text: `aws=${fakeAwsKey}`, expectedCategory: "api-key", expectedValue: fakeAwsKey },
      { text: `slack ${fakeSlack}`, expectedCategory: "api-key", expectedValue: fakeSlack },
      {
        text: `Authorization: ${fakeBearer}`,
        expectedCategory: "api-key",
        expectedValue: fakeBearer,
      },
      { text: `Authorization: Bearer ${fakeJwt}`, expectedCategory: "jwt", expectedValue: fakeJwt },
      { text: fakePem, expectedCategory: "private-key", expectedValue: fakePem },
      { text: fakeEnvLine, expectedCategory: "env-secret", expectedValue: "s3cr3t_p4ssw0rd_99" },
      { text: fakeOverlapEnv, expectedCategory: "api-key", expectedValue: fakeOpenAi },
    ];

    for (const sample of samples) {
      const matches = detectSensitiveInText(sample.text);
      expect(matches).toHaveLength(1);
      const match = matches[0];
      expect(match?.category).toBe(sample.expectedCategory);
      expect(match?.value).toBe(sample.expectedValue);
      expect(sample.text.slice(match?.start ?? 0, match?.end ?? 0)).toBe(sample.expectedValue);
    }
  });

  test("detects emails, phone numbers, and IPv4 addresses without overlap duplication", () => {
    const line =
      "Contact alice.dev+snap@company.io or +1 (415) 555-0199 from 192.168.1.42 / 8.8.8.8";
    const matches = detectSensitiveInText(line);

    expect(matches.map((m) => ({ category: m.category, value: m.value }))).toEqual([
      { category: "email", value: "alice.dev+snap@company.io" },
      { category: "phone", value: "+1 (415) 555-0199" },
      { category: "ipv4", value: "192.168.1.42" },
      { category: "ipv4", value: "8.8.8.8" },
    ]);

    const phoneSamples = [
      "Call 415-555-0199 now",
      "Support: (415) 555-0199.",
      "CN mobile +86 138 0013 8000",
      "Direct 138-0013-8000",
      "手机号 13800138000",
    ];
    for (const sample of phoneSamples) {
      const phoneMatches = detectSensitiveInText(sample);
      expect(phoneMatches).toHaveLength(1);
      expect(phoneMatches[0]?.category).toBe("phone");
    }

    // 12-digit order/tracking IDs must not false-positive as Chinese mobile phones
    expect(detectSensitiveInText("订单号 138001380001")).toEqual([]);

    // Spaced assignments and JSON/YAML key-value secrets
    const jsSecret = detectSensitiveInText('const password = "Hunter2Secret!";');
    expect(jsSecret).toHaveLength(1);
    expect(jsSecret[0]?.value).toBe("Hunter2Secret!");
    expect('const password = "Hunter2Secret!";'.slice(jsSecret[0]!.start, jsSecret[0]!.end)).toBe(
      "Hunter2Secret!",
    );

    const jsonSample = ['"api_key"', '"my_secret_value_123"'].join(": ");
    const jsonSecret = detectSensitiveInText(jsonSample);
    expect(jsonSecret).toHaveLength(1);
    expect(jsonSecret[0]?.value).toBe("my_secret_value_123");
    expect(jsonSample.slice(jsonSecret[0]!.start, jsonSecret[0]!.end)).toBe("my_secret_value_123");

    // Sentence-ending period after email should not break detection
    const sentenceEmail = detectSensitiveInText("Send reports to security@example.com.");
    expect(sentenceEmail).toHaveLength(1);
    expect(sentenceEmail[0]?.value).toBe("security@example.com");
  });

  test("produces zero false positives on clean normal source code and logs", () => {
    const cleanLines = [
      'import type { Rect } from "@snap/core";',
      "export function createSnapDocument(id: string, width = 1440): number {",
      '  const version = "1.2.3";',
      '  const prefixedVersion = "v1.2.3.4";',
      '  const invalidIp = "256.10.0.1";',
      '  const createdAt = "2026-12-14T13:41:21Z";',
      "  const unixTimestamp = 1700000000;",
      "  const millisTimestamp = 1700000000123;",
      '  const uuid = "550e8400-e29b-41d4-a716-446655440000";',
      '  const retinaAsset = "assets/toolbar-icon@2x.png";',
      '  const headerDoc = "Use Bearer authentication for API routes";',
      "  const PASSWORD_MIN_LENGTH = 12;",
      "  const token = getToken();",
      "  if (token === expectedToken) return width;",
      "  const color = rgba(17, 17, 19, 0.62);",
      '  const envTemplate = "API_KEY=${OPENAI_KEY}";',
      "  const flag = PASSWORD=true;",
      "  return width - 200 - 3000;",
      "}",
    ];

    for (const line of cleanLines) {
      expect(detectSensitiveInText(line)).toEqual([]);
    }
  });

  test("findSensitiveRectsInOcrLines projects character slices with 2px padding and clamps to image bounds", () => {
    const emailLine = "Contact: alice@example.com"; // length 26; email is [9, 26)
    const edgeIpLine = "10.0.0.1"; // full line match at top-left edge
    const multiMatchLine = "bob@acme.io 10.0.0.2";

    const results = findSensitiveRectsInOcrLines(
      [
        {
          text: emailLine,
          box: { x: 0.1, y: 0.2, width: 0.52, height: 0.04 },
        },
        {
          text: edgeIpLine,
          box: { x: 0, y: 0, width: 0.1, height: 0.04 },
        },
        {
          text: multiMatchLine,
          box: { x: 0.5, y: 0.96, width: 0.5, height: 0.04 },
        },
      ],
      1000,
      500,
    );

    expect(results).toHaveLength(4);

    // Line 0: rawX = (0.1 + 0.52 * (9/26)) * 1000 = 280, rawW = (0.52 * (17/26)) * 1000 = 340
    // rawY = 100, rawH = 20 -> with 2px padding: { x: 278, y: 98, width: 344, height: 24 }
    expect(results[0]).toEqual({
      id: "privacy-0-0-email",
      category: "email",
      label: "Email Address",
      matchedText: "alice@example.com",
      rect: { x: 278, y: 98, width: 344, height: 24 },
    });

    // Line 1: flush at (0, 0) -> padded (-2, -2, 104, 24) clamped to (0, 0, 102, 22)
    expect(results[1]).toEqual({
      id: "privacy-1-0-ipv4",
      category: "ipv4",
      label: "IPv4 Address",
      matchedText: "10.0.0.1",
      rect: { x: 0, y: 0, width: 102, height: 22 },
    });

    // Line 2: flush at bottom-right edge (right=1000, bottom=500) -> clamped strictly within bounds
    const emailCandidate = results[2];
    const ipCandidate = results[3];
    expect(emailCandidate?.category).toBe("email");
    expect(ipCandidate?.category).toBe("ipv4");
    expect((ipCandidate?.rect.x ?? 0) + (ipCandidate?.rect.width ?? 0)).toBeLessThanOrEqual(1000);
    expect((ipCandidate?.rect.y ?? 0) + (ipCandidate?.rect.height ?? 0)).toBeLessThanOrEqual(500);
    expect(emailCandidate?.rect.x ?? 0).toBeLessThan(ipCandidate?.rect.x ?? 0);

    // Mixed CJK + ASCII lines weight wide glyphs ~2x so trailing digits stay inside the redaction box
    const mixedLine = "客服电话联系手机号：138-0013-8000 (工作日 9:00-18:00)";
    const mixedResults = findSensitiveRectsInOcrLines(
      [{ text: mixedLine, box: { x: 0, y: 0, width: 1, height: 0.05 } }],
      1000,
      1000,
    );
    expect(mixedResults).toHaveLength(1);
    const mixedRect = mixedResults[0]!.rect;
    expect(mixedRect.x).toBeGreaterThanOrEqual(370);
    expect(mixedRect.x + mixedRect.width).toBeGreaterThanOrEqual(620);

    // Invalid image dimensions return empty
    expect(
      findSensitiveRectsInOcrLines(
        [{ text: edgeIpLine, box: { x: 0, y: 0, width: 1, height: 1 } }],
        0,
        500,
      ),
    ).toEqual([]);
  });

  test("computeCutoutLayout merges strips, preserves minimum extent, and maps coordinates bidirectionally", () => {
    let doc = makeDoc("cutout-doc");
    doc = addCutoutStrip(doc, {
      id: "c-1",
      axis: "horizontal",
      start: 200,
      end: 350,
      seamStyle: "torn",
    });
    doc = addCutoutStrip(doc, {
      id: "c-2",
      axis: "horizontal",
      start: 320,
      end: 500,
      seamStyle: "line",
    });
    doc = addCutoutStrip(doc, {
      id: "c-3",
      axis: "vertical",
      start: 400,
      end: 600,
      seamStyle: "clean",
    });

    const layout = computeCutoutLayout({ x: 0, y: 0, width: 1000, height: 900 }, doc.cutouts);
    expect(layout.effectiveWidth).toBe(800);
    expect(layout.effectiveHeight).toBe(600);
    expect(layout.seamsY).toEqual([{ position: 200, style: "line" }]);
    expect(layout.seamsX).toEqual([{ position: 400, style: "clean" }]);

    // Source -> Cutout -> Source round-trips outside cut bands
    expect(mapSourceCoordToCutout(150, layout.slicesY)).toBe(150);
    expect(mapSourceCoordToCutout(650, layout.slicesY)).toBe(350);
    expect(mapSourceCoordToCutout(300, layout.slicesY)).toBe(200); // snapped inside band
    expect(mapCutoutCoordToSource(350, layout.slicesY)).toBe(650);

    // Extreme cutout never collapses below 16px remaining
    const clamped = computeCutoutLayout({ x: 0, y: 0, width: 200, height: 200 }, [
      { id: "huge", axis: "horizontal", start: 0, end: 200, seamStyle: "clean" },
    ]);
    expect(clamped.effectiveHeight).toBe(16);

    doc = removeCutoutStrip(doc, "c-3");
    expect(doc.cutouts).toHaveLength(2);
    doc = clearCutoutStrips(doc);
    expect(doc.cutouts).toBeUndefined();
  });
});
