import {
  getInkSpec,
  sourceNormToStage,
  sourcePixelToStage,
  type CalloutAnnotationNode,
  type EvaluatedVideoFrame,
  type Point,
  type Rect,
  type VideoEffectBlock,
  type VideoGlobalEffects,
} from "@snap/core";

const SANS_FONT_STACK =
  '"Geist Variable", -apple-system, BlinkMacSystemFont, "PingFang SC", "Helvetica Neue", sans-serif';
const MONO_FONT_STACK =
  '"JetBrains Mono Variable", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace';

function clamp(v: number, min: number, max: number): number {
  if (!Number.isFinite(v)) return min;
  if (max < min) return min;
  return Math.min(Math.max(v, min), max);
}

function addRoundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
): void {
  const w = Math.max(0, width);
  const h = Math.max(0, height);
  const r = Math.min(Math.max(0, radius), w / 2, h / 2);

  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  if (r > 0) ctx.arcTo(x + w, y, x + w, y + r, r);
  ctx.lineTo(x + w, y + h - r);
  if (r > 0) ctx.arcTo(x + w, y + h, x + w - r, y + h, r);
  ctx.lineTo(x + r, y + h);
  if (r > 0) ctx.arcTo(x, y + h, x, y + h - r, r);
  ctx.lineTo(x, y + r);
  if (r > 0) ctx.arcTo(x, y, x + r, y, r);
  ctx.closePath();
}

function traceRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
): void {
  ctx.beginPath();
  addRoundedRectPath(ctx, x, y, width, height, radius);
}

