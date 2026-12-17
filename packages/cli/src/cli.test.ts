import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ControlItemSummary,
  ControlProtocolRequest,
  ControlProtocolResponse,
} from "../../core/src/index";
import { parseCliArgs, runCli } from "./cli";
import { resolveControlSocketPath } from "./socket-path";

const tempDirs: string[] = [];
const servers: Server[] = [];

async function makeTempSocketPath(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "snap-cli-"));
  tempDirs.push(dir);
  return join(dir, "c.sock");
}

function createSampleItem(id: string): ControlItemSummary {
  return {
    id,
    createdAt: "2026-12-18T01:02:03.000Z",
    updatedAt: "2026-12-18T01:02:03.000Z",
    mediaKind: "image",
    width: 1440,
    height: 900,
    scaleFactor: 2,
    byteSize: 8192,
    starred: true,
    savedPath: "/tmp/saved.png",
    filePath: `/tmp/library/captures/${id}/rendered.png`,
    appName: "Cursor",
    windowTitle: "snap — main.ts",
    ocrText: "export function greet() {}",
    tags: ["code", "ts"],
  };
}

async function startLocalControlPeer(
  socketPath: string,
  handler: (req: ControlProtocolRequest) => ControlProtocolResponse,
): Promise<Server> {
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    let raw = "";
    socket.on("data", (chunk) => {
      raw += chunk.toString("utf8");
    });
    socket.on("end", () => {
      const line = raw.trim();
      if (!line) {
        socket.end();
        return;
      }
      const req = JSON.parse(line) as ControlProtocolRequest;
      socket.end(`${JSON.stringify(handler(req))}\n`);
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(socketPath, () => resolve());
  });
  servers.push(server);
  return server;
}

