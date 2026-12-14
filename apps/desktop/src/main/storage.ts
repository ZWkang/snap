import { randomUUID } from "node:crypto";
import { access, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createSnapDocument, type SnapDocument, type SnapDocumentSource } from "@snap/core";
import { app } from "electron";
import type { CaptureItemSummary } from "../shared/ipc";
import { MEDIA_SCHEME } from "./protocol";

const DEFAULT_MAX_AGE_DAYS = 30;
const DEFAULT_MAX_ITEMS = 500;
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const SAFE_ITEM_ID_PATTERN = /^[a-zA-Z0-9_-]+$/;

interface LibraryIndexFile {
  readonly version: 1;
  readonly items: readonly CaptureItemSummary[];
}

export interface CaptureLibraryStoreOptions {
  readonly baseDir?: string;
  readonly maxAgeDays?: number;
  readonly maxItems?: number;
}

export interface CreateCaptureItemInput {
  readonly pngBuffer: Buffer;
  readonly width: number;
  readonly height: number;
  readonly scaleFactor: number;
  readonly savedPath: string | null;
  readonly appName?: string;
  readonly windowTitle?: string;
  readonly ocrText?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFinitePositiveNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isSafeItemId(itemId: string): boolean {
  return itemId.length > 0 && itemId.length <= 128 && SAFE_ITEM_ID_PATTERN.test(itemId);
}

function buildImageUrl(id: string, updatedAt: string): string {
  return `${MEDIA_SCHEME}://item/${encodeURIComponent(id)}?v=${encodeURIComponent(updatedAt)}`;
}

function buildRawImageUrl(id: string, updatedAt: string): string {
  return `${MEDIA_SCHEME}://item/${encodeURIComponent(id)}/raw?v=${encodeURIComponent(updatedAt)}`;
}

function nextTimestamp(previous?: string): string {
  const nowMs = Date.now();
  const prevMs = previous ? Date.parse(previous) : Number.NaN;
  if (Number.isFinite(prevMs) && nowMs <= prevMs) {
    return new Date(prevMs + 1).toISOString();
  }
  return new Date(nowMs).toISOString();
}

function compareItemsNewestFirst(a: CaptureItemSummary, b: CaptureItemSummary): number {
  const createdDiff = Date.parse(b.createdAt) - Date.parse(a.createdAt);
  if (Number.isFinite(createdDiff) && createdDiff !== 0) {
    return createdDiff;
  }
  const updatedDiff = Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
  if (Number.isFinite(updatedDiff) && updatedDiff !== 0) {
    return updatedDiff;
  }
  return b.id.localeCompare(a.id);
}

function computeHasAnnotations(document: SnapDocument): boolean {
  return document.nodeOrder.length > 0 || document.backdrop.preset !== "none";
}

function normalizeSummary(raw: unknown): CaptureItemSummary | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.id !== "string" || !isSafeItemId(raw.id)) return null;
  if (typeof raw.createdAt !== "string" || raw.createdAt.length === 0) return null;
  if (!isFinitePositiveNumber(raw.width) || !isFinitePositiveNumber(raw.height)) return null;

  const updatedAt =
    typeof raw.updatedAt === "string" && raw.updatedAt.length > 0 ? raw.updatedAt : raw.createdAt;
  const scaleFactor = isFinitePositiveNumber(raw.scaleFactor) ? raw.scaleFactor : 1;
  const byteSize = isFiniteNumber(raw.byteSize) && raw.byteSize >= 0 ? raw.byteSize : 0;
  const savedPath = typeof raw.savedPath === "string" ? raw.savedPath : null;
  const starred = raw.starred === true;
  const hasAnnotations = raw.hasAnnotations === true;
  const burnedInRedactions = raw.burnedInRedactions === true;
  const tags = Array.isArray(raw.tags)
    ? raw.tags.filter((tag): tag is string => typeof tag === "string" && tag.length > 0)
    : [];

  const summary: CaptureItemSummary = {
    id: raw.id,
    createdAt: raw.createdAt,
    updatedAt,
    width: raw.width,
    height: raw.height,
    scaleFactor,
    byteSize,
    imageUrl: buildImageUrl(raw.id, updatedAt),
    rawImageUrl: buildRawImageUrl(raw.id, updatedAt),
    savedPath,
    starred,
    hasAnnotations,
    burnedInRedactions,
    ...(typeof raw.appName === "string" && raw.appName.length > 0 ? { appName: raw.appName } : {}),
    ...(typeof raw.windowTitle === "string" && raw.windowTitle.length > 0
      ? { windowTitle: raw.windowTitle }
      : {}),
    ...(typeof raw.ocrText === "string" ? { ocrText: raw.ocrText } : {}),
    tags,
  };

  return summary;
}