function drawCalloutAnnotation(
  ctx: CanvasRenderingContext2D,
  ann: CalloutAnnotationNode,
  frame: EvaluatedVideoFrame,
  stageScale: number,
): void {
  const ink = getInkSpec(ann.ink);
  const lineW = Math.max(1.5, ann.strokeWidth * stageScale);
  const mapPt = (pt: Point): Point => sourcePixelToStage(pt.x, pt.y, frame.stage, frame.camera);

  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  switch (ann.type) {
    case "rect": {
      const tl = mapPt({ x: ann.rect.x, y: ann.rect.y });
      const br = mapPt({ x: ann.rect.x + ann.rect.width, y: ann.rect.y + ann.rect.height });
      const w = Math.max(1, br.x - tl.x);
      const h = Math.max(1, br.y - tl.y);
      const r = Math.min(ann.radius * stageScale, w / 2, h / 2);
      traceRoundedRect(ctx, tl.x, tl.y, w, h, r);
      if (ann.fillOpacity > 0.005) {
        ctx.save();
        ctx.globalAlpha *= ann.fillOpacity;
        ctx.fillStyle = ink.hex;
        ctx.fill();
        ctx.restore();
      }
      if (ann.halo) {
        ctx.strokeStyle = ink.halo;
        ctx.lineWidth = lineW + 2.5;
        ctx.stroke();
      }
      ctx.strokeStyle = ink.hex;
      ctx.lineWidth = lineW;
      ctx.stroke();
      break;
    }

    case "ellipse": {
      const tl = mapPt({ x: ann.rect.x, y: ann.rect.y });
      const br = mapPt({ x: ann.rect.x + ann.rect.width, y: ann.rect.y + ann.rect.height });
      const rx = Math.max(1, (br.x - tl.x) / 2);
      const ry = Math.max(1, (br.y - tl.y) / 2);
      const cx = tl.x + rx;
      const cy = tl.y + ry;
      ctx.beginPath();
      ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
      if (ann.halo) {
        ctx.strokeStyle = ink.halo;
        ctx.lineWidth = lineW + 2.5;
        ctx.stroke();
      }
      ctx.strokeStyle = ink.hex;
      ctx.lineWidth = lineW;
      ctx.stroke();
      break;
    }

    case "line":
    case "arrow": {
      const p0 = mapPt(ann.start);
      const p1 = mapPt(ann.end);
      const tracePath = () => {
        ctx.beginPath();
        ctx.moveTo(p0.x, p0.y);
        ctx.lineTo(p1.x, p1.y);
        if (ann.type === "arrow") {
          const angle = Math.atan2(p1.y - p0.y, p1.x - p0.x);
          const headLen = Math.max(10, lineW * 4);
          const wing = Math.PI / 6;
          ctx.moveTo(
            p1.x - headLen * Math.cos(angle - wing),
            p1.y - headLen * Math.sin(angle - wing),
          );
          ctx.lineTo(p1.x, p1.y);
          ctx.lineTo(
            p1.x - headLen * Math.cos(angle + wing),
            p1.y - headLen * Math.sin(angle + wing),
          );
        }
      };
      if (ann.halo) {
        tracePath();
        ctx.strokeStyle = ink.halo;
        ctx.lineWidth = lineW + 2.5;
        ctx.stroke();
      }
      tracePath();
      ctx.strokeStyle = ink.hex;
      ctx.lineWidth = lineW;
      ctx.stroke();
      break;
    }

    case "freehand": {
      if (ann.points.length < 2) break;
      const traceStroke = () => {
        ctx.beginPath();
        const first = mapPt(ann.points[0]!);
        ctx.moveTo(first.x, first.y);
        for (let i = 1; i < ann.points.length; i += 1) {
          const p = mapPt(ann.points[i]!);
          ctx.lineTo(p.x, p.y);
        }
      };
      const strokeW = ann.highlighter ? lineW * 3.5 : lineW;
      if (ann.halo && !ann.highlighter) {
        traceStroke();
        ctx.strokeStyle = ink.halo;
        ctx.lineWidth = strokeW + 2.5;
        ctx.stroke();
      }
      ctx.save();
      if (ann.highlighter) {
        ctx.globalAlpha *= 0.36;
      }
      traceStroke();
      ctx.strokeStyle = ink.hex;
      ctx.lineWidth = strokeW;
      ctx.stroke();
      ctx.restore();
      break;
    }

    case "step": {
      const c = mapPt(ann.position);
      const r = 13 * stageScale;
      if (ann.halo) {
        ctx.beginPath();
        ctx.arc(c.x, c.y, r + 2, 0, Math.PI * 2);
        ctx.fillStyle = ink.halo;
        ctx.fill();
      }
      ctx.beginPath();
      ctx.arc(c.x, c.y, r, 0, Math.PI * 2);
      ctx.fillStyle = ink.hex;
      ctx.fill();

      ctx.fillStyle = ink.fg;
      ctx.font = `700 ${Math.max(10, Math.round(13 * stageScale))}px ${SANS_FONT_STACK}`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(String(ann.stepNumber), c.x, c.y + 0.5);
      break;
    }

    case "text": {
      if (!ann.text) break;
      const pt = mapPt(ann.position);
      const fontSize = Math.max(11, Math.round(ann.fontSize * stageScale));
      const fontStack = ann.fontFamily === "mono" ? MONO_FONT_STACK : SANS_FONT_STACK;
      ctx.font = `600 ${fontSize}px ${fontStack}`;
      ctx.textAlign = "left";
      ctx.textBaseline = "top";
      const metrics = ctx.measureText(ann.text);
      const textW = Math.max(8, metrics.width);
      const textH = fontSize * 1.25;
      const padX = 8 * stageScale;
      const padY = 4 * stageScale;

      if (ann.withPill) {
        traceRoundedRect(ctx, pt.x, pt.y, textW + padX * 2, textH + padY * 2, 6);
        ctx.fillStyle = ink.hex;
        ctx.fill();
        ctx.fillStyle = ink.fg;
        ctx.fillText(ann.text, pt.x + padX, pt.y + padY + fontSize * 0.08);
      } else {
        if (ann.halo) {
          ctx.lineWidth = 3;
          ctx.strokeStyle = ink.halo;
          ctx.strokeText(ann.text, pt.x, pt.y);
        }
        ctx.fillStyle = ink.hex;
        ctx.fillText(ann.text, pt.x, pt.y);
      }
      break;
    }
  }
}

