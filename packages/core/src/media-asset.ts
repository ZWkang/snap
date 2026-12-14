export type MediaKind = "image" | "video" | "gif";

export interface VideoAssetMeta {
  readonly durationMs: number;
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly codec: string;
  readonly hasSystemAudio: boolean;
  readonly hasMicAudio: boolean;
  readonly byteSize: number;
  readonly posterPath?: string | null;
}

export interface MediaAssetLike {
  readonly mediaKind?: MediaKind | string | null;
  readonly kind?: MediaKind | string | null;
}

export function normalizeMediaKind(value: unknown): MediaKind {
  if (value === "video" || value === "gif" || value === "image") {
    return value;
  }
  return "image";
}

export function isVideoAsset(asset: MediaAssetLike | MediaKind | null | undefined): boolean {
  if (asset === null || asset === undefined) {
    return false;
  }
  const raw = typeof asset === "string" ? asset : (asset.mediaKind ?? asset.kind);
  const kind = normalizeMediaKind(raw);
  return kind === "video" || kind === "gif";
}

export function isGifAsset(asset: MediaAssetLike | MediaKind | null | undefined): boolean {
  if (asset === null || asset === undefined) {
    return false;
  }
  const raw = typeof asset === "string" ? asset : (asset.mediaKind ?? asset.kind);
  return normalizeMediaKind(raw) === "gif";
}