function parseIndexEntries(raw: unknown): {
  readonly items: readonly CaptureItemSummary[];
  readonly hadInvalidEntries: boolean;
} {
  let rawItems: unknown[] | null = null;
  if (isRecord(raw) && Array.isArray(raw.items)) {
    rawItems = raw.items;
  } else if (Array.isArray(raw)) {
    rawItems = raw;
  }

  if (!rawItems) {
    return { items: [], hadInvalidEntries: true };
  }

  const deduped = new Map<string, CaptureItemSummary>();
  let hadInvalidEntries = false;
  for (const entry of rawItems) {
    const normalized = normalizeSummary(entry);
    if (!normalized) {
      hadInvalidEntries = true;
      continue;
    }
    if (!deduped.has(normalized.id)) {
      deduped.set(normalized.id, normalized);
    } else {
      hadInvalidEntries = true;
    }
  }

  return {
    items: Array.from(deduped.values()),
    hadInvalidEntries,
  };
}

function isValidSnapDocument(value: unknown): value is SnapDocument {
  if (!isRecord(value)) return false;
  if (value.schemaVersion !== 1) return false;
  if (typeof value.id !== "string" || typeof value.createdAt !== "string") return false;
  if (!isRecord(value.source)) return false;
  if (
    !isFinitePositiveNumber(value.source.width) ||
    !isFinitePositiveNumber(value.source.height) ||
    !isFinitePositiveNumber(value.source.scaleFactor)
  ) {
    return false;
  }
  if (!isRecord(value.cropRect)) return false;
  if (
    !isFiniteNumber(value.cropRect.x) ||
    !isFiniteNumber(value.cropRect.y) ||
    !isFiniteNumber(value.cropRect.width) ||
    !isFiniteNumber(value.cropRect.height)
  ) {
    return false;
  }
  if (!isRecord(value.backdrop) || typeof value.backdrop.preset !== "string") return false;
  if (!isRecord(value.nodes) || !Array.isArray(value.nodeOrder)) return false;
  return true;
}

function buildFallbackDocument(item: CaptureItemSummary): SnapDocument {
  const source: SnapDocumentSource = {
    width: item.width,
    height: item.height,
    scaleFactor: item.scaleFactor,
    colorSpace: "srgb",
    ...(item.appName ? { appName: item.appName } : {}),
    ...(item.windowTitle ? { windowTitle: item.windowTitle } : {}),
  };
  const doc = createSnapDocument(item.id, source, item.createdAt);
  if (!item.burnedInRedactions) {
    return doc;
  }
  return {
    ...doc,
    burnedInRedactions: true,
  };
}

