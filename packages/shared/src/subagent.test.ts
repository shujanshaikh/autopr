import { describe, expect, it } from "vite-plus/test";

import { fromParentMetadata, resolveSubagentPath, subagentMessageOf, subagentReportMetadata } from "./subagent";

describe("subagent addressing", () => {
  it("resolves a number against the parent's own position", () => {
    expect(resolveSubagentPath(undefined, "2")).toBe("2");
    expect(resolveSubagentPath(undefined, "Subagent 3")).toBe("3");
    expect(resolveSubagentPath("1", "3")).toBe("1.3");
    expect(resolveSubagentPath("1", "1.3")).toBe("1.3");
    expect(resolveSubagentPath(undefined, "two")).toBeUndefined();
  });
});

describe("subagent message metadata", () => {
  it("round-trips reports and parent messages and ignores other metadata", () => {
    const report = { threadId: "t-1", path: "1", title: "Audit", status: "done" as const, reportedAt: 5, pullRequest: { number: 7 } };
    expect(subagentMessageOf(subagentReportMetadata([report]))).toEqual({ kind: "report", reports: [report] });
    expect(subagentMessageOf(fromParentMetadata("1.2"))).toEqual({ kind: "from_parent", path: "1.2" });
    expect(subagentMessageOf({ subagent: { kind: "report", reports: [{ threadId: "t" }] } })).toEqual({ kind: "report", reports: [] });
    expect(subagentMessageOf({ pilot: { kind: "crew_report" } })).toBeUndefined();
  });
});
