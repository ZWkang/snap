import { describe, expect, test } from "bun:test";
import { isValidCommitMessage } from "./check-commit-msg.ts";

describe("isValidCommitMessage", () => {
  test("accepts conventional, merge, revert, and comment-prefixed commit subjects", () => {
    expect(isValidCommitMessage("feat(core): add agent registry")).toBe(true);
    expect(isValidCommitMessage("fix: handle empty payload")).toBe(true);
    expect(isValidCommitMessage("refactor!: drop legacy api")).toBe(true);
    expect(isValidCommitMessage("Merge branch 'main' into feat")).toBe(true);
    expect(isValidCommitMessage('Revert "feat: add thing"')).toBe(true);
    expect(isValidCommitMessage("# comment\nfix(core): ignore git comments")).toBe(true);
  });

  test("rejects non-conventional subjects", () => {
    expect(isValidCommitMessage("update stuff")).toBe(false);
    expect(isValidCommitMessage("feat:no space")).toBe(false);
    expect(isValidCommitMessage("@snap/core: fix bug")).toBe(false);
  });
});