function matchesSearchQuery(item: CaptureItemSummary, needleLower: string): boolean {
  if (item.id.toLowerCase().includes(needleLower)) return true;
  if (item.ocrText && item.ocrText.toLowerCase().includes(needleLower)) return true;
  if (item.appName && item.appName.toLowerCase().includes(needleLower)) return true;
  if (item.windowTitle && item.windowTitle.toLowerCase().includes(needleLower)) return true;
  for (const tag of item.tags) {
    if (tag.toLowerCase().includes(needleLower)) return true;
  }
  return false;
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function writeFileAtomic(targetPath: string, data: Buffer | string): Promise<void> {
  const tmpPath = `${targetPath}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmpPath, data);
    await rename(tmpPath, targetPath);
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

export class CaptureLibraryStore {
  private readonly customBaseDir: string | null;
  private readonly maxAgeMs: number;
  private readonly maxItems: number;
  private readonly items = new Map<string, CaptureItemSummary>();
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(options: CaptureLibraryStoreOptions = {}) {
    this.customBaseDir = options.baseDir ?? null;
    this.maxAgeMs = Math.max(1, options.maxAgeDays ?? DEFAULT_MAX_AGE_DAYS) * MS_PER_DAY;
    this.maxItems = Math.max(1, options.maxItems ?? DEFAULT_MAX_ITEMS);
  }

  private getBaseDir(): string {
    return this.customBaseDir ?? join(app.getPath("userData"), "library");
  }

  private getCapturesDir(): string {
    return join(this.getBaseDir(), "captures");
  }

  private getIndexPath(): string {
    return join(this.getBaseDir(), "index.json");
  }

  private getIndexTmpPath(): string {
    return join(this.getBaseDir(), "index.json.tmp");
  }

  private getItemDir(itemId: string): string {
    return join(this.getCapturesDir(), itemId);
  }

  async init(): Promise<void> {
    await mkdir(this.getCapturesDir(), { recursive: true });
    this.items.clear();

    const indexPath = this.getIndexPath();
    let dirty = false;

    try {
      const rawText = await readFile(indexPath, "utf8");
      const parsed: unknown = JSON.parse(rawText);
      const { items, hadInvalidEntries } = parseIndexEntries(parsed);
      if (hadInvalidEntries) {
        dirty = true;
      }

      const existenceChecks = await Promise.all(
        items.map(async (item) => {
          const itemDir = this.getItemDir(item.id);
          const renderedPath = join(itemDir, "rendered.png");
          const exists = (await pathExists(itemDir)) && (await pathExists(renderedPath));
          return { item, exists };
        }),
      );

      for (const { item, exists } of existenceChecks) {
        if (exists) {
          this.items.set(item.id, item);
        } else {
          dirty = true;
        }
      }
    } catch {
      // Missing or corrupt index.json — start cleanly with an empty index
      dirty = await pathExists(indexPath);
    }

    const pruned = await this.pruneRetention();
    if (dirty || pruned) {
      await this.persistIndex();
    }
  }

  async createItem(input: CreateCaptureItemInput): Promise<CaptureItemSummary> {
    const id = randomUUID();
    const now = new Date().toISOString();
    const itemDir = this.getItemDir(id);
    await mkdir(itemDir, { recursive: true });

    const safeWidth = Math.max(1, Math.round(input.width));
    const safeHeight = Math.max(1, Math.round(input.height));
    const safeScale = input.scaleFactor > 0 ? input.scaleFactor : 1;

    const source: SnapDocumentSource = {
      width: safeWidth,
      height: safeHeight,
      scaleFactor: safeScale,
      colorSpace: "srgb",
      ...(input.appName ? { appName: input.appName } : {}),
      ...(input.windowTitle ? { windowTitle: input.windowTitle } : {}),
    };
    const initialDoc = createSnapDocument(id, source, now);

    await Promise.all([
      writeFileAtomic(join(itemDir, "raw.png"), input.pngBuffer),
      writeFileAtomic(join(itemDir, "rendered.png"), input.pngBuffer),
      writeFileAtomic(join(itemDir, "scene.json"), JSON.stringify(initialDoc, null, 2)),
    ]);

    const summary: CaptureItemSummary = {
      id,
      createdAt: now,
      updatedAt: now,
      width: safeWidth,
      height: safeHeight,
      scaleFactor: safeScale,
      byteSize: input.pngBuffer.byteLength,
      imageUrl: buildImageUrl(id, now),
      rawImageUrl: buildRawImageUrl(id, now),
      savedPath: input.savedPath,
      starred: false,
      hasAnnotations: false,
      burnedInRedactions: false,
      ...(input.appName ? { appName: input.appName } : {}),
      ...(input.windowTitle ? { windowTitle: input.windowTitle } : {}),
      ...(input.ocrText !== undefined ? { ocrText: input.ocrText } : {}),
      tags: [],
    };

    this.items.set(id, summary);
    await this.pruneRetention();
    await this.persistIndex();
    return summary;
  }

  listItems(query?: string): readonly CaptureItemSummary[] {
    const sorted = Array.from(this.items.values()).toSorted(compareItemsNewestFirst);
    const trimmed = query?.trim();
    if (!trimmed) {
      return sorted;
    }
    const needle = trimmed.toLowerCase();
    return sorted.filter((item) => matchesSearchQuery(item, needle));
  }

  getItem(itemId: string): CaptureItemSummary | null {
    return this.items.get(itemId) ?? null;
  }

  async getDocument(
    itemId: string,
  ): Promise<{ item: CaptureItemSummary; document: SnapDocument } | null> {
    if (!isSafeItemId(itemId)) return null;
    const item = this.items.get(itemId);
    if (!item) return null;

    const itemDir = this.getItemDir(itemId);
    const hasRendered = await pathExists(join(itemDir, "rendered.png"));
    const hasRaw = await pathExists(join(itemDir, "raw.png"));
    if (!hasRendered && !hasRaw) {
      return null;
    }

    const scenePath = join(itemDir, "scene.json");
    try {
      const rawScene = await readFile(scenePath, "utf8");
      const parsed: unknown = JSON.parse(rawScene);
      if (isValidSnapDocument(parsed)) {
        const document: SnapDocument =
          item.burnedInRedactions && !parsed.burnedInRedactions
            ? { ...parsed, id: itemId, burnedInRedactions: true }
            : { ...parsed, id: itemId };
        return { item, document };
      }
    } catch {
      // Fall back to reconstructed scene document if scene.json is missing or corrupt
    }

    return { item, document: buildFallbackDocument(item) };
  }

  async saveDocument(
    itemId: string,
    document: SnapDocument,
    renderedPngBytes: Buffer,
  ): Promise<CaptureItemSummary | null> {
    if (!isSafeItemId(itemId)) return null;
    const existing = this.items.get(itemId);
    if (!existing) return null;

    const itemDir = this.getItemDir(itemId);
    await mkdir(itemDir, { recursive: true });

    const burnedInRedactions = existing.burnedInRedactions || Boolean(document.burnedInRedactions);
    const nextDocument: SnapDocument = {
      ...document,
      id: itemId,
      burnedInRedactions,
    };

    await Promise.all([
      writeFileAtomic(join(itemDir, "scene.json"), JSON.stringify(nextDocument, null, 2)),
      writeFileAtomic(join(itemDir, "rendered.png"), renderedPngBytes),
    ]);

    const updatedAt = nextTimestamp(existing.updatedAt);
    const updated: CaptureItemSummary = {
      ...existing,
      updatedAt,
      byteSize: renderedPngBytes.byteLength,
      imageUrl: buildImageUrl(itemId, updatedAt),
      rawImageUrl: buildRawImageUrl(itemId, updatedAt),
      hasAnnotations: computeHasAnnotations(nextDocument),
      burnedInRedactions,
    };

    this.items.set(itemId, updated);
    await this.persistIndex();
    return updated;
  }

  async burnInRedactions(
    itemId: string,
    document: SnapDocument,
    burnedPngBytes: Buffer,
  ): Promise<CaptureItemSummary | null> {
    if (!isSafeItemId(itemId)) return null;
    const existing = this.items.get(itemId);
    if (!existing) return null;

    const itemDir = this.getItemDir(itemId);
    await mkdir(itemDir, { recursive: true });

    const nextDocument: SnapDocument = {
      ...document,
      id: itemId,
      burnedInRedactions: true,
    };

    await Promise.all([
      writeFileAtomic(join(itemDir, "raw.png"), burnedPngBytes),
      writeFileAtomic(join(itemDir, "rendered.png"), burnedPngBytes),
      writeFileAtomic(join(itemDir, "scene.json"), JSON.stringify(nextDocument, null, 2)),
    ]);

    const updatedAt = nextTimestamp(existing.updatedAt);
    const updated: CaptureItemSummary = {
      ...existing,
      updatedAt,
      byteSize: burnedPngBytes.byteLength,
      imageUrl: buildImageUrl(itemId, updatedAt),
      rawImageUrl: buildRawImageUrl(itemId, updatedAt),
      hasAnnotations: computeHasAnnotations(nextDocument),
      burnedInRedactions: true,
    };

    this.items.set(itemId, updated);
    await this.persistIndex();
    return updated;
  }

  async updateOcrText(itemId: string, ocrText: string): Promise<CaptureItemSummary | null> {
    const existing = this.items.get(itemId);
    if (!existing) return null;

    const updatedAt = nextTimestamp(existing.updatedAt);
    const updated: CaptureItemSummary = {
      ...existing,
      updatedAt,
      imageUrl: buildImageUrl(itemId, updatedAt),
      rawImageUrl: buildRawImageUrl(itemId, updatedAt),
      ocrText,
    };

    this.items.set(itemId, updated);
    await this.persistIndex();
    return updated;
  }

  async updateSavedPath(itemId: string, savedPath: string): Promise<CaptureItemSummary | null> {
    const existing = this.items.get(itemId);
    if (!existing) return null;

    const updatedAt = nextTimestamp(existing.updatedAt);
    const updated: CaptureItemSummary = {
      ...existing,
      updatedAt,
      imageUrl: buildImageUrl(itemId, updatedAt),
      rawImageUrl: buildRawImageUrl(itemId, updatedAt),
      savedPath,
    };

    this.items.set(itemId, updated);
    await this.persistIndex();
    return updated;
  }

  async toggleStar(itemId: string): Promise<CaptureItemSummary | null> {
    const existing = this.items.get(itemId);
    if (!existing) return null;

    const updatedAt = nextTimestamp(existing.updatedAt);
    const updated: CaptureItemSummary = {
      ...existing,
      updatedAt,
      imageUrl: buildImageUrl(itemId, updatedAt),
      rawImageUrl: buildRawImageUrl(itemId, updatedAt),
      starred: !existing.starred,
    };

    this.items.set(itemId, updated);
    await this.persistIndex();
    return updated;
  }

  async deleteItem(itemId: string): Promise<boolean> {
    if (!isSafeItemId(itemId) || !this.items.has(itemId)) {
      return false;
    }

    this.items.delete(itemId);
    await rm(this.getItemDir(itemId), { recursive: true, force: true }).catch(() => undefined);
    await this.persistIndex();
    return true;
  }

  async readImageBuffer(itemId: string, variant: "rendered" | "raw"): Promise<Buffer | null> {
    const filePath = this.getImageFilePath(itemId, variant);
    if (!filePath) return null;
    try {
      return await readFile(filePath);
    } catch {
      return null;
    }
  }

  getImageFilePath(itemId: string, variant: "rendered" | "raw"): string | null {
    if (!isSafeItemId(itemId) || !this.items.has(itemId)) {
      return null;
    }
    const fileName = variant === "raw" ? "raw.png" : "rendered.png";
    return join(this.getItemDir(itemId), fileName);
  }

  private async pruneRetention(): Promise<boolean> {
    const sorted = Array.from(this.items.values()).toSorted(compareItemsNewestFirst);
    const cutoffMs = Date.now() - this.maxAgeMs;
    const toRemove = new Set<string>();

    for (const item of sorted) {
      if (item.starred) continue;
      const createdMs = Date.parse(item.createdAt);
      if (Number.isFinite(createdMs) && createdMs < cutoffMs) {
        toRemove.add(item.id);
      }
    }

    let remainingCount = sorted.length - toRemove.size;
    if (remainingCount > this.maxItems) {
      for (let i = sorted.length - 1; i >= 0 && remainingCount > this.maxItems; i -= 1) {
        const item = sorted[i];
        if (!item || item.starred || toRemove.has(item.id)) continue;
        toRemove.add(item.id);
        remainingCount -= 1;
      }
    }

    if (toRemove.size === 0) {
      return false;
    }

    const deletions: Promise<void>[] = [];
    for (const itemId of toRemove) {
      this.items.delete(itemId);
      deletions.push(
        rm(this.getItemDir(itemId), { recursive: true, force: true }).catch(() => undefined),
      );
    }
    await Promise.all(deletions);
    return true;
  }

  private persistIndex(): Promise<void> {
    const run = async (): Promise<void> => {
      const baseDir = this.getBaseDir();
      await mkdir(baseDir, { recursive: true });
      const payload: LibraryIndexFile = {
        version: 1,
        items: Array.from(this.items.values()).toSorted(compareItemsNewestFirst),
      };
      const tmpPath = this.getIndexTmpPath();
      const indexPath = this.getIndexPath();
      await writeFile(tmpPath, JSON.stringify(payload, null, 2), "utf8");
      await rename(tmpPath, indexPath);
    };

    const next = this.writeQueue.then(run, run);
    this.writeQueue = next.catch(() => undefined);
    return next;
  }
}
