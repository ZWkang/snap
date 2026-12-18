import {
  getInkSpec,
  normalizeRect,
  type AnnotationNode,
  type InkTokenId,
  type Point,
  type Rect,
  type TextAnnotationNode,
} from "@snap/core";
import { cn } from "@snap/design";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { renderDocumentToCanvas } from "../studio/render-scene";
import { getTextTypographySpec } from "../studio/text-annotation-layout";
import {
  buildOverlayRenderDocument,
  type OverlayAnnotTool,
  type OverlayRedactStyle,
} from "./overlay-annotations";

interface InlineTextDraft {
  readonly id: string;
  readonly position: Point;
  readonly text: string;
}

export interface OverlayAnnotationLayerProps {
  readonly sessionId: string;
  readonly displayWidth: number;
  readonly displayHeight: number;
  readonly scaleFactor: number;
  readonly bitmap: ImageBitmap | null;
  readonly selection: Rect;
  readonly activeTool: OverlayAnnotTool;
  readonly activeInk: InkTokenId;
  readonly strokeWidth: number;
  readonly redactStyle: OverlayRedactStyle;
  readonly nodes: Readonly<Record<string, AnnotationNode>>;
  readonly nodeOrder: readonly string[];
  readonly nextStep: number;
  readonly onCommitNode: (node: AnnotationNode) => void;
  readonly onExitTool: () => void;
  readonly onEditingTextChange: (editing: boolean) => void;
}