function drawVectorCursor(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  shape: "arrow" | "ibeam" | "pointer",
  scale: number,
  alpha: number,
): void {
  ctx.save();
  ctx.globalAlpha *= alpha;
  ctx.translate(x, y);
  ctx.scale(scale, scale);
  ctx.shadowColor = "rgba(0, 0, 0, 0.42)";
  ctx.shadowBlur = 3;
  ctx.shadowOffsetX = 0;
  ctx.shadowOffsetY = 1.5;

  if (shape === "ibeam") {
    const drawIbeam = () => {
      ctx.beginPath();
      ctx.moveTo(-4, -9);
      ctx.lineTo(4, -9);
      ctx.moveTo(0, -9);
      ctx.lineTo(0, 9);
      ctx.moveTo(-4, 9);
      ctx.lineTo(4, 9);
    };
    ctx.lineCap = "round";
    drawIbeam();
    ctx.strokeStyle = "#ffffff";
    ctx.lineWidth = 3.4;
    ctx.stroke();
    drawIbeam();
    ctx.strokeStyle = "#0d0d10";
    ctx.lineWidth = 1.6;
    ctx.stroke();
  } else if (shape === "pointer") {
    ctx.beginPath();
    ctx.arc(0, 0, 6.5, 0, Math.PI * 2);
    ctx.fillStyle = "rgba(15, 15, 20, 0.92)";
    ctx.fill();
    ctx.strokeStyle = "#ffffff";
    ctx.lineWidth = 1.8;
    ctx.stroke();
  } else {
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.lineTo(0, 18.2);
    ctx.lineTo(4.4, 14.2);
    ctx.lineTo(7.7, 20.6);
    ctx.lineTo(10.3, 19.3);
    ctx.lineTo(7.1, 12.9);
    ctx.lineTo(13.0, 12.5);
    ctx.closePath();
    ctx.lineJoin = "round";
    ctx.fillStyle = "#0d0d10";
    ctx.fill();
    ctx.strokeStyle = "#ffffff";
    ctx.lineWidth = 1.6;
    ctx.stroke();
  }

  ctx.restore();
}

export interface VideoCanvasRenderOptions {
  readonly source: HTMLVideoElement | HTMLImageElement | null;
  readonly frame: EvaluatedVideoFrame;
  readonly globalEffects: VideoGlobalEffects;
  readonly selectedEffect?: VideoEffectBlock | null;
  readonly draftNormRect?: Rect | null;
  readonly draftKind?: "redact" | "spotlight" | "callout-rect" | "callout-arrow" | null;
  readonly draftArrow?: { readonly start: Point; readonly end: Point } | null;
}

export class VideoCanvasStageRenderer {
  private mosaicCanvas: HTMLCanvasElement | null = null;
  private mosaicCtx: CanvasRenderingContext2D | null = null;

  private ensureMosaicScratch(cols: number, rows: number): CanvasRenderingContext2D | null {
    if (typeof document === "undefined") return null;
    if (!this.mosaicCanvas) {
      this.mosaicCanvas = document.createElement("canvas");
      this.mosaicCtx = this.mosaicCanvas.getContext("2d");
    }
    if (this.mosaicCanvas.width !== cols || this.mosaicCanvas.height !== rows) {
      this.mosaicCanvas.width = cols;
      this.mosaicCanvas.height = rows;
    }
    return this.mosaicCtx;
  }

