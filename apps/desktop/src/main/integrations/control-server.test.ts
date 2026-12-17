import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { createConnection, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import type { ControlItemSummary, ControlProtocolResponse } from "@snap/core";
import {
  ControlServer,
  MAX_CONTROL_LINE_BYTES,
  validateControlProtocolRequest,
  type ControlServerHandlers,
} from "./control-server";
import { resolveControlSocketPath, SNAP_CONTROL_SOCKET_ENV } from "./socket-path";

const tempDirs: string[] = [];
const activeServers: Array<ControlServer | Server> = [];

async function makeTempSocketPath(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "snap-ctl-"));
  tempDirs.push(dir);
  return join(dir, "c.sock");
}

function sendRaw(socketPath: string, payload: string): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const client = createConnection({ path: socketPath });
    let data = "";
    client.on("connect", () => {
      client.end(payload);
    });
    client.on("data", (chunk) => {
      data += chunk.toString("utf8");
    });
    client.on("error", reject);
    client.on("end", () => {
      const lines = data
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);
      resolve(lines);
    });
  });
}

function createSampleItem(id: string): ControlItemSummary {
  return {
    id,
    createdAt: "2026-12-18T00:00:00.000Z",
    updatedAt: "2026-12-18T00:00:00.000Z",
    mediaKind: "image",
    width: 800,
    height: 600,
    scaleFactor: 2,
    byteSize: 4096,
    starred: false,
    savedPath: null,
    filePath: `/tmp/${id}.png`,
    appName: "Ghostty",
    windowTitle: "terminal",
    ocrText: "hello world",
    tags: ["cli"],
  };
}

