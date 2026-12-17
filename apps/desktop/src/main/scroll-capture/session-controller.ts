import { randomUUID } from "node:crypto";
import { ScrollStitchSession, type RgbaFrame, type ScrollStitchAppendResult } from "@snap/core";
import type {
  ScrollCaptureLastFrameStatus,
  ScrollCaptureStartRequest,
  ScrollCaptureStateSnapshot,
} from "../../shared/ipc";
import { makeDownscaledTailPreviewRgba } from "./pixel-format";

const DEFAULT_POLL_INTERVAL_MS = 220;
const DEFAULT_MAX_OUTPUT_HEIGHT_PX = 24_000;

export interface ScrollCaptureControllerOptions {
  readonly grabRegionFrame: (target: ScrollCaptureStartRequest) => Promise<RgbaFrame | null>;
  readonly encodePng: (frame: RgbaFrame, scaleFactor: number) => Promise<Buffer> | Buffer;
  readonly encodePreviewDataUrl?: (frame: RgbaFrame) => string | null;
  readonly onStateChanged?: (snapshot: ScrollCaptureStateSnapshot) => void;
  readonly pollIntervalMs?: number;
  readonly maxOutputHeightPx?: number;
}

export interface ScrollCaptureStepResult {
  readonly ok: boolean;
  readonly state: ScrollCaptureStateSnapshot;
  readonly error?: string;
}

export interface ScrollCaptureUndoResult {
  readonly ok: boolean;
  readonly state: ScrollCaptureStateSnapshot;
}

export interface ScrollCaptureFinishResult {
  readonly ok: boolean;
  readonly pngBuffer?: Buffer;
  /** Logical width in DIP (`Math.max(1, Math.round(physicalWidth / scaleFactor))`) */
  readonly width?: number;
  /** Logical height in DIP (`Math.max(1, Math.round(physicalHeight / scaleFactor))`) */
  readonly height?: number;
  /** Physical pixel width of the stitched PNG */
  readonly physicalWidth?: number;
  /** Physical pixel height of the stitched PNG */
  readonly physicalHeight?: number;
  readonly scaleFactor?: number;
  readonly frameCount?: number;
  readonly appName?: string;
  readonly windowTitle?: string;
  readonly error?: string;
}

function createIdleSnapshot(error?: string): ScrollCaptureStateSnapshot {
  return {
    phase: "idle",
    sessionId: null,
    frameCount: 0,
    width: 0,
    totalHeight: 0,
    scaleFactor: 1,
    canUndo: false,
    autoCapturing: false,
    lastStatus: error ? "error" : null,
    statusMessage: error ?? "",
    previewDataUrl: null,
    ...(error ? { error } : {}),
  };
}

function toLogicalPx(physicalPx: number, scaleFactor: number): number {
  if (physicalPx <= 0) return 0;
  return Math.max(1, Math.round(physicalPx / scaleFactor));
}

function mapAppendStatus(result: ScrollStitchAppendResult): {
  readonly lastStatus: ScrollCaptureLastFrameStatus;
  readonly statusMessage: string;
} {
  switch (result.status) {
    case "initialized":
      return {
        lastStatus: "initialized",
        statusMessage: "已捕获首帧，请缓慢向下滚动",
      };
    case "appended":
      return {
        lastStatus: "appended",
        statusMessage: `已拼接第 ${result.frameCount} 帧`,
      };
    case "duplicate-no-movement":
      return {
        lastStatus: "duplicate-no-movement",
        statusMessage: "继续向下滚动以拼接更多内容",
      };
    case "low-confidence-mismatch":
      return {
        lastStatus: "low-confidence-mismatch",
        statusMessage: "滚动过快，请回滚一点重试",
      };
    case "height-limit-reached":
      return {
        lastStatus: "max-height-reached",
        statusMessage: "已达最大高度上限，请点击完成",
      };
    case "dimension-mismatch":
      return {
        lastStatus: "error",
        statusMessage: "选区尺寸变化，无法继续拼接",
      };
    case "invalid-frame":
      return {
        lastStatus: "error",
        statusMessage: "选区画面异常，请重试",
      };
  }
}

function snapshotsEqual(a: ScrollCaptureStateSnapshot, b: ScrollCaptureStateSnapshot): boolean {
  return (
    a.phase === b.phase &&
    a.sessionId === b.sessionId &&
    a.frameCount === b.frameCount &&
    a.width === b.width &&
    a.totalHeight === b.totalHeight &&
    a.scaleFactor === b.scaleFactor &&
    a.canUndo === b.canUndo &&
    a.autoCapturing === b.autoCapturing &&
    a.lastStatus === b.lastStatus &&
    a.statusMessage === b.statusMessage &&
    a.previewDataUrl === b.previewDataUrl &&
    a.error === b.error
  );
}

