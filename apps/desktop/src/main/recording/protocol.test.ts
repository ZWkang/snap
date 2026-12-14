import assert from "node:assert/strict";
import { createReadStream, type ReadStream } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  buildWeakEtag,
  createMediaProtocolHandler,
  MEDIA_SCHEME,
  parseByteRangeHeader,
  SessionFrameStore,
  type MediaFileResolver,
  type MediaVariant,
} from "../protocol-core";

describe("snap-media:// streaming protocol and Range 206", () => {
  it("parses standard, open-ended, suffix, clamped, and unsatisfiable byte ranges", () => {
    assert.deepEqual(parseByteRangeHeader(null, 100), { kind: "none" });
    assert.deepEqual(parseByteRangeHeader("", 100), { kind: "none" });

    assert.deepEqual(parseByteRangeHeader("bytes=0-9", 100), {
      kind: "single",
      range: { start: 0, end: 9 },
    });
    assert.deepEqual(parseByteRangeHeader("bytes=90-", 100), {
      kind: "single",
      range: { start: 90, end: 99 },
    });
    assert.deepEqual(parseByteRangeHeader("bytes=-15", 100), {
      kind: "single",
      range: { start: 85, end: 99 },
    });
    assert.deepEqual(parseByteRangeHeader("bytes=-500", 100), {
      kind: "single",
      range: { start: 0, end: 99 },
    });
    // End past EOF clamps to totalBytes - 1 per RFC 9110
    assert.deepEqual(parseByteRangeHeader("bytes=50-999", 100), {
      kind: "single",
      range: { start: 50, end: 99 },
    });

    // Unsatisfiable or unsupported forms -> 416
    assert.deepEqual(parseByteRangeHeader("bytes=100-120", 100), { kind: "unsatisfiable" });
    assert.deepEqual(parseByteRangeHeader("bytes=20-10", 100), { kind: "unsatisfiable" });
    assert.deepEqual(parseByteRangeHeader("bytes=-0", 100), { kind: "unsatisfiable" });
    assert.deepEqual(parseByteRangeHeader("bytes=-", 100), { kind: "unsatisfiable" });
    assert.deepEqual(parseByteRangeHeader("bytes=0-1, 4-5", 100), { kind: "unsatisfiable" });
    assert.deepEqual(parseByteRangeHeader("items=0-5", 100), { kind: "unsatisfiable" });
    assert.deepEqual(parseByteRangeHeader("bytes=0-1", 0), { kind: "unsatisfiable" });
  });

  it("streams GET/HEAD with 200, 206 Partial Content, 416, ETag/304, and variant whitelist", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "snap-proto-test-"));
    try {
      const videoPath = join(workDir, "raw.mp4");
      const posterPath = join(workDir, "poster.jpg");
      const videoBytes = Buffer.from("0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ");
      const posterBytes = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
      await writeFile(videoPath, videoBytes);
      await writeFile(posterPath, posterBytes);

      const sessionStore = new SessionFrameStore();
      const resolver: MediaFileResolver = {
        resolveMediaFilePath(itemId: string, variant: MediaVariant): string | null {
          if (itemId !== "vid-1") return null;
          if (variant === "video") return videoPath;
          if (variant === "poster") return posterPath;
          return null;
        },
      };

      const handler = createMediaProtocolHandler(sessionStore, resolver);

      // 1) Rejects disallowed methods
      const postRes = await handler(
        new Request(`${MEDIA_SCHEME}://item/vid-1/video`, { method: "POST" }),
      );
      assert.equal(postRes.status, 405);

      // 2) Rejects unknown variant outside whitelist (blocks arbitrary path access)
      const badVariantRes = await handler(new Request(`${MEDIA_SCHEME}://item/vid-1/secrets`));
      assert.equal(badVariantRes.status, 400);

      // 3) Full HEAD request returns exact metadata with empty body
      const headRes = await handler(
        new Request(`${MEDIA_SCHEME}://item/vid-1/video`, { method: "HEAD" }),
      );
      assert.equal(headRes.status, 200);
      assert.equal(headRes.headers.get("accept-ranges"), "bytes");
      assert.equal(headRes.headers.get("content-type"), "video/mp4");
      assert.equal(headRes.headers.get("content-length"), String(videoBytes.byteLength));
      const etag = headRes.headers.get("etag");
      assert.ok(etag && etag.startsWith('W/"'));
      assert.equal((await headRes.arrayBuffer()).byteLength, 0);

      // 4) Conditional If-None-Match returns 304 Not Modified
      const notModifiedRes = await handler(
        new Request(`${MEDIA_SCHEME}://item/vid-1/video`, {
          headers: { "If-None-Match": etag },
        }),
      );
      assert.equal(notModifiedRes.status, 304);

      // 5) Range 206 Partial Content returns exact slice and headers
      const rangeRes = await handler(
        new Request(`${MEDIA_SCHEME}://item/vid-1/video`, {
          headers: { Range: "bytes=10-19" },
        }),
      );
      assert.equal(rangeRes.status, 206);
      assert.equal(rangeRes.headers.get("accept-ranges"), "bytes");
      assert.equal(rangeRes.headers.get("content-range"), `bytes 10-19/${videoBytes.byteLength}`);
      assert.equal(rangeRes.headers.get("content-length"), "10");
      assert.equal(await rangeRes.text(), "ABCDEFGHIJ");

      // 6) HEAD with Range returns 206 with exact Content-Length and empty body
      const headRangeRes = await handler(
        new Request(`${MEDIA_SCHEME}://item/vid-1/video`, {
          method: "HEAD",
          headers: { Range: "bytes=-6" },
        }),
      );
      assert.equal(headRangeRes.status, 206);
      assert.equal(
        headRangeRes.headers.get("content-range"),
        `bytes ${videoBytes.byteLength - 6}-${videoBytes.byteLength - 1}/${videoBytes.byteLength}`,
      );
      assert.equal(headRangeRes.headers.get("content-length"), "6");
      assert.equal((await headRangeRes.arrayBuffer()).byteLength, 0);

      // 7) Out-of-bounds Range returns 416 Range Not Satisfiable
      const invalidRangeRes = await handler(
        new Request(`${MEDIA_SCHEME}://item/vid-1/video`, {
          headers: { Range: "bytes=999-1200" },
        }),
      );
      assert.equal(invalidRangeRes.status, 416);
      assert.equal(
        invalidRangeRes.headers.get("content-range"),
        `bytes */${videoBytes.byteLength}`,
      );

      // 8) Poster variant returns image/jpeg
      const posterRes = await handler(new Request(`${MEDIA_SCHEME}://item/vid-1/poster`));
      assert.equal(posterRes.status, 200);
      assert.equal(posterRes.headers.get("content-type"), "image/jpeg");
      assert.deepEqual(Buffer.from(await posterRes.arrayBuffer()), posterBytes);
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("immediately destroys the underlying fs.ReadStream when request AbortSignal aborts", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "snap-proto-abort-"));
    try {
      const largeFile = join(workDir, "raw.mp4");
      await writeFile(largeFile, Buffer.alloc(256 * 1024, 0x41));

      const createdStreams: ReadStream[] = [];
      let destroyCalled = false;

      const handler = createMediaProtocolHandler(
        new SessionFrameStore(),
        {
          resolveMediaFilePath: () => largeFile,
        },
        {
          streamFactory: (filePath, opts) => {
            const stream = createReadStream(filePath, {
              ...opts,
              highWaterMark: 4096,
            });
            createdStreams.push(stream);
            const origDestroy = stream.destroy.bind(stream);
            stream.destroy = ((error?: Error) => {
              destroyCalled = true;
              return origDestroy(error);
            }) as typeof stream.destroy;
            return stream;
          },
        },
      );

      const abortController = new AbortController();
      const response = await handler(
        new Request(`${MEDIA_SCHEME}://item/vid-large/video`, {
          headers: { Range: "bytes=0-262143" },
          signal: abortController.signal,
        }),
      );

      assert.equal(response.status, 206);
      assert.equal(createdStreams.length, 1);
      const stream = createdStreams[0]!;
      abortController.abort();

      assert.equal(destroyCalled, true);
      assert.equal(stream.destroyed, true);
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("builds stable weak ETags from file size and mtime", () => {
    const tag1 = buildWeakEtag(4096, 1_700_000_000_123);
    const tag2 = buildWeakEtag(4096, 1_700_000_000_123);
    const tag3 = buildWeakEtag(4097, 1_700_000_000_123);
    assert.equal(tag1, tag2);
    assert.notEqual(tag1, tag3);
    assert.match(tag1, /^W\/"[0-9a-f]+-[0-9a-f]+"$/);
  });
});
