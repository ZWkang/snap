import { Badge, Button, useTheme } from "@snap/design";
import { CheckIcon, PencilIcon, PinIcon, ScanTextIcon, XIcon } from "lucide-react";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import type { PreviewChipPayload } from "../../../shared/ipc";

const AUTO_DISMISS_MS = 4000;

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${Math.round(kb)} KB`;
  return `${(kb / 1024).toFixed(1)} MB`;
}

export function PreviewChipApp() {
  useTheme("system");

  const [payload, setPayload] = useState<PreviewChipPayload | null>(null);
  const [showRevision, setShowRevision] = useState(0);

  const progressBarRef = useRef<HTMLDivElement | null>(null);
  const pausedRef = useRef(false);
  const dismissedRef = useRef(false);

  const dismiss = useCallback(() => {
    if (dismissedRef.current) return;
    dismissedRef.current = true;
    void window.desktop?.preview.dismiss();
  }, []);

  const performAction = useCallback(
    (action: "pin" | "studio" | "copy" | "ocr" | "delete") => {
      if (!payload) return;
      dismissedRef.current = true;
      void window.desktop?.preview.performAction(payload.item.id, action);
    },
    [payload],
  );

  // Listen for preview chip payloads from main process
  useEffect(() => {
    const desktop = window.desktop;
    if (!desktop) return;

    return desktop.preview.onShow((nextPayload) => {
      pausedRef.current = false;
      dismissedRef.current = false;
      setPayload(nextPayload);
      setShowRevision((prev) => prev + 1);
    });
  }, []);

  // 4000ms monochrome countdown bar that pauses while hovered or dragging
  useEffect(() => {
    if (!payload) return;

    let remainingMs = AUTO_DISMISS_MS;
    let lastTimestamp = performance.now();
    let rafId = 0;

    if (progressBarRef.current) {
      progressBarRef.current.style.transform = "scaleX(1)";
    }

    const tick = (now: number) => {
      const dt = Math.max(0, now - lastTimestamp);
      lastTimestamp = now;

      if (!pausedRef.current && !dismissedRef.current) {
        remainingMs = Math.max(0, remainingMs - dt);
        const ratio = remainingMs / AUTO_DISMISS_MS;
        if (progressBarRef.current) {
          progressBarRef.current.style.transform = `scaleX(${ratio})`;
        }

        if (remainingMs <= 0) {
          dismiss();
          return;
        }
      }

      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(rafId);
  }, [dismiss, payload, showRevision]);

  // Allow Esc to dismiss chip if focused
  useEffect(() => {
    if (!payload) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        dismiss();
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [dismiss, payload]);

  function handleDragStart(event: DragEvent<HTMLDivElement>) {
    if (!payload) return;
    event.preventDefault();
    window.desktop?.preview.startDrag(payload.item.id);
  }

  function handleThumbKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      performAction("studio");
    }
  }

  if (!payload) {
    return null;
  }

  const metaLabel = `${payload.item.width}×${payload.item.height} · ${formatByteSize(payload.item.byteSize)}`;

  return (
    <div className="fixed inset-0 flex items-center justify-center overflow-hidden p-2 select-none">
      <div
        onPointerEnter={() => {
          pausedRef.current = true;
        }}
        onPointerLeave={() => {
          pausedRef.current = false;
        }}
        className="flex w-[264px] max-w-full flex-col gap-2 rounded-xl bg-popover p-2 text-popover-foreground shadow-[var(--shadow-overlay)]"
      >
        {/* Draggable & clickable thumbnail preview */}
        <div
          role="button"
          tabIndex={0}
          draggable
          title="点击进 Studio 编辑，按住直接拖出 PNG 文件"
          onDragStart={handleDragStart}
          onClick={() => performAction("studio")}
          onKeyDown={handleThumbKeyDown}
          className="relative flex h-[112px] w-full cursor-grab items-center justify-center overflow-hidden rounded-sm border border-border bg-background active:cursor-grabbing"
        >
          <img
            src={payload.item.imageUrl}
            alt=""
            draggable={false}
            className="pointer-events-none h-full w-full object-contain select-none"
          />

          <span className="pointer-events-none absolute top-1.5 right-1.5 max-w-[calc(100%-12px)] rounded-sm bg-popover shadow-[var(--shadow-card)]">
            <Badge variant="positive" className="max-w-full text-[10px]">
              <CheckIcon data-icon="inline-start" className="size-2.5 shrink-0" />
              <span className="truncate">{payload.badgeText}</span>
            </Badge>
          </span>
        </div>

        {/* Bottom metadata + compact icon actions */}
        <div className="flex min-w-0 items-center justify-between gap-1.5">
          <span
            title={metaLabel}
            className="min-w-0 truncate font-mono text-[11px] text-muted-foreground tabular-nums"
          >
            {metaLabel}
          </span>

          <div className="flex shrink-0 items-center gap-0.5">
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              title="贴图置顶"
              aria-label="贴图"
              onClick={() => performAction("pin")}
            >
              <PinIcon className="size-3" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              title="OCR 识字"
              aria-label="OCR 识字"
              onClick={() => performAction("ocr")}
            >
              <ScanTextIcon className="size-3" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              title="进 Studio 编辑"
              aria-label="编辑"
              onClick={() => performAction("studio")}
            >
              <PencilIcon className="size-3" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              title="关闭"
              aria-label="关闭"
              onClick={dismiss}
            >
              <XIcon className="size-3" />
            </Button>
          </div>
        </div>

        {/* 2px monochrome countdown bar */}
        <div className="h-0.5 w-full overflow-hidden rounded-full bg-muted">
          <div
            ref={progressBarRef}
            className="h-full w-full origin-left bg-signal"
            style={{ transform: "scaleX(1)" }}
          />
        </div>
      </div>
    </div>
  );
}
