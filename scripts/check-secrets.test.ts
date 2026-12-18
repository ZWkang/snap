import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectFilesToScan, isIgnoredFile, scanTextForSecrets } from "./check-secrets.ts";

describe("scanTextForSecrets", () => {
  test("flags hardcoded modern API keys, encrypted private keys, and unquoted env secrets", () => {
    const sample = [
      'const k = "sk-1234567890abcdefghij1234";',
      'const proj = "sk-proj-AbCdEf1234567890_xyz-1234567890";',
      'const ant = "sk-ant-api03-AbCdEf1234567890_xyz";',
      'const gho = "gho_1234567890abcdef1234567890abcdef1234";',
      "-----BEGIN OPENSSH PRIVATE KEY-----",
      "-----BEGIN ENCRYPTED PRIVATE KEY-----",
      "API_KEY=real_leaked_secret_1234567890",
      '{"api_key": "my_secret_value_123"}',
    ].join("\n");
    const findings = scanTextForSecrets("sample.ts", sample);
    expect(findings.map((f) => f.rule)).toEqual([
      "openai-key",
      "openai-key",
      "openai-key",
      "github-token",
      "private-key",
      "private-key",
      "unquoted-env-secret",
      "hardcoded-secret-assignment",
    ]);
  });

  test("allows environment variable lookups and placeholders", () => {
    const sample = ["const apiKey = process.env.OPENAI_API_KEY;", "API_KEY=${OPENAI_API_KEY}"].join(
      "\n",
    );
    expect(scanTextForSecrets("safe.ts", sample)).toEqual([]);
  });

  test("flags hardcoded personal OS home paths while allowing safe placeholders", () => {
    const fakeUser = "jsmith";
    const leaky = [
      `const mac = "/Users/${fakeUser}/Snaps";`,
      `const linux = "/home/${fakeUser}/workspace";`,
      `const win = "C:\\\\Users\\\\${fakeUser}\\\\Documents";`,
      `const bare = "/Users/${fakeUser}";`,
    ].join("\n");
    expect(scanTextForSecrets("leaky.ts", leaky).map((f) => f.rule)).toEqual([
      "personal-home-path",
      "personal-home-path",
      "personal-home-path",
      "personal-home-path",
    ]);

    const safe = [
      'const mac = "/Users/alice/Snaps";',
      'const dev = "/Users/dev/snap/app";',
      'const shared = "/Users/Shared/snap";',
      'const win = "C:/Users/Alice/AppData/Roaming\\\\snap\\\\";',
      'const url = "https://example.com/home/pricing";',
      'const home = "~/Pictures/snap";',
    ].join("\n");
    expect(scanTextForSecrets("safe-paths.ts", safe)).toEqual([]);
  });

  test("skips broken symlinks and .build directories without crashing", () => {
    const dir = mkdtempSync(join(tmpdir(), "snap-secrets-test-"));
    try {
      writeFileSync(join(dir, "ok.ts"), "export const x = 1;\n", "utf8");
      symlinkSync(join(dir, "does-not-exist"), join(dir, "broken-link"));
      const files = collectFilesToScan(dir);
      expect(files).toEqual([join(dir, "ok.ts")]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("isIgnoredFile", () => {
  test("ignores local env files but still scans env templates", () => {
    expect(isIgnoredFile(".env")).toBe(true);
    expect(isIgnoredFile(".env.local")).toBe(true);
    expect(isIgnoredFile(".env.production")).toBe(true);
    expect(isIgnoredFile(".env.example")).toBe(false);
    expect(isIgnoredFile(".env.sample")).toBe(false);
  });
});