function createNodeId(): string {
  return `ov-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

export function OverlayAnnotationLayer({
  sessionId,
  displayWidth,
  displayHeight,
  scaleFactor,
  bitmap,
  selection,
  activeTool,
  activeInk,
  strokeWidth,
  redactStyle,
  nodes,
  nodeOrder,
  nextStep,
  onCommitNode,
  onExitTool,
  onEditingTextChange,
}: OverlayAnnotationLayerProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const textInputRef = useRef<HTMLTextAreaElement | null>(null);
  const drawingPointerIdRef = useRef<number | null>(null);
  const startPointRef = useRef<Point | null>(null);
  const freehandPointsRef = useRef<Point[]>([]);
  const draftNodeRef = useRef<AnnotationNode | null>(null);

  const [draftNode, setDraftNode] = useState<AnnotationNode | null>(null);
  const [textDraft, setTextDraft] = useState<InlineTextDraft | null>(null);
  const textDraftRef = useRef<InlineTextDraft | null>(null);

  const updateTextDraft = useCallback((next: InlineTextDraft | null) => {
    textDraftRef.current = next;
    setTextDraft(next);
  }, []);

  const hasContent = nodeOrder.length > 0 || draftNode !== null;
  const isDrawingTool = activeTool !== "none";

  useEffect(() => {
    onEditingTextChange(textDraft !== null);
  }, [onEditingTextChange, textDraft]);

  // Clear stale draft whenever tool resets or session changes
  useEffect(() => {
    if (activeTool !== "text") {
      updateTextDraft(null);
    }
    draftNodeRef.current = null;
    setDraftNode(null);
    drawingPointerIdRef.current = null;
    startPointRef.current = null;
    freehandPointsRef.current = [];
  }, [activeTool, sessionId, updateTextDraft]);

  useEffect(() => {
    if (textDraft) {
      window.requestAnimationFrame(() => {
        textInputRef.current?.focus();
      });
    }
  }, [textDraft?.id]);

  // Render committed + live draft nodes using the shared Studio scene renderer (zero duplicated canvas math)
  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !bitmap || !hasContent) return;

    const physW = Math.max(1, Math.round(selection.width * scaleFactor));
    const physH = Math.max(1, Math.round(selection.height * scaleFactor));
    if (canvas.width !== physW || canvas.height !== physH) {
      canvas.width = physW;
      canvas.height = physH;
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const doc = buildOverlayRenderDocument({
      sessionId,
      displayWidth,
      displayHeight,
      scaleFactor,
      selection,
      nodes,
      nodeOrder,
      draftNode,
    });
    renderDocumentToCanvas(ctx, bitmap, doc, scaleFactor, { includeBackdrop: false });
  }, [
    bitmap,
    displayHeight,
    displayWidth,
    draftNode,
    hasContent,
    nodeOrder,
    nodes,
    scaleFactor,
    selection,
    sessionId,
  ]);

  const commitInlineText = useCallback(
    (explicitDraft?: InlineTextDraft | null) => {
      const draft = explicitDraft !== undefined ? explicitDraft : textDraftRef.current;
      if (!draft || textDraftRef.current?.id !== draft.id) return;
      updateTextDraft(null);
      const trimmed = draft.text.trim();
      if (!trimmed) return;
      const node: TextAnnotationNode = {
        id: draft.id,
        type: "text",
        ink: activeInk,
        strokeWidth,
        halo: true,
        position: draft.position,
        text: trimmed,
        fontSize: 16,
        fontFamily: "sans",
        withPill: true,
        background: activeInk === "chalk" ? "obsidian" : "none",
      };
      onCommitNode(node);
    },
    [activeInk, onCommitNode, strokeWidth, updateTextDraft],
  );

  const buildDraftForPoints = useCallback(
    (start: Point, end: Point): AnnotationNode | null => {
      const id = draftNodeRef.current?.id ?? createNodeId();
      if (activeTool === "rect") {
        const rect = normalizeRect(start, end);
        return {
          id,
          type: "rect",
          ink: activeInk,
          strokeWidth,
          halo: true,
          rect,
          radius: 6,
          fillOpacity: 0,
        };
      }
      if (activeTool === "ellipse") {
        const rect = normalizeRect(start, end);
        return {
          id,
          type: "ellipse",
          ink: activeInk,
          strokeWidth,
          halo: true,
          rect,
        };
      }
      if (activeTool === "arrow") {
        return {
          id,
          type: "arrow",
          ink: activeInk,
          strokeWidth,
          halo: true,
          start,
          end,
        };
      }
      if (activeTool === "redact") {
        const rect = normalizeRect(start, end);
        return {
          id,
          type: "redact",
          ink: "obsidian",
          strokeWidth,
          halo: false,
          rect,
          mode: redactStyle,
          blockSize: 12,
          source: "manual",
        };
      }
      return null;
    },
    [activeInk, activeTool, redactStyle, strokeWidth],
  );

  const toDisplayPoint = useCallback(
    (clientX: number, clientY: number): Point => ({
      x: Math.min(selection.x + selection.width, Math.max(selection.x, Math.round(clientX))),
      y: Math.min(selection.y + selection.height, Math.max(selection.y, Math.round(clientY))),
    }),
    [selection.height, selection.width, selection.x, selection.y],
  );

  const handlePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (!isDrawingTool) return;

      if (event.button === 2) {
        event.preventDefault();
        event.stopPropagation();
        if (textDraft) {
          setTextDraft(null);
          return;
        }
        draftNodeRef.current = null;
        setDraftNode(null);
        drawingPointerIdRef.current = null;
        onExitTool();
        return;
      }

      if (event.button !== 0) return;
      event.stopPropagation();

      const pt = toDisplayPoint(event.clientX, event.clientY);

      if (activeTool === "text") {
        if (textDraftRef.current) {
          commitInlineText(textDraftRef.current);
        }
        updateTextDraft({
          id: createNodeId(),
          position: pt,
          text: "",
        });
        return;
      }

      if (activeTool === "step") {
        onCommitNode({
          id: createNodeId(),
          type: "step",
          ink: activeInk,
          strokeWidth,
          halo: true,
          position: pt,
          stepNumber: nextStep,
        });
        return;
      }

      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {
        // Ignore capture failure on synthetic pointer events
      }
      drawingPointerIdRef.current = event.pointerId;
      startPointRef.current = pt;

      if (activeTool === "freehand") {
        freehandPointsRef.current = [pt];
        const nextDraft: AnnotationNode = {
          id: createNodeId(),
          type: "freehand",
          ink: activeInk,
          strokeWidth,
          halo: false,
          points: [pt],
          highlighter: false,
        };
        draftNodeRef.current = nextDraft;
        setDraftNode(nextDraft);
        return;
      }

      const initialDraft = buildDraftForPoints(pt, pt);
      draftNodeRef.current = initialDraft;
      setDraftNode(initialDraft);
    },
    [
      activeInk,
      activeTool,
      buildDraftForPoints,
      commitInlineText,
      isDrawingTool,
      nextStep,
      onCommitNode,
      onExitTool,
      strokeWidth,
      toDisplayPoint,
      updateTextDraft,
    ],
  );

  const handlePointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (drawingPointerIdRef.current !== event.pointerId || !startPointRef.current) return;
      event.stopPropagation();
      const pt = toDisplayPoint(event.clientX, event.clientY);

      if (activeTool === "freehand") {
        const pts = freehandPointsRef.current;
        const last = pts[pts.length - 1];
        if (!last || Math.hypot(pt.x - last.x, pt.y - last.y) >= 2) {
          pts.push(pt);
          const nextDraft: AnnotationNode = {
            id: draftNodeRef.current?.id ?? createNodeId(),
            type: "freehand",
            ink: activeInk,
            strokeWidth,
            halo: false,
            points: [...pts],
            highlighter: false,
          };
          draftNodeRef.current = nextDraft;
          setDraftNode(nextDraft);
        }
        return;
      }

      const updated = buildDraftForPoints(startPointRef.current, pt);
      draftNodeRef.current = updated;
      setDraftNode(updated);
    },
    [activeInk, activeTool, buildDraftForPoints, strokeWidth, toDisplayPoint],
  );

  const finishDrawing = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (drawingPointerIdRef.current !== event.pointerId) return;
      event.stopPropagation();
      drawingPointerIdRef.current = null;
      startPointRef.current = null;
      freehandPointsRef.current = [];
      try {
        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
          event.currentTarget.releasePointerCapture(event.pointerId);
        }
      } catch {
        // Ignore release error
      }

      const finalDraft = draftNodeRef.current;
      draftNodeRef.current = null;
      setDraftNode(null);
      if (!finalDraft) return;

      if (
        finalDraft.type === "rect" ||
        finalDraft.type === "ellipse" ||
        finalDraft.type === "redact"
      ) {
        if (finalDraft.rect.width < 4 || finalDraft.rect.height < 4) return;
      } else if (finalDraft.type === "arrow") {
        if (
          Math.hypot(finalDraft.end.x - finalDraft.start.x, finalDraft.end.y - finalDraft.start.y) <
          6
        ) {
          return;
        }
      } else if (finalDraft.type === "freehand") {
        if (finalDraft.points.length < 2) return;
      }
      onCommitNode(finalDraft);
    },
    [onCommitNode],
  );

  const handleTextKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
      event.stopPropagation();
      if (event.nativeEvent.isComposing || event.keyCode === 229) {
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        updateTextDraft(null);
        return;
      }
      if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        commitInlineText();
      }
    },
    [commitInlineText, updateTextDraft],
  );

  const inkSpec = getInkSpec(activeInk);
  const textTypo = getTextTypographySpec("sans", 16);

  return (
    <div
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={finishDrawing}
      onPointerCancel={finishDrawing}
      onDoubleClick={(e) => {
        if (isDrawingTool) e.stopPropagation();
      }}
      className={cn(
        "absolute inset-0 z-[1] overflow-hidden",
        isDrawingTool
          ? activeTool === "text"
            ? "pointer-events-auto cursor-text"
            : "pointer-events-auto cursor-crosshair"
          : "pointer-events-none",
      )}
    >
      {hasContent ? (
        <canvas ref={canvasRef} className="pointer-events-none block h-full w-full" />
      ) : null}

      {textDraft ? (
        <textarea
          ref={textInputRef}
          rows={1}
          value={textDraft.text}
          placeholder="输入文字…"
          onPointerDown={(e) => e.stopPropagation()}
          onChange={(e) => {
            const nextVal = e.target.value;
            const current = textDraftRef.current;
            if (current) {
              updateTextDraft({ ...current, text: nextVal });
            }
          }}
          onKeyDown={handleTextKeyDown}
          onBlur={() => commitInlineText()}
          className="absolute z-20 min-w-[96px] max-w-[320px] resize-none rounded-md border border-white/50 bg-black/70 px-2 py-1 outline-none"
          style={{
            left: `${Math.min(Math.max(4, textDraft.position.x - selection.x), Math.max(4, selection.width - 104))}px`,
            top: `${Math.min(Math.max(4, textDraft.position.y - selection.y - 12), Math.max(4, selection.height - 34))}px`,
            color: inkSpec.hex,
            fontSize: `${textTypo.fontSize}px`,
            lineHeight: `${textTypo.lineHeight}px`,
            fontWeight: textTypo.fontWeight,
            fontFamily: textTypo.fontFamily,
          }}
        />
      ) : null}
    </div>
  );
}