  render(canvas: HTMLCanvasElement, options: VideoCanvasRenderOptions): void {
    const { source, frame, globalEffects, selectedEffect, draftNormRect, draftKind, draftArrow } =
      options;
    const { stage, camera } = frame;

    if (canvas.width !== stage.stageWidth || canvas.height !== stage.stageHeight) {
      canvas.width = stage.stageWidth;
      canvas.height = stage.stageHeight;
    }

    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    // Layer 1: Stage Backdrop
    const bg =
      globalEffects.backdrop.preset === "none" ||
      globalEffects.backdrop.background === "transparent"
        ? "#0a0a0c"
        : globalEffects.backdrop.background;
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, stage.stageWidth, stage.stageHeight);

    const vr = stage.videoFrameRect;
    const innerR = Math.min(stage.innerRadius, vr.width / 2, vr.height / 2);

    if (globalEffects.backdrop.preset !== "none" && globalEffects.backdrop.shadow) {
      ctx.save();
      ctx.shadowColor = "rgba(0, 0, 0, 0.42)";
      ctx.shadowBlur = Math.max(12, stage.padding * 0.75);
      ctx.shadowOffsetX = 0;
      ctx.shadowOffsetY = Math.max(4, stage.padding * 0.25);
      traceRoundedRect(ctx, vr.x, vr.y, vr.width, vr.height, innerR);
      ctx.fillStyle = "#0e0e11";
      ctx.fill();
      ctx.restore();
    }

    // Clip layers 2..6 strictly to inner rounded video frame
    ctx.save();
    traceRoundedRect(ctx, vr.x, vr.y, vr.width, vr.height, innerR);
    ctx.clip();

    // Measure live video/poster source dimensions
    let mediaW = 0;
    let mediaH = 0;
    let mediaReady = false;
    if (source instanceof HTMLVideoElement) {
      mediaW = source.videoWidth;
      mediaH = source.videoHeight;
      mediaReady = source.readyState >= 2 && mediaW > 0 && mediaH > 0;
    } else if (source instanceof HTMLImageElement) {
      mediaW = source.naturalWidth || source.width;
      mediaH = source.naturalHeight || source.height;
      mediaReady = source.complete && mediaW > 0 && mediaH > 0;
    }

    // Layer 2: Decoded video frame cropped & scaled by camera zoom
    if (source && mediaReady) {
      const sx = camera.cropRect.x * mediaW;
      const sy = camera.cropRect.y * mediaH;
      const sw = Math.max(1, camera.cropRect.width * mediaW);
      const sh = Math.max(1, camera.cropRect.height * mediaH);
      ctx.save();
      if (frame.clipFadeAlpha < 0.999) {
        ctx.globalAlpha = frame.clipFadeAlpha;
      }
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(source, sx, sy, sw, sh, vr.x, vr.y, vr.width, vr.height);
      ctx.restore();
    } else {
      ctx.fillStyle = "#111114";
      ctx.fillRect(vr.x, vr.y, vr.width, vr.height);
    }

