import { describe, expect, it } from "vite-plus/test";

import { cleanCiLogTail } from "./pull-request-ci";

describe("cleanCiLogTail", () => {
  it("strips ANSI codes, GitHub Actions timestamps, and keeps the trailing lines within budget", () => {
    const raw = [
      "2026-01-01T00:00:01.1234567Z \u001B[32mPASS\u001B[0m old.test.ts",
      "2026-01-01T00:00:02.1234567Z \u001B[31mFAIL\u001B[0m src/app.test.ts",
      "2026-01-01T00:00:02.2234567Z AssertionError: expected 1 to be 2",
      "",
    ].join("\r\n");

    expect(cleanCiLogTail(raw, 500)).toBe([
      "PASS old.test.ts",
      "FAIL src/app.test.ts",
      "AssertionError: expected 1 to be 2",
    ].join("\n"));

    expect(cleanCiLogTail(raw, 60)).toBe([
      "FAIL src/app.test.ts",
      "AssertionError: expected 1 to be 2",
    ].join("\n"));
  });
});