afterEach(async () => {
  while (servers.length > 0) {
    const srv = servers.pop();
    if (srv) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("parseCliArgs", () => {
  test("parses all subcommands and global flags before or after subcommand", () => {
    expect(parseCliArgs(["--help"])).toEqual({ ok: true, kind: "help" });
    expect(parseCliArgs([])).toEqual({ ok: true, kind: "help" });

    expect(parseCliArgs(["status", "--json", "--socket", "/tmp/s.sock"])).toEqual({
      ok: true,
      kind: "command",
      json: true,
      socketPath: "/tmp/s.sock",
      command: { action: "status" },
    });

    expect(
      parseCliArgs(["--socket=/tmp/s.sock", "capture", "--mode", "fullscreen", "--action=ocr"]),
    ).toEqual({
      ok: true,
      kind: "command",
      json: false,
      socketPath: "/tmp/s.sock",
      command: { action: "capture", mode: "fullscreen", initialAction: "ocr" },
    });

    expect(parseCliArgs(["ocr", "cap_1", "--mode", "code"])).toEqual({
      ok: true,
      kind: "command",
      json: false,
      command: { action: "ocr", itemId: "cap_1", mode: "code" },
    });

    expect(parseCliArgs(["list", "--query", "greet", "--limit=5", "--kind", "image"])).toEqual({
      ok: true,
      kind: "command",
      json: false,
      command: { action: "list", query: "greet", limit: 5, kind: "image" },
    });

    expect(parseCliArgs(["get", "cap_1"])).toEqual({
      ok: true,
      kind: "command",
      json: false,
      command: { action: "get", itemId: "cap_1" },
    });
    expect(parseCliArgs(["open", "cap_1"])).toEqual({
      ok: true,
      kind: "command",
      json: false,
      command: { action: "open", itemId: "cap_1" },
    });
    expect(parseCliArgs(["pin", "cap_1"])).toEqual({
      ok: true,
      kind: "command",
      json: false,
      command: { action: "pin", itemId: "cap_1" },
    });
  });

  test("rejects unknown commands, invalid flags, and unsafe item IDs", () => {
    expect(parseCliArgs(["delete", "cap_1"]).ok).toBe(false);
    expect(parseCliArgs(["get", "../etc/passwd"]).ok).toBe(false);
    expect(parseCliArgs(["capture", "--mode", "invalid"]).ok).toBe(false);
    expect(parseCliArgs(["list", "--limit", "0"]).ok).toBe(false);
    expect(parseCliArgs(["ocr", "--mode", "bad"]).ok).toBe(false);
    expect(parseCliArgs(["pin"]).ok).toBe(false);
  });

  test("rejects empty --socket consistently for both --socket '' and --socket=", () => {
    for (const argv of [
      ["--socket", "", "status"],
      ["--socket=", "status"],
      ["--socket", "   ", "status"],
      ["status", "--socket", ""],
      ["status", "--socket="],
      ["--socket", ""],
    ]) {
      const parsed = parseCliArgs(argv);
      expect(parsed.ok, `expected rejection for ${JSON.stringify(argv)}`).toBe(false);
    }

    const withJson = parseCliArgs(["--socket", "", "status", "--json"]);
    expect(withJson.ok).toBe(false);
    if (!withJson.ok) {
      expect(withJson.json).toBe(true);
    }
  });

  test("does not let global flags steal values after --query/--mode/--action/--limit/--kind", () => {
    expect(parseCliArgs(["list", "--query", "-h"])).toEqual({
      ok: true,
      kind: "command",
      json: false,
      command: { action: "list", query: "-h" },
    });
    expect(parseCliArgs(["list", "--query", "--help"])).toEqual({
      ok: true,
      kind: "command",
      json: false,
      command: { action: "list", query: "--help" },
    });
    expect(parseCliArgs(["list", "--query", "--json"])).toEqual({
      ok: true,
      kind: "command",
      json: false,
      command: { action: "list", query: "--json" },
    });
    expect(parseCliArgs(["list", "--query", "--socket"])).toEqual({
      ok: true,
      kind: "command",
      json: false,
      command: { action: "list", query: "--socket" },
    });
    expect(parseCliArgs(["list", "--query", "-h", "--json"])).toEqual({
      ok: true,
      kind: "command",
      json: true,
      command: { action: "list", query: "-h" },
    });

    const badCaptureMode = parseCliArgs(["capture", "--mode", "-h"]);
    expect(badCaptureMode.ok).toBe(false);

    const badCaptureAction = parseCliArgs(["capture", "--action", "--json"]);
    expect(badCaptureAction.ok).toBe(false);
    if (!badCaptureAction.ok) {
      expect(badCaptureAction.json).toBe(false);
    }

    const badOcrMode = parseCliArgs(["ocr", "--mode", "-h"]);
    expect(badOcrMode.ok).toBe(false);

    const badLimit = parseCliArgs(["list", "--limit", "-h"]);
    expect(badLimit.ok).toBe(false);

    const badKind = parseCliArgs(["list", "--kind", "--json"]);
    expect(badKind.ok).toBe(false);
    if (!badKind.ok) {
      expect(badKind.json).toBe(false);
    }
  });
});

describe("resolveControlSocketPath (CLI)", () => {
  test("normalizes Windows userDataDir case, slashes, and trailing backslashes identically", () => {
    const expectedDigest = createHash("sha256")
      .update("c:\\users\\alice\\appdata\\roaming\\snap")
      .digest("hex")
      .slice(0, 16);
    const expectedPipe = `\\\\.\\pipe\\snap-control-${expectedDigest}`;

    for (const variant of [
      "C:\\Users\\Alice\\AppData\\Roaming\\snap",
      "c:/users/alice/appdata/roaming/snap/",
      "C:\\Users\\ALICE\\AppData\\Roaming\\snap\\\\",
      "C:/Users/Alice/AppData/Roaming\\snap\\",
      "C:\\Users\\Alice\\AppData\\Roaming/snap",
    ]) {
      expect(
        resolveControlSocketPath({
          platform: "win32",
          userDataDir: variant,
          env: {},
        }),
      ).toBe(expectedPipe);
    }
  });
});

describe("runCli over local Unix socket", () => {
  test("executes status, list, get, ocr, capture, open, pin in human and JSON modes", async () => {
    const socketPath = await makeTempSocketPath();
    const items = [createSampleItem("cap_100"), createSampleItem("cap_200")];
    const seen: string[] = [];

    await startLocalControlPeer(socketPath, (req) => {
      const cmd = req.command;
      switch (cmd.action) {
        case "status":
          return {
            id: req.id,
            ok: true,
            data: {
              appName: "snap",
              version: "0.1.0",
              platform: process.platform,
              pid: process.pid,
              libraryDir: "/tmp/library",
              socketPath,
              itemCount: items.length,
              cliSocketEnabled: true,
              urlSchemeEnabled: true,
            },
          };
        case "list":
          return {
            id: req.id,
            ok: true,
            data: { items: cmd.limit ? items.slice(0, cmd.limit) : items },
          };
        case "get": {
          const item = items.find((i) => i.id === cmd.itemId);
          return item
            ? { id: req.id, ok: true, data: item }
            : { id: req.id, ok: false, error: `未找到素材：${cmd.itemId}` };
        }
        case "ocr":
          seen.push(`ocr:${cmd.itemId ?? "live"}:${cmd.mode ?? "smart"}`);
          return {
            id: req.id,
            ok: true,
            data: { ok: true, itemId: cmd.itemId ?? "cap_100", text: "export function greet() {}" },
          };
        case "capture":
          seen.push(`capture:${cmd.mode ?? "area"}:${cmd.initialAction ?? "default"}`);
          return { id: req.id, ok: true, data: { ok: true } };
        case "open":
          seen.push(`open:${cmd.itemId}`);
          return { id: req.id, ok: true, data: { ok: true, itemId: cmd.itemId } };
        case "pin":
          seen.push(`pin:${cmd.itemId}`);
          return { id: req.id, ok: true, data: { ok: true, itemId: cmd.itemId } };
      }
    });

    const exec = async (args: string[]) => {
      let stdout = "";
      let stderr = "";
      const code = await runCli(["--socket", socketPath, ...args], {
        stdout: (t) => {
          stdout += t;
        },
        stderr: (t) => {
          stderr += t;
        },
      });
      return { code, stdout, stderr };
    };

    const statusRes = await exec(["status", "--json"]);
    expect(statusRes.code).toBe(0);
    expect(statusRes.stderr).toBe("");
    const statusJson = JSON.parse(statusRes.stdout) as { appName: string; itemCount: number };
    expect(statusJson.appName).toBe("snap");
    expect(statusJson.itemCount).toBe(2);

    const listRes = await exec(["list", "--limit", "1", "--json"]);
    expect(listRes.code).toBe(0);
    expect((JSON.parse(listRes.stdout) as { items: ControlItemSummary[] }).items).toHaveLength(1);

    const getRes = await exec(["get", "cap_100"]);
    expect(getRes.code).toBe(0);
    expect(getRes.stdout).toContain("cap_100");
    expect(getRes.stdout).toContain("Cursor");

    const missingRes = await exec(["get", "cap_missing", "--json"]);
    expect(missingRes.code).toBe(1);
    expect((JSON.parse(missingRes.stderr) as { ok: boolean }).ok).toBe(false);

    const ocrRes = await exec(["ocr", "cap_100", "--mode", "code"]);
    expect(ocrRes.code).toBe(0);
    expect(ocrRes.stdout.trim()).toBe("export function greet() {}");

    expect((await exec(["capture", "--mode", "window", "--action", "ocr"])).code).toBe(0);
    expect((await exec(["open", "cap_100"])).code).toBe(0);
    expect((await exec(["pin", "cap_200"])).code).toBe(0);
    expect(seen).toEqual(["ocr:cap_100:code", "capture:window:ocr", "open:cap_100", "pin:cap_200"]);
  });

  test("returns exit code 1 with actionable message when desktop control socket is offline", async () => {
    const socketPath = await makeTempSocketPath();
    let stderr = "";
    const code = await runCli(["status", "--socket", socketPath], {
      stdout: () => undefined,
      stderr: (t) => {
        stderr += t;
      },
    });
    expect(code).toBe(1);
    expect(stderr).toContain("无法连接到 snap 本地控制通道");
  });
});
