import { describe, expect, test } from "bun:test";
import { isIgnoredFile, scanTextForSecrets } from "./check-secrets.ts";

describe("scanTextForSecrets", () => {
  test("flags hardcoded OpenAI key and private key headers", () => {
    const sample = [
      'const k = "sk-1234567890abcdefghij1234";',
      "-----BEGIN OPENSSH PRIVATE KEY-----",
    ].join("\n");
    const findings = scanTextForSecrets("sample.ts", sample);
    expect(findings.map((f) => f.rule)).toEqual(["openai-key", "private-key"]);
  });

  test("allows environment variable lookups", () => {
    const sample = "const apiKey = process.env.OPENAI_API_KEY;\n";
    expect(scanTextForSecrets("safe.ts", sample)).toEqual([]);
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
