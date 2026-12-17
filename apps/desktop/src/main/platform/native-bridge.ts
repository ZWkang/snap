import type { Rect } from "@snap/core";
import type { ElementHitTestResult, OcrResult, WindowSnapTarget } from "../../shared/ipc";
import { MacOsNativeBridge } from "../macos-native";
import type { ClipboardFileHelperResult } from "../recording/backend";
import { WindowsNativeBridge } from "./windows-native";

export interface PlatformNativeBridgeOptions {
  readonly convertPhysicalRectToDip?: (physicalRect: Rect) => Rect;
}

export interface PlatformNativeBridge {
  isOcrAvailable(): boolean;
  ensureReady(): Promise<boolean>;
  listWindows(excludePid: number): Promise<readonly WindowSnapTarget[]>;
  findWindowById(windowId: number): Promise<WindowSnapTarget | null | undefined>;
  recognizeImageBuffer(pngBuffer: Buffer, mode?: "smart" | "code"): Promise<OcrResult>;
  copyFileToClipboard?(filePath: string): Promise<ClipboardFileHelperResult>;
  hitTestElementAtPoint?(
    globalPoint: { readonly x: number; readonly y: number },
    targetPid: number,
  ): Promise<ElementHitTestResult>;
}

export class FallbackNativeBridge implements PlatformNativeBridge {
  private readonly platform: NodeJS.Platform;

  constructor(platform: NodeJS.Platform = process.platform) {
    this.platform = platform;
  }

  isOcrAvailable(): boolean {
    return false;
  }

  async ensureReady(): Promise<boolean> {
    return false;
  }

  async listWindows(_excludePid: number): Promise<readonly WindowSnapTarget[]> {
    return [];
  }

  async findWindowById(_windowId: number): Promise<WindowSnapTarget | null | undefined> {
    return undefined;
  }

  async recognizeImageBuffer(_pngBuffer: Buffer, _mode?: "smart" | "code"): Promise<OcrResult> {
    return {
      ok: false,
      engine: "unavailable",
      fullText: "",
      lines: [],
      error: `当前平台（${this.platform}）暂未接入原生离线 OCR`,
    };
  }
}

export function createPlatformNativeBridge(
  platform: NodeJS.Platform = process.platform,
  options: PlatformNativeBridgeOptions = {},
): PlatformNativeBridge {
  if (platform === "darwin") {
    return new MacOsNativeBridge();
  }
  if (platform === "win32") {
    return new WindowsNativeBridge({
      platform,
      convertPhysicalRectToDip: options.convertPhysicalRectToDip,
    });
  }
  return new FallbackNativeBridge(platform);
}
