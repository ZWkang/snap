import type { AppPreferences, PostExportHookContext } from "@snap/core";
import type { PostExportHookTestResult } from "../../shared/ipc";
import {
  ControlServer,
  type ControlActionResult,
  type ControlCaptureResult,
  type ControlOcrResult,
  type ControlServerHandlers,
  type ControlServerOptions,
} from "./control-server";
import {
  PostExportHookRunner,
  type PostExportHookPreferences,
  type PostExportHookRunnerOptions,
} from "./post-export-hook";
import {
  isWindowsPipePath,
  resolveControlSocketPath,
  resolveDefaultUserDataDir,
  SNAP_CONTROL_SOCKET_ENV,
  type ResolveControlSocketPathOptions,
} from "./socket-path";
import {
  extractSnapUrlFromArgv,
  SNAP_URL_TRIGGER_COOLDOWN_MS,
  SnapUrlSchemeController,
  type SnapUrlHandleResult,
  type SnapUrlSchemeControllerOptions,
  type SnapUrlSchemeHandlers,
} from "./url-scheme";

export {
  ControlServer,
  extractSnapUrlFromArgv,
  isWindowsPipePath,
  PostExportHookRunner,
  resolveControlSocketPath,
  resolveDefaultUserDataDir,
  SNAP_CONTROL_SOCKET_ENV,
  SNAP_URL_TRIGGER_COOLDOWN_MS,
  SnapUrlSchemeController,
  type ControlActionResult,
  type ControlCaptureResult,
  type ControlOcrResult,
  type ControlServerHandlers,
  type ControlServerOptions,
  type PostExportHookPreferences,
  type PostExportHookRunnerOptions,
  type ResolveControlSocketPathOptions,
  type SnapUrlHandleResult,
  type SnapUrlSchemeControllerOptions,
  type SnapUrlSchemeHandlers,
};

export interface IntegrationsControllerOptions {
  readonly userDataDir: string | (() => string);
  readonly getPreferences: () => AppPreferences;
  readonly controlHandlers: ControlServerHandlers;
  readonly urlHandlers: SnapUrlSchemeHandlers;
  readonly cooldownMs?: number;
  readonly maxConcurrentHooks?: number;
  readonly log?: (level: "info" | "warn" | "error", message: string) => void;
}

export interface IntegrationsController {
  start(): Promise<void>;
  stop(): Promise<void>;
  syncPreferences(prefs: AppPreferences): Promise<void>;
  handleUrl(rawUrl: string): Promise<SnapUrlHandleResult>;
  enqueuePendingUrl(rawUrl: string): void;
  flushPendingUrls(): Promise<readonly SnapUrlHandleResult[]>;
  onExportSaved(context: PostExportHookContext): void;
  testPostExportHook(samplePath?: string): Promise<PostExportHookTestResult>;
  getControlSocketPath(): string;
  isControlServerListening(): boolean;
}

export function createIntegrationsController(
  options: IntegrationsControllerOptions,
): IntegrationsController {
  const rawUserDataDir = options.userDataDir;
  const resolveUserDataDir =
    typeof rawUserDataDir === "function" ? rawUserDataDir : () => rawUserDataDir;

  const controlServer = new ControlServer({
    socketPath: () => resolveControlSocketPath({ userDataDir: resolveUserDataDir() }),
    handlers: options.controlHandlers,
    ...(options.log ? { log: options.log } : {}),
  });

  const hookRunner = new PostExportHookRunner({
    getPreferences: options.getPreferences,
    ...(options.maxConcurrentHooks !== undefined
      ? { maxConcurrent: options.maxConcurrentHooks }
      : {}),
    ...(options.log ? { log: options.log } : {}),
  });

  const urlController = new SnapUrlSchemeController({
    isEnabled: () => options.getPreferences().urlSchemeEnabled,
    handlers: options.urlHandlers,
    ...(options.cooldownMs !== undefined ? { cooldownMs: options.cooldownMs } : {}),
    ...(options.log ? { log: options.log } : {}),
  });

  return {
    async start(): Promise<void> {
      const prefs = options.getPreferences();
      await controlServer.setEnabled(prefs.cliSocketEnabled);
      await urlController.flushPendingUrls();
    },

    async stop(): Promise<void> {
      await controlServer.stop();
    },

    async syncPreferences(prefs: AppPreferences): Promise<void> {
      await controlServer.setEnabled(prefs.cliSocketEnabled);
    },

    handleUrl(rawUrl: string): Promise<SnapUrlHandleResult> {
      return urlController.handleUrl(rawUrl);
    },

    enqueuePendingUrl(rawUrl: string): void {
      urlController.enqueuePendingUrl(rawUrl);
    },

    flushPendingUrls(): Promise<readonly SnapUrlHandleResult[]> {
      return urlController.flushPendingUrls();
    },

    onExportSaved(context: PostExportHookContext): void {
      hookRunner.fire(context);
    },

    testPostExportHook(samplePath?: string): Promise<PostExportHookTestResult> {
      return hookRunner.testRun(samplePath);
    },

    getControlSocketPath(): string {
      return controlServer.getSocketPath();
    },

    isControlServerListening(): boolean {
      return controlServer.isListening();
    },
  };
}
