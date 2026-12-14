import { describe, expect, test } from "bun:test";
import { isValidCommitMessage } from "./check-commit-msg.ts";

describe("isValidCommitMessage", () => {
  test("accepts conventional commit subjects", () => {
    expect(isValidCommitMessage("feat(core): add agent registry")).toBe(true);
    expect(isValidCommitMessage("fix: handle empty payload")).toBe(true);
    expect(isValidCommitMessage("refactor!: drop legacy api")).toBe(true);
  });

  test("rejects non-conventional subjects", () => {
    expect(isValidCommitMessage("update stuff")).toBe(false);
    expect(isValidCommitMessage("feat:no space")).toBe(false);
  });
});
