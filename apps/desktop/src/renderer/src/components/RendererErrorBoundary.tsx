import { Component, type ErrorInfo, type ReactNode } from "react";

export type RendererWindowKind =
  | "studio"
  | "overlay"
  | "pin"
  | "preview"
  | "guide"
  | "settings"
  | "hud"
  | "border";

interface RendererErrorBoundaryProps {
  readonly windowKind: RendererWindowKind;
  readonly children: ReactNode;
}

interface RendererErrorBoundaryState {
  readonly hasError: boolean;
  readonly message: string;
}

export class RendererErrorBoundary extends Component<
  RendererErrorBoundaryProps,
  RendererErrorBoundaryState
> {
  override state: RendererErrorBoundaryState = {
    hasError: false,
    message: "",
  };

  static getDerivedStateFromError(error: unknown): RendererErrorBoundaryState {
    const message = error instanceof Error ? error.message : String(error ?? "未知渲染异常");
    return { hasError: true, message };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    const { windowKind } = this.props;
    console.error(`[snap:${windowKind}] uncaught render error:`, error, info.componentStack);

    // Ensure transient full-screen or floating windows never trap the user's screen on crash
    if (windowKind === "overlay") {
      void window.desktop?.capture.cancel();
    } else if (windowKind === "preview") {
      void window.desktop?.preview.dismiss();
    }
  }

  override render(): ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }

    const { windowKind } = this.props;
    if (windowKind === "overlay" || windowKind === "preview" || windowKind === "border") {
      return null;
    }

    if (windowKind === "hud") {
      return (
        <div className="fixed inset-0 flex items-center justify-between gap-2 overflow-hidden rounded-xl border border-destructive/45 bg-popover px-2.5 text-[11px] text-popover-foreground shadow-[var(--shadow-overlay)]">
          <span className="truncate font-medium">录屏控制栏异常</span>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="inline-flex h-6 shrink-0 items-center rounded-md bg-primary px-2 text-[10px] font-medium text-primary-foreground hover:opacity-90"
          >
            重载
          </button>
        </div>
      );
    }

    if (windowKind === "pin") {
      return (
        <div className="fixed inset-0 flex flex-col items-center justify-center gap-2 rounded-lg border border-border bg-popover p-3 text-center text-xs text-popover-foreground shadow-[var(--shadow-overlay)]">
          <span className="font-medium">贴图渲染异常</span>
          <button
            type="button"
            onClick={() => void window.desktop?.pin.closeCurrent()}
            className="inline-flex h-7 items-center rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground hover:opacity-90"
          >
            关闭贴图
          </button>
        </div>
      );
    }

    return (
      <div className="flex h-screen w-screen flex-col items-center justify-center gap-3 bg-background p-6 text-center text-foreground">
        <div className="max-w-md space-y-1.5">
          <h1 className="text-sm font-semibold">界面发生异常</h1>
          <p className="break-words font-mono text-xs text-muted-foreground">
            {this.state.message || "渲染组件意外中断"}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="inline-flex h-8 items-center rounded-lg bg-primary px-3 text-xs font-medium text-primary-foreground hover:opacity-90"
          >
            重新加载界面
          </button>
          {windowKind === "guide" ? (
            <button
              type="button"
              onClick={() => void window.desktop?.guide.skipToStudio()}
              className="inline-flex h-8 items-center rounded-lg border border-border bg-card px-3 text-xs font-medium text-foreground hover:bg-muted"
            >
              关闭引导
            </button>
          ) : null}
        </div>
      </div>
    );
  }
}
