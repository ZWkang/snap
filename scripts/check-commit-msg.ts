import { readFileSync } from "node:fs";

const CONVENTIONAL_COMMIT_RE =
  /^(?:feat|fix|docs|refactor|chore|test|perf|ci|build|style)(?:\([a-z0-9-]+\))?!?: .+/;
const GIT_GENERATED_SUBJECT_RE = /^(?:Merge .+|Revert ".+")$/;

export function isValidCommitMessage(message: string): boolean {
  const subject =
    message
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0 && !line.startsWith("#")) ?? "";
  return CONVENTIONAL_COMMIT_RE.test(subject) || GIT_GENERATED_SUBJECT_RE.test(subject);
}

if (import.meta.main) {
  const arg = process.argv[2];
  if (!arg) {
    console.error("Usage: bun scripts/check-commit-msg.ts [--file <path> | <message>]");
    process.exit(1);
  }
  let msg: string;
  if (arg === "--file") {
    const filePath = process.argv[3];
    if (!filePath) {
      console.error("Usage: bun scripts/check-commit-msg.ts --file <path>");
      process.exit(1);
    }
    msg = readFileSync(filePath, "utf8");
  } else {
    msg = arg;
  }
  if (!isValidCommitMessage(msg)) {
    console.error(`Invalid Conventional Commit subject: ${msg.split(/\r?\n/)[0]}`);
    process.exit(1);
  }
}