    // Layer 3: Privacy Redactions (rigidly bound to source video space through camera zoom)
    for (const item of frame.redacts) {
      const r = item.block.rect;
      const tl = sourceNormToStage(r.x, r.y, stage, camera);
      const br = sourceNormToStage(r.x + r.width, r.y + r.height, stage, camera);
      const dx = tl.x;
      const dy = tl.y;
      const dw = Math.max(1, br.x - tl.x);
      const dh = Math.max(1, br.y - tl.y);

      if (item.block.mode === "solid" || !source || !mediaReady) {
        ctx.save();
        ctx.fillStyle = "#171717";
        ctx.fillRect(dx, dy, dw, dh);
        ctx.restore();
        continue;
      }

      const srcX = r.x * mediaW;
      const srcY = r.y * mediaH;
      const srcW = Math.max(1, r.width * mediaW);
      const srcH = Math.max(1, r.height * mediaH);

      if (item.block.mode === "mosaic") {
        const resScale = Math.max(0.5, mediaW / 1280);
        const blockPx = Math.max(4, item.block.intensity * resScale);
        const cols = Math.max(1, Math.min(256, Math.round(srcW / blockPx)));
        const rows = Math.max(1, Math.min(256, Math.round(srcH / blockPx)));
        const scratch = this.ensureMosaicScratch(cols, rows);
        if (scratch && this.mosaicCanvas) {
          scratch.clearRect(0, 0, cols, rows);
          scratch.imageSmoothingEnabled = true;
          scratch.drawImage(source, srcX, srcY, srcW, srcH, 0, 0, cols, rows);
          ctx.save();
          ctx.beginPath();
          ctx.rect(dx, dy, dw, dh);
          ctx.clip();
          ctx.imageSmoothingEnabled = false;
          ctx.drawImage(this.mosaicCanvas, 0, 0, cols, rows, dx, dy, dw, dh);
          ctx.restore();
        }
      } else {
        const resScale = Math.max(0.5, vr.width / 1280);
        const blurPx = Math.max(4, Math.round(item.block.intensity * resScale * camera.scale));
        ctx.save();
        ctx.beginPath();
        ctx.rect(dx, dy, dw, dh);
        ctx.clip();
        ctx.filter = `blur(${blurPx}px)`;
        const sx = camera.cropRect.x * mediaW;
        const sy = camera.cropRect.y * mediaH;
        const sw = Math.max(1, camera.cropRect.width * mediaW);
        const sh = Math.max(1, camera.cropRect.height * mediaH);
        ctx.drawImage(source, sx, sy, sw, sh, vr.x, vr.y, vr.width, vr.height);
        ctx.filter = "none";
        ctx.restore();
      }
    }

    // Layer 4: Spotlights (evenodd cutout)
    if (frame.spotlights.length > 0) {
      let maxDim = 0;
      ctx.save();
      ctx.beginPath();
      ctx.rect(vr.x, vr.y, vr.width, vr.height);
      for (const item of frame.spotlights) {
        const dim = clamp(item.block.dimOpacity, 0.1, 0.92) * item.opacity;
        if (dim > maxDim) maxDim = dim;
        const r = item.block.rect;
        const tl = sourceNormToStage(r.x, r.y, stage, camera);
        const br = sourceNormToStage(r.x + r.width, r.y + r.height, stage, camera);
        addRoundedRectPath(
          ctx,
          tl.x,
          tl.y,
          Math.max(1, br.x - tl.x),
          Math.max(1, br.y - tl.y),
          item.block.radius,
        );
      }
      if (maxDim > 0.005) {
        ctx.fillStyle = `rgba(0, 0, 0, ${maxDim.toFixed(3)})`;
        ctx.fill("evenodd");
      }
      ctx.restore();
    }

    // Layer 5: Vector Callouts
    const stageScale =
      vr.width / Math.max(1, stage.sourceWidth * Math.max(1e-4, camera.cropRect.width));
    for (const item of frame.callouts) {
      ctx.save();
      ctx.globalAlpha = item.opacity;
      drawCalloutAnnotation(ctx, item.block.annotation, frame, stageScale);
      ctx.restore();
    }

    // Layer 6: Click Ripples & High-DPI Vector Cursor
    if (frame.cursor.visible) {
      const unit = clamp(vr.width / 1280, 0.75, 2.4);
      for (const ripple of frame.cursor.ripples) {
        const pt = sourceNormToStage(ripple.x, ripple.y, stage, camera);
        const ease = 1 - (1 - ripple.progress) ** 3;
        const alpha = Math.max(0, 0.85 * (1 - ripple.progress));
        const radius = (6 + 26 * ease) * unit;
        const isRight = ripple.button === "right";
        ctx.save();
        if (globalEffects.cursor.clickRipple === "pulse") {
          ctx.beginPath();
          ctx.arc(pt.x, pt.y, radius, 0, Math.PI * 2);
          ctx.fillStyle = isRight
            ? `rgba(245, 158, 11, ${(alpha * 0.28).toFixed(3)})`
            : `rgba(250, 250, 255, ${(alpha * 0.28).toFixed(3)})`;
          ctx.fill();
        }
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, radius, 0, Math.PI * 2);
        ctx.strokeStyle = isRight
          ? `rgba(245, 158, 11, ${alpha.toFixed(3)})`
          : `rgba(255, 255, 255, ${alpha.toFixed(3)})`;
        ctx.lineWidth = 2.2 * unit;
        ctx.stroke();
        ctx.restore();
      }

