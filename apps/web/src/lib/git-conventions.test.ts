import { describe, expect, it } from "vite-plus/test";

import { DEFAULT_USER_PREFERENCES } from "@autopr/backend/convex/lib/userPreferences";

import { agentGitConventionsNote, commitMessageRules, effectiveGitConventions, pullRequestRules } from "./git-conventions";

const DEFAULT_GIT_CONVENTIONS = effectiveGitConventions(DEFAULT_USER_PREFERENCES);
const conventional = { ...DEFAULT_GIT_CONVENTIONS, commitStyle: "conventional" as const };

describe("git conventions", () => {
  it("treats custom settings without instructions as the defaults", () => {
    expect(effectiveGitConventions({
      commitStyle: "custom",
      commitInstructions: "  ",
      branchNaming: "custom",
      branchInstructions: "",
    })).toEqual(DEFAULT_GIT_CONVENTIONS);
  });

  it("asks for the repository's style by showing its recent subjects", () => {
    const rules = commitMessageRules(DEFAULT_GIT_CONVENTIONS, "fix(web): stop flicker\nfeat: add search").join("\n");
    expect(rules).toContain("matches the style of the repository's recent commit subjects");
    expect(rules).toContain("fix(web): stop flicker");
    expect(commitMessageRules(DEFAULT_GIT_CONVENTIONS, "").join("\n")).toContain("imperative");
  });

  it("puts custom instructions above the defaults and keeps the repository template", () => {
    const custom = { ...DEFAULT_GIT_CONVENTIONS, commitStyle: "custom" as const, commitInstructions: "Start with the ticket number." };
    expect(commitMessageRules(custom, "").join("\n")).toContain("Start with the ticket number.");
    const pullRequest = pullRequestRules(custom, { template: "## What", baseSubjects: "" }).join("\n");
    expect(pullRequest).toContain("pull request template");
    expect(pullRequest).toContain("take precedence");
  });

  it("tells the agent only about settings that differ from the defaults", () => {
    expect(agentGitConventionsNote(DEFAULT_GIT_CONVENTIONS)).toBeUndefined();
    expect(agentGitConventionsNote(conventional)).toContain("Conventional Commit");
    expect(agentGitConventionsNote({ ...DEFAULT_GIT_CONVENTIONS, branchNaming: "semantic" })).toContain("feat/add-search");
  });
});
