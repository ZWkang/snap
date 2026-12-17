import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import {
  MAX_MCP_IMAGE_BYTES,
  MAX_RPC_MESSAGE_BYTES,
  SnapMcpServer,
  type JsonRpcResponse,
} from "./mcp";

const SAMPLE_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "snap-mcp-"));
  tempDirs.push(dir);
  return dir;
}

async function seedLibrary(libraryDir: string): Promise<string> {
  await mkdir(join(libraryDir, "captures", "cap_img1"), { recursive: true });
  await mkdir(join(libraryDir, "captures", "cap_vid1"), { recursive: true });
  await writeFile(
    join(libraryDir, "captures", "cap_img1", "rendered.png"),
    Buffer.from(SAMPLE_PNG_BASE64, "base64"),
  );
  await writeFile(
    join(libraryDir, "captures", "cap_img1", "raw.png"),
    Buffer.from(SAMPLE_PNG_BASE64, "base64"),
  );
  await writeFile(join(libraryDir, "captures", "cap_vid1", "poster.jpg"), Buffer.from("fake-jpg"));
  await writeFile(join(libraryDir, "captures", "cap_vid1", "raw.mp4"), Buffer.from("fake-mp4"));

  const indexContent = JSON.stringify(
    {
      version: 2,
      items: [
        {
          id: "cap_img1",
          createdAt: "2026-12-18T02:00:00.000Z",
          updatedAt: "2026-12-18T02:00:00.000Z",
          mediaKind: "image",
          width: 1200,
          height: 800,
          scaleFactor: 2,
          byteSize: 67,
          starred: true,
          savedPath: null,
          appName: "Ghostty",
          windowTitle: "deploy.sh",
          ocrText: "ERROR: failed to bind port 8080\nRetry in 3s",
          tags: ["terminal", "error"],
        },
        {
          id: "cap_vid1",
          createdAt: "2026-12-18T01:00:00.000Z",
          updatedAt: "2026-12-18T01:00:00.000Z",
          mediaKind: "video",
          width: 1920,
          height: 1080,
          scaleFactor: 1,
          byteSize: 1024,
          starred: false,
          savedPath: null,
          appName: "Arc",
          windowTitle: "Release Notes",
          tags: ["demo"],
          durationMs: 4200,
        },
      ],
    },
    null,
    2,
  );
  await writeFile(join(libraryDir, "index.json"), indexContent, "utf8");
  return indexContent;
}

