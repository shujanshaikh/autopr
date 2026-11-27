import { describe, expect, it } from "vite-plus/test";

import {
  buildFixCiPrompt,
  cleanCiLogTail,
  formatPullRequestCiContext,
  summarizePullRequestChecks,
  type ThreadPullRequestCiContext,
} from "./pull-request-ci";

describe("summarizePullRequestChecks", () => {
  it("counts check statuses and collects failing check names", () => {
    const summary = summarizePullRequestChecks({
      headSha: "a".repeat(40),
      truncated: false,
      checks: [
        { id: "check:1", checkRunId: 1, name: "typecheck", status: "success", description: "success", url: null },
        { id: "check:2", checkRunId: 2, name: "lint", status: "failure", description: "failure", url: null },
        { id: "check:3", checkRunId: 3, name: "test", status: "failure", description: "timed out", url: null },
        { id: "check:4", checkRunId: 4, name: "deploy", status: "pending", description: "in progress", url: null },
        { id: "check:5", checkRunId: 5, name: "optional", status: "neutral", description: "skipped", url: null },
      ],
    });

    expect(summary).toEqual({
      headSha: "a".repeat(40),
      total: 5,
      passed: 1,
      failed: 2,
      pending: 1,
      neutral: 1,
      truncated: false,
      failedNames: ["lint", "test"],
    });
  });
});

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

  it("returns undefined for blank logs", () => {
    expect(cleanCiLogTail("  \n\r\n")).toBeUndefined();
  });
});

describe("formatPullRequestCiContext", () => {
  const baseContext: ThreadPullRequestCiContext = {
    number: 42,
    title: "Fix retry loop",
    url: "https://github.com/acme/widget/pull/42",
    state: "open",
    draft: false,
    headSha: "abcdef1234567890abcdef1234567890abcdef12",
    baseRef: "main",
    headRef: "autopr/fix-retry",
    checks: { total: 3, passed: 1, failed: 2, pending: 0, neutral: 0, truncated: false },
    failures: [
      {
        name: "lint",
        description: "failure",
        url: "https://github.com/acme/widget/runs/10",
        summary: "Found 1 lint error",
        annotations: ["src/index.ts:12 [failure]: Unexpected any"],
      },
      {
        name: "test",
        description: "failure",
        logTail: "FAIL src/retry.test.ts\nExpected 3 retries",
      },
    ],
  };

  it("formats PR metadata, check summary, and detailed failures", () => {
    const formatted = formatPullRequestCiContext(baseContext);
    expect(formatted).toContain("Pull request: #42 (open) — Fix retry loop");
    expect(formatted).toContain("Branch: autopr/fix-retry -> main (head SHA: abcdef123456)");
    expect(formatted).toContain("CI checks: 1 passed, 2 failed");
    expect(formatted).toContain("- lint (failure) — https://github.com/acme/widget/runs/10");
    expect(formatted).toContain("Found 1 lint error");
    expect(formatted).toContain("src/index.ts:12 [failure]: Unexpected any");
    expect(formatted).toContain("FAIL src/retry.test.ts");
  });

  it("omits empty check summary for merged pull requests", () => {
    const formatted = formatPullRequestCiContext({
      ...baseContext,
      state: "merged",
      checks: { total: 0, passed: 0, failed: 0, pending: 0, neutral: 0, truncated: false },
      failures: [],
    });
    expect(formatted).toContain("Pull request: #42 (merged)");
    expect(formatted).not.toContain("CI checks:");
  });
});

describe("buildFixCiPrompt", () => {
  it("formats zero, one, or multiple failing check names cleanly", () => {
    expect(buildFixCiPrompt(42, [])).toBe("Investigate and fix the failing CI checks on PR #42.");
    expect(buildFixCiPrompt(42, ["lint"])).toBe('Investigate and fix the failing CI check "lint" on PR #42.');
    expect(buildFixCiPrompt(42, ["lint", "test", "lint"])).toBe("Investigate and fix the failing CI checks on PR #42: lint, test.");
  });
});
