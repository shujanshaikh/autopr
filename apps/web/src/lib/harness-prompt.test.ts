import { describe, expect, it } from "vite-plus/test";

import { harnessPromptText } from "./harness-prompt";

describe("harnessPromptText", () => {
  it("puts Autopr's context before the user's words and lists attachments by path", () => {
    const text = harnessPromptText({
      text: "  Fix the login redirect.  ",
      attachments: ["/home/user/attachments/thread-1/1-bug.png"],
      workDir: "/home/user/widget",
      repository: "acme/widget",
      branch: "autopr/fix",
      baseBranch: "main",
      notes: ["Machine: this thread has its own VM.", undefined, "Pull request: #7 (open)"],
      machine: { drive: undefined, driveInstructions: [], skills: [], workspaceSetup: { status: "failed", exitCode: 2, logPath: "/tmp/setup.log", output: "" } },
      artifactsDir: "/home/user/widget/.autopr/artifacts/thread-1",
    });
    expect(text).toBe([
      "<autopr_context>",
      "Repository acme/widget is checked out at /home/user/widget on branch autopr/fix; pull requests target main. Work in that directory, and read its AGENTS.md or CLAUDE.md first if it has one.",
      "",
      "Machine: this thread has its own VM.",
      "",
      "Pull request: #7 (open)",
      "",
      "The repository's .autopr/setup.sh failed with exit code 2. Full log: /tmp/setup.log. Dependencies it installs may be missing.",
      "",
      "Save screenshots of UI work in /home/user/widget/.autopr/artifacts/thread-1.",
      "</autopr_context>",
      "",
      "Fix the login redirect.",
      "",
      "Attached files, saved on this machine:",
      "- /home/user/attachments/thread-1/1-bug.png",
    ].join("\n"));
  });

  it("tells a side thread it shares the main thread's machine", () => {
    expect(harnessPromptText({ text: "Why?", attachments: [], workDir: "/w", sideThread: true, notes: [], artifactsDir: "/w/a" }))
      .toContain("This is a side thread");
  });

  it("lists the machine's skills by name, path and description", () => {
    const text = harnessPromptText({
      text: "Ship it",
      attachments: [],
      workDir: "/w",
      notes: [],
      artifactsDir: "/w/a",
      machine: {
        drive: undefined,
        driveInstructions: [],
        workspaceSetup: { status: "none" },
        skills: [{ name: "release", path: "/w/.autopr/drive/project/skills/release/SKILL.md", description: "Cut a release", source: "drive" }],
      },
    });
    expect(text).toContain("read that SKILL.md before acting");
    expect(text).toContain("- release (/w/.autopr/drive/project/skills/release/SKILL.md): Cut a release");
  });
});
