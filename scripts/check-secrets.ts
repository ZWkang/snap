import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

export interface SecretFinding {
  file: string;
  line: number;
  rule: string;
}

const SECRET_RULES: ReadonlyArray<{ name: string; pattern: RegExp }> = [
  { name: "private-key", pattern: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/ },
  { name: "openai-key", pattern: /\bsk-[A-Za-z0-9]{20,}\b/ },
  { name: "github-token", pattern: /\b(?:ghp_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{22,})\b/ },
  { name: "aws-access-key", pattern: /\bAKIA[0-9A-Z]{16}\b/ },
  {
    name: "hardcoded-secret-assignment",
    pattern:
      /\b(?:api[_-]?key|secret[_-]?key|access[_-]?token|auth[_-]?token|password)\s*[:=]\s*["'][A-Za-z0-9_\-/.+=]{16,}["']/i,
  },
];

const IGNORED_DIRS = new Set([".git", ".agents", ".artideck", "node_modules", "dist", "out"]);
const IGNORED_FILES = new Set(["bun.lock", "check-secrets.test.ts"]);

export function isIgnoredFile(name: string): boolean {
  if (IGNORED_FILES.has(name)) return true;
  if (name === ".env") return true;
  if (name.startsWith(".env.") && !name.endsWith(".example") && !name.endsWith(".sample")) {
    return true;
  }
  return false;
}

export function scanTextForSecrets(file: string, content: string): SecretFinding[] {
  const findings: SecretFinding[] = [];
  const lines = content.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    for (const rule of SECRET_RULES) {
      if (rule.pattern.test(line)) {
        findings.push({ file, line: i + 1, rule: rule.name });
      }
    }
  }
  return findings;
}

function walkFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (IGNORED_DIRS.has(entry) || isIgnoredFile(entry)) continue;
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      walkFiles(full, out);
    } else if (stat.isFile() && stat.size < 1_000_000) {
      out.push(full);
    }
  }
  return out;
}

if (import.meta.main) {
  const root = process.argv[2] ?? process.cwd();
  const findings = walkFiles(root).flatMap((file) =>
    scanTextForSecrets(file, readFileSync(file, "utf8")),
  );
  if (findings.length > 0) {
    for (const f of findings) {
      console.error(`Secret detected [${f.rule}]: ${f.file}:${f.line}`);
    }
    process.exit(1);
  }
}
