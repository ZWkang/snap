import { describe, expect, test } from "bun:test";
import { WORKSPACE_NAME } from "./index.ts";

describe("@snap/core", () => {
  test("exports workspace name", () => {
    expect(WORKSPACE_NAME).toBe("snap");
  });
});