function createMockHandlers(): ControlServerHandlers {
  const items = [createSampleItem("cap_1"), createSampleItem("cap_2")];
  return {
    getStatus: (socketPath) => ({
      appName: "snap",
      version: "0.1.0",
      platform: process.platform,
      pid: process.pid,
      libraryDir: "/tmp/library",
      socketPath,
      itemCount: items.length,
      cliSocketEnabled: true,
      urlSchemeEnabled: true,
    }),
    capture: async (opts) => ({ ok: true, error: opts.mode === "scroll" ? undefined : undefined }),
    ocr: async (opts) => ({
      ok: true,
      itemId: opts.itemId ?? "cap_1",
      text: "hello world",
      lineCount: 1,
    }),
    list: ({ query, limit }) => {
      let filtered = items;
      if (query) {
        const needle = query.toLowerCase();
        filtered = filtered.filter(
          (item) =>
            item.id.toLowerCase().includes(needle) ||
            (item.ocrText?.toLowerCase().includes(needle) ?? false),
        );
      }
      return limit ? filtered.slice(0, limit) : filtered;
    },
    get: (itemId) => items.find((item) => item.id === itemId) ?? null,
    open: async (itemId) => ({ ok: true, itemId }),
    pin: async (itemId) => ({ ok: true, itemId, pinId: `pin_${itemId}` }),
  };
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop();
    if (!srv) continue;
    if (srv instanceof ControlServer) {
      await srv.stop();
    } else {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("resolveControlSocketPath", () => {
  it("honors SNAP_CONTROL_SOCKET env override and platform defaults", () => {
    assert.equal(
      resolveControlSocketPath({ env: { [SNAP_CONTROL_SOCKET_ENV]: "/custom/snap.sock" } }),
      "/custom/snap.sock",
    );
    assert.equal(
      resolveControlSocketPath({ platform: "darwin", homeDir: "/Users/alice", env: {} }),
      "/Users/alice/Library/Application Support/snap/control.sock",
    );
    assert.equal(
      resolveControlSocketPath({
        platform: "linux",
        homeDir: "/home/alice",
        env: { XDG_CONFIG_HOME: "/home/alice/.cfg" },
      }),
      "/home/alice/.cfg/snap/control.sock",
    );
    const winPipe = resolveControlSocketPath({
      platform: "win32",
      userDataDir: "C:\\Users\\Alice\\AppData\\Roaming\\snap",
      env: {},
    });
    assert.match(winPipe, /^\\\\\.\\pipe\\snap-control-[0-9a-f]{16}$/);

    const expectedDigest = createHash("sha256")
      .update("c:\\users\\alice\\appdata\\roaming\\snap")
      .digest("hex")
      .slice(0, 16);
    assert.equal(winPipe, `\\\\.\\pipe\\snap-control-${expectedDigest}`);

    for (const variant of [
      "c:/users/alice/appdata/roaming/snap/",
      "C:\\Users\\ALICE\\AppData\\Roaming\\snap\\\\",
      "C:/Users/Alice/AppData/Roaming\\snap\\",
      "C:\\Users\\Alice\\AppData\\Roaming/snap",
    ]) {
      assert.equal(
        resolveControlSocketPath({
          platform: "win32",
          userDataDir: variant,
          env: {},
        }),
        winPipe,
      );
    }
  });
});

describe("validateControlProtocolRequest", () => {
  it("rejects malformed payloads, unsafe itemId, and unknown actions", () => {
    assert.equal(validateControlProtocolRequest(null).ok, false);
    assert.equal(
      validateControlProtocolRequest({ command: { action: "delete", itemId: "a" } }).ok,
      false,
    );
    assert.equal(
      validateControlProtocolRequest({ command: { action: "get", itemId: "../bad" } }).ok,
      false,
    );
    assert.equal(
      validateControlProtocolRequest({ command: { action: "capture", mode: "nope" } }).ok,
      false,
    );
    assert.equal(
      validateControlProtocolRequest({ command: { action: "list", limit: -5 } }).ok,
      false,
    );
  });
});

describe("ControlServer", () => {
  it("listens with 0600 permissions, handles all NDJSON commands, and cleans up on stop", async () => {
    const socketPath = await makeTempSocketPath();
    const server = new ControlServer({ socketPath, handlers: createMockHandlers() });
    activeServers.push(server);

    const started = await server.start();
    assert.equal(started, true);
    assert.equal(server.isListening(), true);

    if (process.platform !== "win32") {
      const info = await stat(socketPath);
      assert.equal(info.mode & 0o777, 0o600);
    }

    const lines = await sendRaw(
      socketPath,
      [
        JSON.stringify({ id: "1", command: { action: "status" } }),
        JSON.stringify({ id: "2", command: { action: "list", limit: 1 } }),
        JSON.stringify({ id: "3", command: { action: "get", itemId: "cap_1" } }),
        JSON.stringify({ id: "4", command: { action: "ocr", itemId: "cap_1", mode: "code" } }),
        JSON.stringify({ id: "5", command: { action: "open", itemId: "cap_1" } }),
        JSON.stringify({ id: "6", command: { action: "pin", itemId: "cap_1" } }),
        JSON.stringify({ id: "7", command: { action: "capture", mode: "area" } }),
        JSON.stringify({ id: "8", command: { action: "get", itemId: "../escape" } }),
        "{invalid-json",
      ].join("\n") + "\n",
    );

    assert.equal(lines.length, 9);
    const responses = lines.map((line) => JSON.parse(line) as ControlProtocolResponse);
    assert.equal(responses[0]?.ok, true);
    assert.equal((responses[0]?.data as { itemCount: number } | undefined)?.itemCount, 2);
    assert.equal(responses[1]?.ok, true);
    assert.equal((responses[1]?.data as { items: unknown[] } | undefined)?.items.length, 1);
    assert.equal(responses[2]?.ok, true);
    assert.equal((responses[2]?.data as ControlItemSummary | undefined)?.id, "cap_1");
    assert.equal(responses[3]?.ok, true);
    assert.equal(responses[4]?.ok, true);
    assert.equal(responses[5]?.ok, true);
    assert.equal(responses[6]?.ok, true);
    assert.equal(responses[7]?.ok, false);
    assert.equal(responses[8]?.ok, false);

    await server.setEnabled(false);
    assert.equal(server.isListening(), false);
    await assert.rejects(stat(socketPath));

    assert.equal(await server.setEnabled(true), true);
    assert.equal(server.isListening(), true);
  });

  it("rejects oversized lines above 64 KB", async () => {
    const socketPath = await makeTempSocketPath();
    const server = new ControlServer({ socketPath, handlers: createMockHandlers() });
    activeServers.push(server);
    assert.equal(await server.start(), true);

    const huge = "x".repeat(MAX_CONTROL_LINE_BYTES + 128) + "\n";
    const lines = await sendRaw(socketPath, huge);
    assert.equal(lines.length, 1);
    const parsed = JSON.parse(lines[0]!) as ControlProtocolResponse;
    assert.equal(parsed.ok, false);
    assert.match(parsed.error ?? "", /64 KB/);
  });

  it("creates missing parent directory with 0700 permissions on POSIX", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "snap-ctl-dir-"));
    tempDirs.push(rootDir);
    const nestedDir = join(rootDir, "private-sock-dir");
    const socketPath = join(nestedDir, "c.sock");
    const server = new ControlServer({ socketPath, handlers: createMockHandlers() });
    activeServers.push(server);

    assert.equal(await server.start(), true);
    if (process.platform !== "win32") {
      const dirInfo = await stat(nestedDir);
      assert.equal(dirInfo.mode & 0o777, 0o700);
      const sockInfo = await stat(socketPath);
      assert.equal(sockInfo.mode & 0o777, 0o600);
    }
  });

  it("preserves earlier async reply ordering before sending overflow error and closing half-open socket", async () => {
    const socketPath = await makeTempSocketPath();
    const baseHandlers = createMockHandlers();
    const server = new ControlServer({
      socketPath,
      handlers: {
        ...baseHandlers,
        getStatus: async (path) => {
          await new Promise((resolve) => setTimeout(resolve, 40));
          return baseHandlers.getStatus(path);
        },
      },
    });
    activeServers.push(server);
    assert.equal(await server.start(), true);

    const payload =
      `${JSON.stringify({ id: "slow-1", command: { action: "status" } })}\n` +
      `${"x".repeat(MAX_CONTROL_LINE_BYTES + 128)}\n` +
      `${JSON.stringify({ id: "dropped-after-overflow", command: { action: "status" } })}\n`;

    const received = await new Promise<string[]>((resolve, reject) => {
      const client = createConnection({ path: socketPath });
      let data = "";
      const timeout = setTimeout(() => {
        client.destroy();
        reject(new Error("timed out waiting for server to close half-open overflow socket"));
      }, 3_000);

      client.on("connect", () => {
        // Deliberately keep client writable half open (no client.end()) to verify server destroys socket
        client.write(payload);
      });
      client.on("data", (chunk) => {
        data += chunk.toString("utf8");
      });
      client.on("error", (err) => {
        if ((err as NodeJS.ErrnoException).code === "ECONNRESET") return;
        clearTimeout(timeout);
        reject(err);
      });
      client.on("close", () => {
        clearTimeout(timeout);
        resolve(
          data
            .split("\n")
            .map((line) => line.trim())
            .filter(Boolean),
        );
      });
    });

    assert.equal(received.length, 2);
    const first = JSON.parse(received[0]!) as ControlProtocolResponse;
    const second = JSON.parse(received[1]!) as ControlProtocolResponse;
    assert.equal(first.id, "slow-1");
    assert.equal(first.ok, true);
    assert.equal(second.ok, false);
    assert.match(second.error ?? "", /64 KB/);
  });

  it("refuses to unlink a live peer socket or a non-socket regular file", async () => {
    const liveSocketPath = await makeTempSocketPath();
    const first = new ControlServer({ socketPath: liveSocketPath, handlers: createMockHandlers() });
    const duplicate = new ControlServer({
      socketPath: liveSocketPath,
      handlers: createMockHandlers(),
    });
    activeServers.push(first, duplicate);

    assert.equal(await first.start(), true);
    assert.equal(await duplicate.start(), false);
    assert.equal(duplicate.isListening(), false);

    // Stopping duplicate must NOT unlink the live owner's socket
    await duplicate.stop();
    const statusLines = await sendRaw(
      liveSocketPath,
      `${JSON.stringify({ command: { action: "status" } })}\n`,
    );
    assert.equal((JSON.parse(statusLines[0]!) as ControlProtocolResponse).ok, true);

    // Regular file must never be unlinked
    const regularPath = await makeTempSocketPath();
    await writeFile(regularPath, "keep-me", "utf8");
    const nonSocketServer = new ControlServer({
      socketPath: regularPath,
      handlers: createMockHandlers(),
    });
    activeServers.push(nonSocketServer);
    assert.equal(await nonSocketServer.start(), false);
    assert.equal((await stat(regularPath)).isFile(), true);
  });

  it("reclaims a stale Unix socket after an ungraceful exit (ECONNREFUSED)", async () => {
    const socketPath = await makeTempSocketPath();
    // Create a socket file, then destroy the underlying listener by opening a server in a child
    // or using a raw net.Server whose socket file is left behind via fd leak simulation:
    // Actually on POSIX, creating a listener and renaming/keeping socket? Even simpler:
    // Node's server.close() unlinks automatically, so we can spawn a short bun/node process
    // that binds the Unix socket and exits with SIGKILL/process.exit without closing!
    const { execFileSync } = await import("node:child_process");
    execFileSync(
      process.execPath,
      [
        "-e",
        `const net = require("node:net"); const s = net.createServer(); s.listen(${JSON.stringify(socketPath)}, () => process.exit(0));`,
      ],
      { timeout: 5000 },
    );

    const staleStat = await stat(socketPath);
    assert.equal(staleStat.isSocket(), true);

    const server = new ControlServer({ socketPath, handlers: createMockHandlers() });
    activeServers.push(server);
    assert.equal(await server.start(), true);
    assert.equal(server.isListening(), true);
  });

  it("interoperates end-to-end with packages/cli/src/cli.ts over a real Unix socket", async () => {
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const { resolve } = await import("node:path");
    const execFileAsync = promisify(execFile);

    const socketPath = await makeTempSocketPath();
    const server = new ControlServer({ socketPath, handlers: createMockHandlers() });
    activeServers.push(server);
    assert.equal(await server.start(), true);

    const cliEntry = resolve(import.meta.dirname, "../../../../../packages/cli/src/cli.ts");
    const { stdout } = await execFileAsync(
      process.execPath,
      [cliEntry, "status", "--socket", socketPath, "--json"],
      { timeout: 5_000, encoding: "utf8" },
    );
    const parsed = JSON.parse(stdout) as { appName: string; itemCount: number; socketPath: string };
    assert.equal(parsed.appName, "snap");
    assert.equal(parsed.itemCount, 2);
    assert.equal(parsed.socketPath, socketPath);
  });
});
