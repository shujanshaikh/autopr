import { describe, expect, it } from "vite-plus/test";

import {
  agentGitConventionsNote,
  branchNamingRules,
  commitMessageRules,
  DEFAULT_GIT_CONVENTIONS,
  effectiveGitConventions,
  pullRequestRules,
} from "./git-conventions";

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

  it("asks for Conventional Commit prefixes and short descriptions", () => {
    expect(commitMessageRules(conventional, "Update readme").join("\n")).toContain("Conventional Commit prefix");
    expect(commitMessageRules(conventional, "Update readme").join("\n")).not.toContain("Update readme");
    const pullRequest = pullRequestRules(conventional, { baseSubjects: "" }).join("\n");
    expect(pullRequest).toContain("Conventional Commit prefix");
    expect(pullRequest).toContain("body is short");
  });

  it("puts custom instructions above the defaults and keeps the repository template", () => {
    const custom = { ...DEFAULT_GIT_CONVENTIONS, commitStyle: "custom" as const, commitInstructions: "Start with the ticket number." };
    expect(commitMessageRules(custom, "").join("\n")).toContain("Start with the ticket number.");
    const pullRequest = pullRequestRules(custom, { template: "## What", baseSubjects: "" }).join("\n");
    expect(pullRequest).toContain("pull request template");
    expect(pullRequest).toContain("take precedence");
  });

  it("describes each branch naming mode", () => {
    expect(branchNamingRules(DEFAULT_GIT_CONVENTIONS).join("\n")).toContain("without an issue prefix");
    expect(branchNamingRules({ ...DEFAULT_GIT_CONVENTIONS, branchNaming: "semantic" }).join("\n")).toContain("fix/login-timeout");
    expect(branchNamingRules({ ...DEFAULT_GIT_CONVENTIONS, branchNaming: "custom", branchInstructions: "Use team/ticket." }).join("\n"))
      .toContain("Use team/ticket.");
  });

  it("tells the agent only about settings that differ from the defaults", () => {
    expect(agentGitConventionsNote(DEFAULT_GIT_CONVENTIONS)).toBeUndefined();
    expect(agentGitConventionsNote(conventional)).toContain("Conventional Commit");
    expect(agentGitConventionsNote({ ...DEFAULT_GIT_CONVENTIONS, branchNaming: "semantic" })).toContain("feat/add-search");
  });
});
