import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { app } from "electron";

const MAX_LOG_BYTES = 256 * 1024;

let installed = false;

function getRuntimeLogPath(): string {
  return join(app.getPath("userData"), "runtime.log");
}

function formatError(error: unknown): string {
  if (error instanceof Error) {
    return error.stack || `${error.name}: ${error.message}`;
  }
  if (typeof error === "string") {
    return error;
  }
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

export function appendRuntimeLog(level: "info" | "warn" | "error", message: string): void {
  try {
    const logPath = getRuntimeLogPath();
    mkdirSync(dirname(logPath), { recursive: true });
    try {
      const stats = statSync(logPath);
      if (stats.size >= MAX_LOG_BYTES) {
        renameSync(logPath, `${logPath}.prev`);
      }
    } catch {
      // Log file does not exist yet
    }
    const line = `[${new Date().toISOString()}] [${level.toUpperCase()}] ${message}\n`;
    appendFileSync(logPath, line, "utf8");
  } catch {
    // Logging must never throw and disrupt app behavior
  }
}

export function installRuntimeDiagnostics(): void {
  if (installed) return;
  installed = true;

  process.on("uncaughtException", (error) => {
    const formatted = formatError(error);
    console.error("[snap] uncaughtException:", formatted);
    appendRuntimeLog("error", `main uncaughtException: ${formatted}`);
  });

  process.on("unhandledRejection", (reason) => {
    const formatted = formatError(reason);
    console.error("[snap] unhandledRejection:", formatted);
    appendRuntimeLog("error", `main unhandledRejection: ${formatted}`);
  });

  app.on("web-contents-created", (_event, contents) => {
    contents.on("render-process-gone", (_e, details) => {
      const url = contents.getURL() || "(unknown)";
      const msg = `renderer-gone url=${url} reason=${details.reason} exitCode=${details.exitCode}`;
      console.error(`[snap] ${msg}`);
      appendRuntimeLog("error", msg);
    });

    contents.on("did-fail-load", (_e, errorCode, errorDescription, validatedURL) => {
      if (errorCode === -3) return; // ERR_ABORTED on normal navigation/cancel
      const msg = `did-fail-load code=${errorCode} desc=${errorDescription} url=${validatedURL}`;
      console.error(`[snap] ${msg}`);
      appendRuntimeLog("error", msg);
    });

    contents.on("console-message", (details) => {
      if (details.level !== "error" && details.level !== "warning") return;
      const source = details.sourceId
        ? `${details.sourceId.split("/").pop() ?? details.sourceId}:${details.lineNumber}`
        : "renderer";
      const logLevel = details.level === "error" ? "error" : "warn";
      appendRuntimeLog(logLevel, `renderer[${source}] ${details.message}`);
    });
  });
}