export class ScrollCaptureController {
  private readonly options: ScrollCaptureControllerOptions;
  private readonly pollIntervalMs: number;
  private readonly maxOutputHeightPx: number;
  private sessionToken = 0;
  private starting = false;
  private session: ScrollStitchSession | null = null;
  private activeRequest: ScrollCaptureStartRequest | null = null;
  private scaleFactor = 1;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private inFlightStep: Promise<ScrollCaptureStepResult> | null = null;
  private previewDataUrl: string | null = null;
  private state: ScrollCaptureStateSnapshot = createIdleSnapshot();

  constructor(options: ScrollCaptureControllerOptions) {
    this.options = options;
    this.pollIntervalMs = Math.max(
      20,
      Math.round(options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS),
    );
    this.maxOutputHeightPx = Math.max(
      128,
      Math.round(options.maxOutputHeightPx ?? DEFAULT_MAX_OUTPUT_HEIGHT_PX),
    );
  }

  getState(): ScrollCaptureStateSnapshot {
    return this.state;
  }

  isActive(): boolean {
    return this.starting || this.state.phase !== "idle";
  }

  async start(request: ScrollCaptureStartRequest): Promise<{ ok: boolean; error?: string }> {
    const token = ++this.sessionToken;
    this.starting = true;
    this.clearPollTimer();
    this.inFlightStep = null;
    this.session = null;
    this.activeRequest = null;
    this.previewDataUrl = null;

    const safeScale =
      Number.isFinite(request.scaleFactor) && request.scaleFactor > 0 ? request.scaleFactor : 1;
    const rawSessionId = typeof request.sessionId === "string" ? request.sessionId.trim() : "";
    const sessionId = rawSessionId || randomUUID();

    let initialFrame: RgbaFrame | null;
    try {
      initialFrame = await this.options.grabRegionFrame(request);
    } catch (error) {
      if (token !== this.sessionToken) {
        return { ok: false, error: "滚动截屏已取消" };
      }
      this.starting = false;
      const message = error instanceof Error ? error.message : String(error);
      this.resetToIdle();
      return { ok: false, error: message || "捕获首帧失败" };
    }

    if (token !== this.sessionToken) {
      return { ok: false, error: "滚动截屏已取消" };
    }

    if (!initialFrame) {
      this.starting = false;
      this.resetToIdle();
      return { ok: false, error: "未能获取选区画面，请检查录屏权限或重新框选" };
    }

    const stitchSession = new ScrollStitchSession({
      maxOutputHeightPx: this.maxOutputHeightPx,
    });
    const appendResult = stitchSession.appendFrame(initialFrame);
    if (appendResult.status !== "initialized") {
      this.starting = false;
      this.resetToIdle();
      return {
        ok: false,
        error: appendResult.reason ?? "初始化滚动截屏失败",
      };
    }

    this.starting = false;
    this.session = stitchSession;
    this.activeRequest = request;
    this.scaleFactor = safeScale;
    const stats = stitchSession.getStats();
    this.previewDataUrl = this.buildSessionTailPreviewDataUrl(stitchSession);
    this.updateState({
      phase: "capturing",
      sessionId,
      frameCount: stats.frameCount,
      width: toLogicalPx(stats.width, safeScale),
      totalHeight: toLogicalPx(stats.totalHeight, safeScale),
      scaleFactor: safeScale,
      canUndo: false,
      autoCapturing: true,
      lastStatus: "initialized",
      statusMessage: "已捕获首帧，请缓慢向下滚动",
      previewDataUrl: this.previewDataUrl,
    });

    this.scheduleNextPoll(token);
    return { ok: true };
  }

  async captureStep(): Promise<ScrollCaptureStepResult> {
    if (this.state.phase !== "capturing" || !this.session || !this.activeRequest) {
      return {
        ok: false,
        state: this.state,
        error: "当前没有进行中的滚动截屏",
      };
    }

    if (this.inFlightStep) {
      return this.inFlightStep;
    }

    const token = this.sessionToken;
    this.clearPollTimer();
    const result = await this.executeStep(token);
    if (
      token === this.sessionToken &&
      this.state.phase === "capturing" &&
      this.state.autoCapturing
    ) {
      this.scheduleNextPoll(token);
    }
    return result;
  }

