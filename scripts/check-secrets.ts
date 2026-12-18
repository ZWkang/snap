import { execFileSync } from "node:child_process";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { basename, join, sep } from "node:path";

export interface SecretFinding {
  file: string;
  line: number;
  rule: string;
}

const SECRET_RULES: ReadonlyArray<{ name: string; pattern: RegExp }> = [
  { name: "private-key", pattern: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/ },
  {
    name: "openai-key",
    pattern:
      /(?<![A-Za-z0-9_-])sk-(?:(?:ant|proj|svcacct|admin)-[A-Za-z0-9_-]{16,}|[A-Za-z0-9_]{20,})(?![A-Za-z0-9_-])/,
  },
  {
    name: "github-token",
    pattern:
      /(?<![A-Za-z0-9_-])(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{22,})(?![A-Za-z0-9_-])/,
  },
  { name: "aws-access-key", pattern: /\bAKIA[0-9A-Z]{16}\b/ },
  {
    name: "hardcoded-secret-assignment",
    pattern:
      /\b(?:api[_-]?key|secret[_-]?key|access[_-]?token|auth[_-]?token|password)["']?\s*[:=]\s*["'][A-Za-z0-9_\-/.+=]{16,}["']/i,
  },
  {
    name: "unquoted-env-secret",
    pattern:
      /^\s*(?:export\s+)?[A-Z0-9_]*(?:API_KEY|SECRET|TOKEN|PASSWORD)[A-Z0-9_]*=[A-Za-z0-9_\-/.+=]{16,}\s*(?:#.*)?$/,
  },
];

const SAFE_PATH_USERNAMES = new Set([
  "actions",
  "admin",
  "alice",
  "bob",
  "charlie",
  "ci",
  "default",
  "demo",
  "dev",
  "developer",
  "example",
  "guest",
  "jane",
  "john",
  "public",
  "runner",
  "sample",
  "shared",
  "test",
  "user",
  "username",
  "you",
  "yourname",
]);

const PERSONAL_HOME_PATH_PATTERN =
  /(?:^|[^\w.-])(?:\/(?:Users|home)\/|(?:\b[A-Za-z]:(?:\\|\/)+Users(?:\\|\/)+))([A-Za-z][A-Za-z0-9._-]{1,31})(?=[\\/]|$|["'`\s),;])/g;

function hasPersonalHomePath(line: string): boolean {
  for (const match of line.matchAll(PERSONAL_HOME_PATH_PATTERN)) {
    const username = match[1];
    if (username && !SAFE_PATH_USERNAMES.has(username.toLowerCase())) {
      return true;
    }
  }
  return false;
}

const IGNORED_DIRS = new Set([
  ".git",
  ".agents",
  ".artideck",
  ".build",
  "node_modules",
  "dist",
  "out",
]);
const IGNORED_FILES = new Set(["bun.lock", "check-secrets.test.ts"]);
const MAX_SCAN_BYTES = 1_000_000;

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
    if (hasPersonalHomePath(line)) {
      findings.push({ file, line: i + 1, rule: "personal-home-path" });
    }
  }
  return findings;
}

function hasIgnoredDirSegment(relativePath: string): boolean {
  for (const segment of relativePath.split(/[\\/]/)) {
    if (IGNORED_DIRS.has(segment)) return true;
  }
  return false;
}

function walkFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (IGNORED_DIRS.has(entry) || isIgnoredFile(entry)) continue;
    const full = join(dir, entry);
    let stat;
    try {
      stat = lstatSync(full);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) {
      walkFiles(full, out);
    } else if (stat.isFile() && stat.size < MAX_SCAN_BYTES) {
      out.push(full);
    }
  }
  return out;
}

function listGitFiles(root: string): string[] | null {
  try {
    const stdout = execFileSync(
      "git",
      ["-C", root, "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
      { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] },
    );
    const out: string[] = [];
    for (const rel of stdout.split("\0")) {
      if (!rel || hasIgnoredDirSegment(rel)) continue;
      const base = basename(rel);
      if (IGNORED_FILES.has(base)) continue;
      const full = join(root, rel.split("/").join(sep));
      let stat;
      try {
        stat = lstatSync(full);
      } catch {
        continue;
      }
      if (!stat.isSymbolicLink() && stat.isFile() && stat.size < MAX_SCAN_BYTES) {
        out.push(full);
      }
    }
    return out;
  } catch {
    return null;
  }
}

export function collectFilesToScan(root: string): string[] {
  return listGitFiles(root) ?? walkFiles(root);
}

if (import.meta.main) {
  const root = process.argv[2] ?? process.cwd();
  const findings = collectFilesToScan(root).flatMap((file) =>
    scanTextForSecrets(file, readFileSync(file, "utf8")),
  );
  if (findings.length > 0) {
    for (const f of findings) {
      console.error(`Secret detected [${f.rule}]: ${f.file}:${f.line}`);
    }
    process.exit(1);
  }
}
