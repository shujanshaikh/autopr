import { describe, expect, it } from "vite-plus/test";

import { crewReportText, crewTranscript, formatRoster, lastAssistantText, reportedTurn, threadDiffText } from "./pilot-report";

const thread = {
  threadId: "t-1",
  title: "Fix login",
  status: "idle" as const,
  updatedAt: 1,
  branch: "autopr/fix-login-t1",
  model: "gpt-6.2-sol",
  issue: undefined,
  uncommittedChanges: true,
  pullRequest: undefined,
};

describe("pilot reports", () => {
  it("says a thread is already on its next turn instead of quoting an unfinished reply", () => {
    const text = crewReportText([{ ...thread, lastMessage: "Redirect fixed.", movedOn: true }]);
    expect(text).toContain("Redirect fixed.");
    expect(text).toContain("has already started another turn");
    expect(crewReportText([{ ...thread, movedOn: true }])).not.toContain("without a message");
    expect(reportedTurn([
      { role: "assistant", createdAt: 5, parts: [{ type: "text", text: "Redirect fixed." }] },
      { role: "user", createdAt: 15, parts: [{ type: "text", text: "next" }] },
      { role: "assistant", createdAt: 15, parts: [{ type: "text", text: "partial" }] },
    ], 10)).toEqual({ lastMessage: "Redirect fixed.", movedOn: true });
  });

  it("reads what the thread said in its latest turn, never an older turn's reply", () => {
    const earlier = [
      { role: "user", parts: [{ type: "text", text: "Fix it" }] },
      { role: "assistant", parts: [{ type: "text", text: "First answer" }] },
    ];
    expect(lastAssistantText(earlier)).toBe("First answer");
    expect(lastAssistantText([
      ...earlier,
      { role: "user", parts: [{ type: "text", text: "Now add a test" }] },
      { role: "assistant", parts: [{ type: "tool-bash", state: "output-error" }] },
    ])).toBeUndefined();
    expect(lastAssistantText([])).toBeUndefined();
  });

  it("reports the closing reply of a long turn, not the progress notes before it", () => {
    const turn = {
      role: "assistant",
      parts: [
        { type: "text", text: "Looking around. ".repeat(400) },
        { type: "tool-bash", toolCallId: "1", state: "output-available" },
        { type: "text", text: "Fixed the redirect." },
        { type: "text", text: "Tests pass." },
      ],
    };
    const lastMessage = lastAssistantText([turn])!;
    expect(lastMessage).toBe("Fixed the redirect.\n\nTests pass.");
    expect(crewReportText([{ ...thread, lastMessage }])).not.toContain("more characters");
    expect(lastAssistantText([{ role: "assistant", parts: [{ type: "text", text: "Starting." }, { type: "tool-bash", state: "output-error" }] }])).toBe("Starting.");

    const several = crewTranscript([{ role: "user", parts: [{ type: "text", text: "Fix it" }] }, turn], 6);
    expect(several).toContain("Tests pass.");
    expect(several).not.toContain("Looking around.");
    expect(crewTranscript([turn], 1)).toContain("Looking around.");
  });

  it("keeps archived threads out of the roster but counts them", () => {
    const crew = [thread, { ...thread, threadId: "t-2", title: "Old work", status: "archived" as const }];
    expect(formatRoster(crew)).toMatch(/^Your crew \(1\):\n- t-1 [^\n]*\n1 archived, not listed here\.$/);
    expect(formatRoster(crew, "archived")).toMatch(/^Your archived crew threads \(1\):\n- t-2 [^\n]*$/);
    expect(formatRoster([])).toBe("Your crew: none.");
  });

  it("says how to read the rest of a diff that was cut", () => {
    expect(threadDiffText("Thread", "x".repeat(40_010))).toContain("[10 more characters; pass path to read one file or folder]");
    expect(threadDiffText("Thread", "  \n")).toMatch(/No changes against its base branch\.$/);
    expect(threadDiffText("Thread", "", "src")).toMatch(/No changes in src against its base branch\.$/);
  });
});