      if (frame.cursor.alpha > 0.005) {
        const pt = sourceNormToStage(frame.cursor.x, frame.cursor.y, stage, camera);
        drawVectorCursor(
          ctx,
          pt.x,
          pt.y,
          frame.cursor.shape,
          frame.cursor.scale * unit,
          frame.cursor.alpha,
        );
      }
    }

    // Layer 7: Keystroke Overlay Pills (matches Swift VideoEffectsCompositor parity)
    if (frame.keystrokes && frame.keystrokes.length > 0) {
      const unit = clamp(vr.width / 1280, 0.75, 2.0);
      const fontSize = Math.round(14 * unit);
      const padX = 11 * unit;
      const pillH = 28 * unit;
      const gap = 7 * unit;
      const margin = 18 * unit;
      ctx.save();
      ctx.font = `700 ${fontSize}px ${MONO_FONT_STACK}`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      const widths = frame.keystrokes.map((k) =>
        Math.max(pillH, ctx.measureText(k.label).width + padX * 2),
      );
      const totalW =
        widths.reduce((sum, w) => sum + w, 0) + gap * Math.max(0, frame.keystrokes.length - 1);
      const pos = globalEffects.keystrokes?.position ?? "bottom-center";
      let curX =
        pos === "bottom-left"
          ? vr.x + margin
          : pos === "bottom-right"
            ? vr.x + vr.width - margin - totalW
            : vr.x + (vr.width - totalW) / 2;
      const pillY = vr.y + vr.height - margin - pillH;

      for (let i = 0; i < frame.keystrokes.length; i += 1) {
        const ks = frame.keystrokes[i]!;
        const pillW = widths[i] ?? pillH;
        ctx.save();
        ctx.globalAlpha = clamp(ks.alpha, 0, 1);
        traceRoundedRect(ctx, curX, pillY, pillW, pillH, 7.5 * unit);
        ctx.fillStyle = "rgba(15, 15, 18, 0.88)";
        ctx.fill();
        ctx.strokeStyle = "rgba(255, 255, 255, 0.22)";
        ctx.lineWidth = 1 * unit;
        ctx.stroke();
        ctx.fillStyle = "rgba(250, 250, 252, 1)";
        ctx.fillText(ks.label, curX + pillW / 2, pillY + pillH / 2 + 0.5);
        ctx.restore();
        curX += pillW + gap;
      }
      ctx.restore();
    }

    // Editor-only interactive selection overlay (never exported)
    if (selectedEffect && frame.clip && selectedEffect.clipId === frame.clip.id) {
      const isInTime =
        frame.sourceTimeMs >= selectedEffect.sourceStartMs &&
        frame.sourceTimeMs <= selectedEffect.sourceEndMs;
      if (isInTime) {
        const uiUnit = clamp(vr.width / 1280, 0.8, 2.0);
        if (selectedEffect.kind === "zoom") {
          const pt = sourceNormToStage(
            selectedEffect.anchor.x,
            selectedEffect.anchor.y,
            stage,
            camera,
          );
          const arm = 12 * uiUnit;
          ctx.save();
          ctx.strokeStyle = "rgba(255,255,255,0.92)";
          ctx.lineWidth = 2 * uiUnit;
          ctx.beginPath();
          ctx.arc(pt.x, pt.y, 8 * uiUnit, 0, Math.PI * 2);
          ctx.moveTo(pt.x - arm, pt.y);
          ctx.lineTo(pt.x + arm, pt.y);
          ctx.moveTo(pt.x, pt.y - arm);
          ctx.lineTo(pt.x, pt.y + arm);
          ctx.stroke();
          ctx.restore();
        } else if (selectedEffect.kind === "redact" || selectedEffect.kind === "spotlight") {
          const tl = sourceNormToStage(selectedEffect.rect.x, selectedEffect.rect.y, stage, camera);
          const br = sourceNormToStage(
            selectedEffect.rect.x + selectedEffect.rect.width,
            selectedEffect.rect.y + selectedEffect.rect.height,
            stage,
            camera,
          );
          const w = br.x - tl.x;
          const h = br.y - tl.y;
          ctx.save();
          ctx.strokeStyle =
            selectedEffect.kind === "redact" ? "rgba(245, 158, 11, 0.95)" : "rgba(255,255,255,0.9)";
          ctx.lineWidth = 2 * uiUnit;
          ctx.setLineDash([6 * uiUnit, 4 * uiUnit]);
          ctx.strokeRect(tl.x, tl.y, w, h);
          ctx.setLineDash([]);
          const hs = 5 * uiUnit;
          ctx.fillStyle = "#ffffff";
          for (const [cx, cy] of [
            [tl.x, tl.y],
            [br.x, tl.y],
            [tl.x, br.y],
            [br.x, br.y],
          ] as const) {
            ctx.fillRect(cx - hs / 2, cy - hs / 2, hs, hs);
          }
          ctx.restore();
        } else if (selectedEffect.kind === "callout") {
          const ann = selectedEffect.annotation;
          const evaluatedOpacity =
            frame.callouts.find((c) => c.block.id === selectedEffect.id)?.opacity ?? 0;

          // If a legacy/faded callout is paused on its fade boundary (opacity ~0), render a subtle editor-only ghost
          if (selectedEffect.enabled && evaluatedOpacity < 0.25) {
            ctx.save();
            ctx.globalAlpha = 0.45;
            drawCalloutAnnotation(ctx, ann, frame, stageScale);
            ctx.restore();
          }

          const mapPt = (pt: Point): Point => sourcePixelToStage(pt.x, pt.y, stage, camera);
          ctx.save();
          if (ann.type === "arrow" || ann.type === "line") {
            const p0 = mapPt(ann.start);
            const p1 = mapPt(ann.end);
            const handleR = 5.5 * uiUnit;
            for (const pt of [p0, p1] as const) {
              ctx.beginPath();
              ctx.arc(pt.x, pt.y, handleR, 0, Math.PI * 2);
              ctx.fillStyle = "#ffffff";
              ctx.fill();
              ctx.lineWidth = 2 * uiUnit;
              ctx.strokeStyle = "#18181b";
              ctx.stroke();
            }
          } else if (ann.type === "rect" || ann.type === "ellipse") {
            const tl = mapPt({ x: ann.rect.x, y: ann.rect.y });
            const br = mapPt({
              x: ann.rect.x + ann.rect.width,
              y: ann.rect.y + ann.rect.height,
            });
            const pad = 4 * uiUnit;
            const bx = tl.x - pad;
            const by = tl.y - pad;
            const bw = Math.max(1, br.x - tl.x) + pad * 2;
            const bh = Math.max(1, br.y - tl.y) + pad * 2;
            ctx.strokeStyle = "rgba(255,255,255,0.92)";
            ctx.lineWidth = 1.6 * uiUnit;
            ctx.setLineDash([5 * uiUnit, 3.5 * uiUnit]);
            ctx.strokeRect(bx, by, bw, bh);
            ctx.setLineDash([]);
            const hs = 6 * uiUnit;
            for (const [cx, cy] of [
              [tl.x, tl.y],
              [br.x, tl.y],
              [tl.x, br.y],
              [br.x, br.y],
            ] as const) {
              ctx.fillStyle = "#ffffff";
              ctx.fillRect(cx - hs / 2, cy - hs / 2, hs, hs);
              ctx.strokeStyle = "#18181b";
              ctx.lineWidth = 1.2 * uiUnit;
              ctx.strokeRect(cx - hs / 2, cy - hs / 2, hs, hs);
            }
          } else if (ann.type === "step") {
            const c = mapPt(ann.position);
            const r = 13 * stageScale + 5 * uiUnit;
            ctx.strokeStyle = "rgba(255,255,255,0.92)";
            ctx.lineWidth = 1.6 * uiUnit;
            ctx.setLineDash([4 * uiUnit, 3 * uiUnit]);
            ctx.beginPath();
            ctx.arc(c.x, c.y, r, 0, Math.PI * 2);
            ctx.stroke();
            ctx.setLineDash([]);
          } else if (ann.type === "text") {
            const pt = mapPt(ann.position);
            const fontSize = Math.max(11, Math.round(ann.fontSize * stageScale));
            const fontStack = ann.fontFamily === "mono" ? MONO_FONT_STACK : SANS_FONT_STACK;
            ctx.font = `600 ${fontSize}px ${fontStack}`;
            const measuredW = Math.max(24 * stageScale, ctx.measureText(ann.text || " ").width);
            const textH = fontSize * 1.25;
            const padX = ann.withPill ? 8 * stageScale : 0;
            const padY = ann.withPill ? 4 * stageScale : 0;
            const boxW = measuredW + padX * 2;
            const boxH = textH + padY * 2;
            const outlinePad = 4 * uiUnit;
            const bx = pt.x - outlinePad;
            const by = pt.y - outlinePad;
            const bw = boxW + outlinePad * 2;
            const bh = boxH + outlinePad * 2;
            ctx.strokeStyle = "rgba(24,24,27,0.75)";
            ctx.lineWidth = 3 * uiUnit;
            ctx.setLineDash([5 * uiUnit, 3.5 * uiUnit]);
            ctx.strokeRect(bx, by, bw, bh);
            ctx.strokeStyle = "rgba(255,255,255,0.95)";
            ctx.lineWidth = 1.5 * uiUnit;
            ctx.strokeRect(bx, by, bw, bh);
            ctx.setLineDash([]);
          }
          ctx.restore();
        }
      }
    }

    // Active drag-draw draft preview on canvas
    if (draftNormRect && draftKind) {
      const tl = sourceNormToStage(draftNormRect.x, draftNormRect.y, stage, camera);
      const br = sourceNormToStage(
        draftNormRect.x + draftNormRect.width,
        draftNormRect.y + draftNormRect.height,
        stage,
        camera,
      );
      ctx.save();
      ctx.strokeStyle =
        draftKind === "redact"
          ? "rgba(245, 158, 11, 0.95)"
          : draftKind === "spotlight"
            ? "rgba(255, 255, 255, 0.95)"
            : "rgba(229, 72, 77, 0.95)";
      ctx.fillStyle =
        draftKind === "redact"
          ? "rgba(245, 158, 11, 0.16)"
          : draftKind === "spotlight"
            ? "rgba(255, 255, 255, 0.12)"
            : "rgba(229, 72, 77, 0.12)";
      ctx.lineWidth = 2;
      ctx.setLineDash([6, 4]);
      ctx.fillRect(tl.x, tl.y, br.x - tl.x, br.y - tl.y);
      ctx.strokeRect(tl.x, tl.y, br.x - tl.x, br.y - tl.y);
      ctx.restore();
    }

    if (draftArrow) {
      const p0 = sourceNormToStage(draftArrow.start.x, draftArrow.start.y, stage, camera);
      const p1 = sourceNormToStage(draftArrow.end.x, draftArrow.end.y, stage, camera);
      ctx.save();
      ctx.strokeStyle = "#e5484d";
      ctx.lineWidth = 3;
      ctx.lineCap = "round";
      ctx.beginPath();
      ctx.moveTo(p0.x, p0.y);
      ctx.lineTo(p1.x, p1.y);
      ctx.stroke();
      ctx.restore();
    }

    ctx.restore();
  }
}
