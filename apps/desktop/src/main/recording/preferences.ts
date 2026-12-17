import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  DEFAULT_RECORDING_EFFECTS,
  DEFAULT_RECORDING_PREFERENCES,
  FRAME_PRESETS,
  type FramePresetId,
  type RecordingCountdownSeconds,
  type RecordingDefaultEffectsConfig,
  type RecordingDefaultEffectsPreset,
  type RecordingFormat,
  type RecordingFps,
  type RecordingPreferences,
} from "@snap/core";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeFormat(value: unknown, fallback: RecordingFormat): RecordingFormat {
  return value === "mp4" || value === "gif" ? value : fallback;
}

function normalizeFps(value: unknown, fallback: RecordingFps): RecordingFps {
  return value === 30 || value === 60 ? value : fallback;
}

function normalizeCountdown(
  value: unknown,
  fallback: RecordingCountdownSeconds,
): RecordingCountdownSeconds {
  return value === 0 || value === 3 ? value : fallback;
}

function normalizeEffectsPreset(
  value: unknown,
  fallback: RecordingDefaultEffectsPreset,
): RecordingDefaultEffectsPreset {
  return value === "demo-pro" || value === "clean-frame" || value === "raw" ? value : fallback;
}

function normalizeBackdropPreset(value: unknown, fallback: FramePresetId): FramePresetId {
  return typeof value === "string" && value in FRAME_PRESETS ? (value as FramePresetId) : fallback;
}

function normalizeDefaultEffects(
  raw: unknown,
  fallback: RecordingDefaultEffectsConfig = DEFAULT_RECORDING_EFFECTS,
): RecordingDefaultEffectsConfig {
  if (!isRecord(raw)) {
    return fallback;
  }
  const preset = normalizeEffectsPreset(raw.preset, fallback.preset);
  return {
    preset,
    backdropPreset: normalizeBackdropPreset(raw.backdropPreset, fallback.backdropPreset),
    cursorEnhanced:
      typeof raw.cursorEnhanced === "boolean" ? raw.cursorEnhanced : fallback.cursorEnhanced,
    clickRipple: typeof raw.clickRipple === "boolean" ? raw.clickRipple : fallback.clickRipple,
    autoZoom: typeof raw.autoZoom === "boolean" ? raw.autoZoom : fallback.autoZoom,
  };
}

export function normalizeRecordingPreferences(
  raw: unknown,
  base: RecordingPreferences = DEFAULT_RECORDING_PREFERENCES,
): RecordingPreferences {
  if (!isRecord(raw)) {
    return base;
  }
  const microphoneDeviceId =
    raw.microphoneDeviceId === null
      ? null
      : typeof raw.microphoneDeviceId === "string" && raw.microphoneDeviceId.length > 0
        ? raw.microphoneDeviceId
        : base.microphoneDeviceId;

  return {
    format: normalizeFormat(raw.format, base.format),
    fps: normalizeFps(raw.fps, base.fps),
    countdownSeconds: normalizeCountdown(raw.countdownSeconds, base.countdownSeconds),
    captureSystemAudio:
      typeof raw.captureSystemAudio === "boolean"
        ? raw.captureSystemAudio
        : base.captureSystemAudio,
    captureMicrophone:
      typeof raw.captureMicrophone === "boolean" ? raw.captureMicrophone : base.captureMicrophone,
    microphoneDeviceId,
    excludePins: typeof raw.excludePins === "boolean" ? raw.excludePins : base.excludePins,
    autoPauseOnSpaceChange:
      typeof raw.autoPauseOnSpaceChange === "boolean"
        ? raw.autoPauseOnSpaceChange
        : base.autoPauseOnSpaceChange,
    hudCollapsedByDefault:
      typeof raw.hudCollapsedByDefault === "boolean"
        ? raw.hudCollapsedByDefault
        : base.hudCollapsedByDefault,
    keystrokeOverlay:
      typeof raw.keystrokeOverlay === "boolean" ? raw.keystrokeOverlay : base.keystrokeOverlay,
    defaultEffects: normalizeDefaultEffects(
      raw.defaultEffects,
      base.defaultEffects ?? DEFAULT_RECORDING_EFFECTS,
    ),
  };
}

export interface RecordingPreferencesStore {
  load(): Promise<RecordingPreferences>;
  get(): RecordingPreferences;
  update(patch: Partial<RecordingPreferences>): Promise<RecordingPreferences>;
}

export class FileRecordingPreferencesStore implements RecordingPreferencesStore {
  private readonly getFilePath: () => string;
  private current: RecordingPreferences = DEFAULT_RECORDING_PREFERENCES;
  private loaded = false;
  private loadPromise: Promise<RecordingPreferences> | null = null;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(filePath: string | (() => string)) {
    this.getFilePath = typeof filePath === "function" ? filePath : () => filePath;
  }

  async load(): Promise<RecordingPreferences> {
    if (this.loaded) {
      return this.current;
    }
    if (!this.loadPromise) {
      this.loadPromise = (async () => {
        try {
          const text = await readFile(this.getFilePath(), "utf8");
          const parsed: unknown = JSON.parse(text);
          this.current = normalizeRecordingPreferences(parsed, DEFAULT_RECORDING_PREFERENCES);
        } catch {
          this.current = DEFAULT_RECORDING_PREFERENCES;
        }
        this.loaded = true;
        return this.current;
      })();
    }
    return this.loadPromise;
  }

  get(): RecordingPreferences {
    return this.current;
  }

  async update(patch: Partial<RecordingPreferences>): Promise<RecordingPreferences> {
    if (!this.loaded) {
      await this.load();
    }
    const next = normalizeRecordingPreferences(patch, this.current);
    this.current = next;
    await this.persist(next);
    return next;
  }

  private persist(prefs: RecordingPreferences): Promise<void> {
    const run = async (): Promise<void> => {
      const targetPath = this.getFilePath();
      await mkdir(dirname(targetPath), { recursive: true });
      const tmpPath = `${targetPath}.${randomUUID()}.tmp`;
      try {
        await writeFile(tmpPath, `${JSON.stringify(prefs, null, 2)}\n`, "utf8");
        await rename(tmpPath, targetPath);
      } catch (error) {
        await rm(tmpPath, { force: true }).catch(() => undefined);
        throw error;
      }
    };

    const next = this.writeQueue.then(run, run);
    this.writeQueue = next.catch(() => undefined);
    return next;
  }
}

export class MemoryRecordingPreferencesStore implements RecordingPreferencesStore {
  private current: RecordingPreferences;

  constructor(initial: Partial<RecordingPreferences> = {}) {
    this.current = normalizeRecordingPreferences(initial, DEFAULT_RECORDING_PREFERENCES);
  }

  async load(): Promise<RecordingPreferences> {
    return this.current;
  }

  get(): RecordingPreferences {
    return this.current;
  }

  async update(patch: Partial<RecordingPreferences>): Promise<RecordingPreferences> {
    this.current = normalizeRecordingPreferences(patch, this.current);
    return this.current;
  }
}