  undo(): ScrollCaptureUndoResult {
    if (this.state.phase !== "capturing" || !this.session) {
      return { ok: false, state: this.state };
    }
    if (this.session.getStats().frameCount <= 1) {
      return { ok: false, state: this.state };
    }

    const undone = this.session.undoLastFrame();
    if (!undone) {
      return { ok: false, state: this.state };
    }

    // Invalidate any pre-undo in-flight grab so it cannot re-append the frame just undone.
    const token = ++this.sessionToken;
    this.clearPollTimer();
    this.inFlightStep = null;

    const stats = this.session.getStats();
    this.previewDataUrl = this.buildSessionTailPreviewDataUrl(this.session, false);

    this.updateState({
      ...this.state,
      frameCount: stats.frameCount,
      width: toLogicalPx(stats.width, this.scaleFactor),
      totalHeight: toLogicalPx(stats.totalHeight, this.scaleFactor),
      canUndo: stats.frameCount > 1,
      autoCapturing: true,
      lastStatus: stats.frameCount === 1 ? "initialized" : "appended",
      statusMessage: `已撤销上一帧，当前 ${stats.frameCount} 帧`,
      previewDataUrl: this.previewDataUrl,
      error: undefined,
    });

    this.scheduleNextPoll(token);

    return { ok: true, state: this.state };
  }

  async finish(): Promise<ScrollCaptureFinishResult> {
    if (this.state.phase !== "capturing" || !this.session) {
      return { ok: false, error: "当前没有可完成的滚动截屏" };
    }

    const session = this.session;
    const stats = session.getStats();
    if (stats.frameCount === 0) {
      return { ok: false, error: "尚未捕获任何画面" };
    }

    const finishToken = ++this.sessionToken;
    this.clearPollTimer();
    this.inFlightStep = null;

    const request = this.activeRequest;
    const scaleFactor = this.scaleFactor;

    this.updateState({
      ...this.state,
      phase: "finalizing",
      canUndo: false,
      autoCapturing: false,
      statusMessage: "正在生成长截图…",
      error: undefined,
    });

    try {
      const stitched = session.buildResult();
      const pngBuffer = await this.options.encodePng(stitched, scaleFactor);
      if (finishToken !== this.sessionToken) {
        return { ok: false, error: "滚动截屏已取消" };
      }
      if (!pngBuffer || pngBuffer.byteLength === 0) {
        this.resetToIdle();
        return { ok: false, error: "生成长截图失败（图像编码为空）" };
      }

      const logicalWidth = toLogicalPx(stitched.width, scaleFactor);
      const logicalHeight = toLogicalPx(stitched.height, scaleFactor);
      this.resetToIdle();

      return {
        ok: true,
        pngBuffer,
        width: logicalWidth,
        height: logicalHeight,
        physicalWidth: stitched.width,
        physicalHeight: stitched.height,
        scaleFactor,
        frameCount: stats.frameCount,
        ...(request?.appName ? { appName: request.appName } : {}),
        ...(request?.windowTitle ? { windowTitle: request.windowTitle } : {}),
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (finishToken === this.sessionToken) {
        this.resetToIdle();
      }
      return { ok: false, error: message || "生成长截图失败" };
    }
  }

  cancel(): void {
    this.sessionToken += 1;
    this.starting = false;
    this.clearPollTimer();
    this.inFlightStep = null;
    this.session = null;
    this.activeRequest = null;
    this.previewDataUrl = null;
    const hadState = this.state.phase !== "idle" || this.state.lastStatus !== null;
    this.state = createIdleSnapshot();
    if (hadState) {
      this.options.onStateChanged?.(this.state);
    }
  }

  dispose(): void {
    this.cancel();
  }

  private clearPollTimer(): void {
    if (this.pollTimer !== null) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private resetToIdle(): void {
    this.starting = false;
    this.clearPollTimer();
    this.inFlightStep = null;
    this.session = null;
    this.activeRequest = null;
    this.previewDataUrl = null;
    this.updateState(createIdleSnapshot());
  }

  private scheduleNextPoll(token: number): void {
    if (
      token !== this.sessionToken ||
      this.state.phase !== "capturing" ||
      !this.state.autoCapturing ||
      !this.session ||
      !this.activeRequest
    ) {
      return;
    }

    this.clearPollTimer();
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      void this.runAutoPollTick(token);
    }, this.pollIntervalMs);
  }

