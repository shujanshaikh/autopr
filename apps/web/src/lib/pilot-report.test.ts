import { describe, expect, it } from "vite-plus/test";

import { crewReportText, crewTranscript, formatRoster, lastAssistantText, reportedTurn } from "./pilot-report";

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
  it("tells the Pilot which thread reported, its state, and what it last said", () => {
    const text = crewReportText([
      { ...thread, lastMessage: "Redirect fixed. Tests pass." },
      {
        ...thread,
        threadId: "t-2",
        title: "Add push",
        status: "failed",
        issue: "Model quota exceeded",
        uncommittedChanges: false,
        pullRequest: { number: 12, url: "https://github.com/acme/app/pull/12", state: "open", draft: true, autopilot: "CI failing", checks: { passed: 3, failed: 1, pending: 0 } },
      },
    ]);
    expect(text).toContain("Crew report: 2 crew threads finished a turn.");
    expect(text).toContain("**Fix login** (thread `t-1`): idle | branch autopr/fix-login-t1 | no PR | uncommitted changes");
    expect(text).toContain("Redirect fixed. Tests pass.");
    expect(text).toContain("PR #12 draft open, checks 3 passed / 1 failed / 0 pending, CI failing | last run failed: Model quota exceeded");
    expect(text).toContain("The thread ended its turn without a message.");
  });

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

  it("clips a long final message and points at crew_read", () => {
    const text = crewReportText([{ ...thread, lastMessage: "x".repeat(10_000) }]);
    expect(text.length).toBeLessThan(4_000);
    expect(text).toContain("use crew_read for the full message");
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
      { role: "assistant", parts: [{ type: "tool-run", state: "output-error" }] },
    ])).toBeUndefined();
    expect(lastAssistantText([])).toBeUndefined();
  });

  it("labels who spoke in a transcript and keeps only the latest messages", () => {
    const transcript = crewTranscript([
      { role: "user", parts: [{ type: "text", text: "old" }] },
      { role: "user", parts: [{ type: "text", text: "Fix the redirect" }], metadata: { pilot: { kind: "from_pilot", name: "Mobile" } } },
      { role: "assistant", parts: [{ type: "tool-run" }, { type: "text", text: "Done." }] },
    ], 2);
    expect(transcript).toBe("### You (Pilot)\nFix the redirect\n\n### Thread (1 tool calls)\nDone.");
    expect(crewTranscript([], 6)).toBe("This thread has no messages yet.");
  });

  it("shortens long messages in a transcript but returns one message in full", () => {
    const long = { role: "assistant", parts: [{ type: "text", text: "x".repeat(5_000) }] };
    expect(crewTranscript([long, long], 2)).toContain("1000 more characters; read this message on its own (messages 1)");
    expect(crewTranscript([long], 1)).toBe(`### Thread\n${"x".repeat(5_000)}`);
  });

  it("lists a message's attachments with their download links", () => {
    expect(crewTranscript([
      { role: "user", parts: [{ type: "file", mediaType: "image/png", filename: "bug.png", url: "https://r2.test/bug.png" }] },
    ], 1)).toBe("### User\nAttachment bug.png (image/png), download within an hour: https://r2.test/bug.png");
  });

  it("describes an empty crew", () => {
    expect(formatRoster([])).toBe("Your crew is empty.");
    expect(formatRoster([thread])).toBe('Your crew (1):\n- t-1 "Fix login" | idle | branch autopr/fix-login-t1 | no PR | uncommitted changes');
  });
});
