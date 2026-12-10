import type { SubagentSummary } from "@autopr/backend/convex/lib/subagent";
import { describe, expect, it } from "vite-plus/test";

import { formatSubagents, subagentDiffText, subagentReportText } from "./subagent-report";

const subagent = (overrides: Partial<SubagentSummary> = {}): SubagentSummary => ({
  threadId: "child-1",
  path: "1",
  title: "Fix login",
  status: "done",
  placement: "fresh",
  prompt: "Fix the login bug.",
  provider: "openai",
  model: "gpt-6.2-sol",
  sandboxId: "machine-1",
  baseBranch: "main",
  branch: "autopr/fix-login",
  pushed: false,
  issue: undefined,
  subagents: 0,
  pullRequest: undefined,
  updatedAt: 1,
  reportAt: 1,
  ...overrides,
});

describe("subagent report", () => {
  it("lists subagents by their positional label with where they run", () => {
    expect(formatSubagents([])).toBe("You have no subagents.");
    expect(formatSubagents([subagent(), subagent({ path: "2", title: "Read docs", status: "working", placement: "shared", branch: undefined })]))
      .toBe([
        "Your subagents (2):",
        "- Subagent 1 \"Fix login\" | done | on its own machine | branch autopr/fix-login (not pushed) from main | model gpt-6.2-sol",
        "- Subagent 2 \"Read docs\" | working | on your machine | model gpt-6.2-sol",
      ].join("\n"));
  });

  it("hands the parent each subagent's final message, clipped, and notes one that moved on", () => {
    const text = subagentReportText([
      { ...subagent(), lastMessage: "x".repeat(3_005) },
      { ...subagent({ path: "2", title: "Read docs" }), movedOn: true },
    ]);
    expect(text).toMatch(/^Subagent report: 2 subagents finished a turn\./);
    expect(text).toContain("**Subagent 1: Fix login**");
    expect(text).toContain("[5 more characters; use subagent_read for the full message]");
    expect(text).toContain("It has already started another turn.");
    expect(subagentReportText([subagent()])).toContain("It ended its turn without a message.");
  });

  it("says so when a subagent changed nothing", () => {
    expect(subagentDiffText(subagent(), "  \n")).toMatch(/No changes against its base branch\.$/);
  });
});