async function runStdioSession(
  libraryDir: string,
  messages: readonly string[],
): Promise<{ readonly responses: readonly JsonRpcResponse[]; readonly errors: readonly string[] }> {
  const input = new PassThrough();
  const output = new PassThrough();
  const errors: string[] = [];
  let stdoutText = "";
  output.on("data", (chunk) => {
    stdoutText += chunk.toString("utf8");
  });

  const server = new SnapMcpServer({
    libraryDir,
    logError: (msg) => errors.push(msg),
  });
  const done = server.serveStreams(input, output);
  for (const msg of messages) {
    input.write(`${msg}\n`);
  }
  input.end();
  await done;

  const responses = stdoutText
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l) as JsonRpcResponse);
  return { responses, errors };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("SnapMcpServer", () => {
  test("handles initialize, notifications, ping, tools, and resources over NDJSON stdio without mutating library", async () => {
    const libraryDir = await makeTempDir();
    const originalIndex = await seedLibrary(libraryDir);

    const { responses, errors } = await runStdioSession(libraryDir, [
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2024-11-05" },
      }),
      // Notification without id MUST NOT produce a response
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }),
      JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "list_captures", arguments: { kind: "image", limit: 10 } },
      }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "get_capture", arguments: { itemId: "cap_img1" } },
      }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: { name: "search_ocr", arguments: { query: "port 8080" } },
      }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: {
          name: "read_capture_image",
          arguments: { itemId: "cap_img1", variant: "rendered" },
        },
      }),
      JSON.stringify({ jsonrpc: "2.0", id: 8, method: "resources/list" }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 9,
        method: "resources/read",
        params: { uri: "snap://captures/recent" },
      }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 10,
        method: "resources/read",
        params: { uri: "snap://captures/cap_img1" },
      }),
    ]);

    expect(errors).toEqual([]);
    expect(responses).toHaveLength(10);
    expect(responses.map((r) => r.id)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);

    const initResult = responses[0]?.result as { serverInfo: { name: string } };
    expect(initResult.serverInfo.name).toBe("snap-mcp");

    const toolsResult = responses[2]?.result as { tools: Array<{ name: string }> };
    expect(toolsResult.tools.map((t) => t.name)).toEqual([
      "list_captures",
      "get_capture",
      "search_ocr",
      "read_capture_image",
    ]);

    const listCall = responses[3]?.result as { content: Array<{ text: string }> };
    const listData = JSON.parse(listCall.content[0]!.text) as {
      returned: number;
      items: Array<{ id: string }>;
    };
    expect(listData.returned).toBe(1);
    expect(listData.items[0]?.id).toBe("cap_img1");

    const getCall = responses[4]?.result as { content: Array<{ text: string }> };
    const getData = JSON.parse(getCall.content[0]!.text) as {
      id: string;
      files: { rendered?: string; raw?: string };
    };
    expect(getData.id).toBe("cap_img1");
    expect(getData.files.rendered).toContain("rendered.png");
    expect(getData.files.raw).toContain("raw.png");

    const ocrCall = responses[5]?.result as { content: Array<{ text: string }> };
    const ocrData = JSON.parse(ocrCall.content[0]!.text) as {
      count: number;
      matches: Array<{ id: string; snippets: string[] }>;
    };
    expect(ocrData.count).toBe(1);
    expect(ocrData.matches[0]?.id).toBe("cap_img1");
    expect(ocrData.matches[0]?.snippets[0]).toContain("port 8080");

    const imgCall = responses[6]?.result as {
      content: Array<{ type: string; data: string; mimeType: string }>;
    };
    expect(imgCall.content[0]?.type).toBe("image");
    expect(imgCall.content[0]?.mimeType).toBe("image/png");
    expect(imgCall.content[0]?.data).toBe(SAMPLE_PNG_BASE64);

    const resourcesList = responses[7]?.result as { resources: Array<{ uri: string }> };
    expect(resourcesList.resources.some((r) => r.uri === "snap://captures/recent")).toBe(true);
    expect(resourcesList.resources.some((r) => r.uri === "snap://captures/cap_img1")).toBe(true);

    const recentRead = responses[8]?.result as { contents: Array<{ text: string }> };
    expect(JSON.parse(recentRead.contents[0]!.text).count).toBe(2);

    const itemRead = responses[9]?.result as { contents: Array<{ text: string }> };
    expect(JSON.parse(itemRead.contents[0]!.text).id).toBe("cap_img1");

    // Read-only invariant: index.json must be byte-for-byte untouched
    expect(await readFile(join(libraryDir, "index.json"), "utf8")).toBe(originalIndex);
  });

  test("rejects path traversal, symlink escape outside libraryDir, and oversized images", async () => {
    const parentDir = await makeTempDir();
    const libraryDir = join(parentDir, "library");
    const secretFile = join(parentDir, "secret.txt");
    await writeFile(secretFile, "TOP_SECRET_DATA", "utf8");
    await mkdir(join(libraryDir, "captures", "cap_symlink"), { recursive: true });
    await mkdir(join(libraryDir, "captures", "cap_huge"), { recursive: true });
    await symlink(secretFile, join(libraryDir, "captures", "cap_symlink", "rendered.png"));
    await writeFile(
      join(libraryDir, "captures", "cap_huge", "rendered.png"),
      Buffer.alloc(MAX_MCP_IMAGE_BYTES + 16),
    );
    await writeFile(
      join(libraryDir, "index.json"),
      JSON.stringify({
        version: 2,
        items: [
          {
            id: "cap_symlink",
            createdAt: "2026-12-18T00:00:00.000Z",
            updatedAt: "2026-12-18T00:00:00.000Z",
            mediaKind: "image",
            width: 100,
            height: 100,
            scaleFactor: 1,
            byteSize: 15,
            starred: false,
            savedPath: null,
            tags: [],
          },
          {
            id: "cap_huge",
            createdAt: "2026-12-18T00:00:00.000Z",
            updatedAt: "2026-12-18T00:00:00.000Z",
            mediaKind: "image",
            width: 4000,
            height: 4000,
            scaleFactor: 2,
            byteSize: MAX_MCP_IMAGE_BYTES + 16,
            starred: false,
            savedPath: null,
            tags: [],
          },
        ],
      }),
      "utf8",
    );

    const { responses } = await runStdioSession(libraryDir, [
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "get_capture", arguments: { itemId: "../../secret" } },
      }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "read_capture_image", arguments: { itemId: "cap_symlink" } },
      }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "read_capture_image", arguments: { itemId: "cap_huge" } },
      }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "resources/read",
        params: { uri: "snap://captures/../secret.txt" },
      }),
    ]);

    expect((responses[0]?.result as { isError?: boolean } | undefined)?.isError).toBe(true);
    expect((responses[1]?.result as { isError?: boolean } | undefined)?.isError).toBe(true);
    expect((responses[2]?.result as { isError?: boolean } | undefined)?.isError).toBe(true);
    expect(responses[3]?.error?.code).toBe(-32602);
  });

  test("stays resilient and strictly read-only when index.json is corrupt", async () => {
    const libraryDir = await makeTempDir();
    const corruptContent = "{corrupt-json!!!";
    await writeFile(join(libraryDir, "index.json"), corruptContent, "utf8");

    const { responses, errors } = await runStdioSession(libraryDir, [
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "list_captures", arguments: {} },
      }),
    ]);

    expect(errors.length).toBeGreaterThan(0);
    const callResult = responses[0]?.result as { content: Array<{ text: string }> };
    const parsed = JSON.parse(callResult.content[0]!.text) as {
      returned: number;
      warning?: string;
    };
    expect(parsed.returned).toBe(0);
    expect(parsed.warning).toContain("corrupt");

    // Must never overwrite or delete corrupt index.json
    expect(await readFile(join(libraryDir, "index.json"), "utf8")).toBe(corruptContent);
  });

  test("processes coalesced valid NDJSON lines whose combined size exceeds 1 MB", async () => {
    const libraryDir = await makeTempDir();
    await seedLibrary(libraryDir);

    const input = new PassThrough();
    const output = new PassThrough();
    const errors: string[] = [];
    let stdoutText = "";
    output.on("data", (chunk) => {
      stdoutText += chunk.toString("utf8");
    });

    const server = new SnapMcpServer({
      libraryDir,
      logError: (msg) => errors.push(msg),
    });
    const done = server.serveStreams(input, output);

    const pad = "a".repeat(600 * 1024);
    const line1 = `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", params: { pad } })}\n`;
    const line2 = `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping", params: { pad } })}\n`;
    const combined = Buffer.from(line1 + line2, "utf8");
    expect(combined.byteLength).toBeGreaterThan(MAX_RPC_MESSAGE_BYTES);

    input.write(combined);
    input.end();
    await done;

    const responses = stdoutText
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => JSON.parse(l) as JsonRpcResponse);

    expect(errors).toEqual([]);
    expect(responses).toEqual([
      { jsonrpc: "2.0", id: 1, result: {} },
      { jsonrpc: "2.0", id: 2, result: {} },
    ]);
  });

  test("recovers cleanly from multi-chunk oversized lines without spurious -32700 parse errors", async () => {
    const libraryDir = await makeTempDir();
    await seedLibrary(libraryDir);

    const input = new PassThrough();
    const output = new PassThrough();
    const errors: string[] = [];
    let stdoutText = "";
    output.on("data", (chunk) => {
      stdoutText += chunk.toString("utf8");
    });

    const server = new SnapMcpServer({
      libraryDir,
      logError: (msg) => errors.push(msg),
    });
    const done = server.serveStreams(input, output);

    // Oversized line split across 3 chunks, followed immediately by a valid ping in chunk 3
    input.write("x".repeat(600 * 1024));
    input.write("y".repeat(600 * 1024));
    input.write(
      `${"z".repeat(200 * 1024)}\n${JSON.stringify({ jsonrpc: "2.0", id: 42, method: "ping" })}\n`,
    );
    // Trailing unterminated oversized line cut off at EOF (must emit one -32600 and drop remainder on end)
    input.write("p".repeat(600 * 1024));
    input.write("q".repeat(600 * 1024));
    input.write("r".repeat(100 * 1024));
    input.end();
    await done;

    const responses = stdoutText
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => JSON.parse(l) as JsonRpcResponse);

    expect(responses).toHaveLength(3);
    expect(responses[0]?.id).toBeNull();
    expect(responses[0]?.error?.code).toBe(-32600);
    expect(responses[1]).toEqual({ jsonrpc: "2.0", id: 42, result: {} });
    expect(responses[2]?.id).toBeNull();
    expect(responses[2]?.error?.code).toBe(-32600);
    expect(responses.some((r) => r.error?.code === -32700)).toBe(false);
    expect(errors).toHaveLength(2);
  });

  test("preserves strict response ordering for -32600 behind an in-flight async tool call", async () => {
    const libraryDir = await makeTempDir();
    await seedLibrary(libraryDir);

    const input = new PassThrough();
    const output = new PassThrough();
    let stdoutText = "";
    output.on("data", (chunk) => {
      stdoutText += chunk.toString("utf8");
    });

    const server = new SnapMcpServer({
      libraryDir,
      logError: () => undefined,
    });
    const done = server.serveStreams(input, output);

    const asyncToolCall = JSON.stringify({
      jsonrpc: "2.0",
      id: "async-1",
      method: "tools/call",
      params: { name: "read_capture_image", arguments: { itemId: "cap_img1" } },
    });
    const oversized = "m".repeat(MAX_RPC_MESSAGE_BYTES + 256);
    const trailingPing = JSON.stringify({ jsonrpc: "2.0", id: "after-2", method: "ping" });

    input.write(`${asyncToolCall}\n${oversized}\n${trailingPing}\n`);
    input.end();
    await done;

    const responses = stdoutText
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => JSON.parse(l) as JsonRpcResponse);

    expect(responses).toHaveLength(3);
    expect(responses[0]?.id).toBe("async-1");
    expect(responses[0]?.error).toBeUndefined();
    expect(responses[1]?.id).toBeNull();
    expect(responses[1]?.error?.code).toBe(-32600);
    expect(responses[2]).toEqual({ jsonrpc: "2.0", id: "after-2", result: {} });
  });
});