  private async runAutoPollTick(token: number): Promise<void> {
    if (
      token !== this.sessionToken ||
      this.state.phase !== "capturing" ||
      !this.state.autoCapturing ||
      !this.session ||
      !this.activeRequest
    ) {
      return;
    }

    await this.executeStep(token);

    if (
      token === this.sessionToken &&
      this.state.phase === "capturing" &&
      this.state.autoCapturing
    ) {
      this.scheduleNextPoll(token);
    }
  }

  private executeStep(token: number): Promise<ScrollCaptureStepResult> {
    if (this.inFlightStep) {
      return this.inFlightStep;
    }

    const target = this.activeRequest;
    const session = this.session;
    if (!target || !session || token !== this.sessionToken || this.state.phase !== "capturing") {
      return Promise.resolve({
        ok: false,
        state: this.state,
        error: "当前没有进行中的滚动截屏",
      });
    }

    const task = (async (): Promise<ScrollCaptureStepResult> => {
      let frame: RgbaFrame | null;
      try {
        frame = await this.options.grabRegionFrame(target);
      } catch (error) {
        if (
          token !== this.sessionToken ||
          this.state.phase !== "capturing" ||
          this.session !== session
        ) {
          return { ok: false, state: this.state, error: "滚动截屏已取消" };
        }
        const message = error instanceof Error ? error.message : String(error);
        this.updateState({
          ...this.state,
          lastStatus: "error",
          statusMessage: "读取选区画面失败，可继续滚动或重试",
          error: message || "读取选区画面失败",
        });
        return { ok: false, state: this.state, error: message || "读取选区画面失败" };
      }

      if (
        token !== this.sessionToken ||
        this.state.phase !== "capturing" ||
        this.session !== session
      ) {
        return { ok: false, state: this.state, error: "滚动截屏已取消" };
      }

      if (!frame) {
        this.updateState({
          ...this.state,
          lastStatus: "error",
          statusMessage: "未能读取选区画面，请重试",
          error: "未能读取选区画面",
        });
        return { ok: false, state: this.state, error: "未能读取选区画面" };
      }

      const appendRes = session.appendFrame(frame);
      const stats = session.getStats();
      const mapped = mapAppendStatus(appendRes);
      const reachedLimit = mapped.lastStatus === "max-height-reached";

      if (appendRes.status === "appended") {
        this.previewDataUrl = this.buildSessionTailPreviewDataUrl(session);
      }

      if (reachedLimit) {
        this.clearPollTimer();
      }

      this.updateState({
        ...this.state,
        frameCount: stats.frameCount,
        width: toLogicalPx(stats.width, this.scaleFactor),
        totalHeight: toLogicalPx(stats.totalHeight, this.scaleFactor),
        canUndo: stats.frameCount > 1,
        autoCapturing: reachedLimit ? false : this.state.autoCapturing,
        lastStatus: mapped.lastStatus,
        statusMessage: mapped.statusMessage,
        previewDataUrl: this.previewDataUrl,
        ...(mapped.lastStatus === "error" && appendRes.reason
          ? { error: appendRes.reason }
          : { error: undefined }),
      });

      return {
        ok: mapped.lastStatus !== "error",
        state: this.state,
        ...(mapped.lastStatus === "error"
          ? { error: appendRes.reason ?? mapped.statusMessage }
          : {}),
      };
    })();

    this.inFlightStep = task;
    void task.finally(() => {
      if (this.inFlightStep === task) {
        this.inFlightStep = null;
      }
    });
    return task;
  }

  private buildSessionTailPreviewDataUrl(
    session: ScrollStitchSession,
    fallbackToPrevious = true,
  ): string | null {
    if (!this.options.encodePreviewDataUrl) {
      return null;
    }
    try {
      const stats = session.getStats();
      const targetRows = Math.min(
        Math.max(1, stats.totalHeight),
        Math.max(180, Math.min(1600, Math.round((Math.max(1, stats.width) * 68) / 96))),
      );
      const tailFrame = session.getTailPreviewFrame(targetRows);
      if (!tailFrame) {
        return fallbackToPrevious ? this.previewDataUrl : null;
      }
      const previewFrame = makeDownscaledTailPreviewRgba(tailFrame, 96, 68);
      return this.options.encodePreviewDataUrl(previewFrame);
    } catch {
      return fallbackToPrevious ? this.previewDataUrl : null;
    }
  }

  private updateState(next: ScrollCaptureStateSnapshot): void {
    if (snapshotsEqual(this.state, next)) {
      return;
    }
    this.state = next;
    this.options.onStateChanged?.(next);
  }
}
