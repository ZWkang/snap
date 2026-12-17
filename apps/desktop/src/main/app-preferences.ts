import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  DEFAULT_APP_PREFERENCES,
  normalizeAppPreferences,
  type AppPreferences,
  type AppPreferencesPatch,
} from "@snap/core";

export interface AppPreferencesStore {
  load(): Promise<AppPreferences>;
  get(): AppPreferences;
  update(patch: AppPreferencesPatch): Promise<AppPreferences>;
}

export class FileAppPreferencesStore implements AppPreferencesStore {
  private readonly getFilePath: () => string;
  private current: AppPreferences = DEFAULT_APP_PREFERENCES;
  private loaded = false;
  private loadPromise: Promise<AppPreferences> | null = null;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(filePath: string | (() => string)) {
    this.getFilePath = typeof filePath === "function" ? filePath : () => filePath;
  }

  async load(): Promise<AppPreferences> {
    if (this.loaded) {
      return this.current;
    }
    if (!this.loadPromise) {
      this.loadPromise = (async () => {
        try {
          const text = await readFile(this.getFilePath(), "utf8");
          const parsed: unknown = JSON.parse(text);
          this.current = normalizeAppPreferences(parsed, DEFAULT_APP_PREFERENCES);
        } catch {
          this.current = DEFAULT_APP_PREFERENCES;
        }
        this.loaded = true;
        return this.current;
      })();
    }
    return this.loadPromise;
  }

  get(): AppPreferences {
    return this.current;
  }

  async update(patch: AppPreferencesPatch): Promise<AppPreferences> {
    if (!this.loaded) {
      await this.load();
    }
    const next = normalizeAppPreferences(patch, this.current);
    this.current = next;
    await this.persist(next);
    return next;
  }

  private persist(prefs: AppPreferences): Promise<void> {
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

export class MemoryAppPreferencesStore implements AppPreferencesStore {
  private current: AppPreferences;

  constructor(initial: AppPreferencesPatch = {}) {
    this.current = normalizeAppPreferences(initial, DEFAULT_APP_PREFERENCES);
  }

  async load(): Promise<AppPreferences> {
    return this.current;
  }

  get(): AppPreferences {
    return this.current;
  }

  async update(patch: AppPreferencesPatch): Promise<AppPreferences> {
    this.current = normalizeAppPreferences(patch, this.current);
    return this.current;
  }
}
