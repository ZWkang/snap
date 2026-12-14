import { readFileSync } from "node:fs";

const CONVENTIONAL_COMMIT_RE =
  /^(?:feat|fix|docs|refactor|chore|test|perf|ci|build|style)(?:\([a-z0-9-]+\))?!?: .+/;

export function isValidCommitMessage(message: string): boolean {
  const subject = (message.split("\n")[0] ?? "").trim();
  return CONVENTIONAL_COMMIT_RE.test(subject);
}

if (import.meta.main) {
  const arg = process.argv[2];
  if (!arg) {
    console.error("Usage: bun scripts/check-commit-msg.ts <message-or-file>");
    process.exit(1);
  }
  const msg = arg.startsWith("@") ? readFileSync(arg.slice(1), "utf8") : arg;
  if (!isValidCommitMessage(msg)) {
    console.error(`Invalid Conventional Commit subject: ${msg.split("\n")[0]}`);
    process.exit(1);
  }
}
