import { describe, expect, it } from "vite-plus/test";

import {
  githubPullRequestLocalBranch,
  githubRepositoriesMatch,
  isThreadCompatibleWithGithubPullRequest,
  parseGithubPullRequestReference,
  resolveGithubPullRequestHead,
} from "./githubPullRequest";

describe("parseGithubPullRequestReference", () => {
  it.each([
    ["https://github.com/Acme/Widget/pull/123", { number: 123, owner: "Acme", repo: "Widget" }],
    ["#123", { number: 123 }],
    ["123", { number: 123 }],
    ["gh pr checkout 123", { number: 123 }],
    ["gh pr checkout #123", { number: 123 }],
    ["gh pr checkout https://github.com/acme/widget/pull/123", { number: 123, owner: "acme", repo: "widget" }],
    ["gh pr checkout 123 --repo acme/widget", { number: 123, owner: "acme", repo: "widget" }],
    ["gh pr checkout --repo acme/widget 123", { number: 123, owner: "acme", repo: "widget" }],
    ["gh pr checkout 123 -R acme/widget", { number: 123, owner: "acme", repo: "widget" }],
    ["gh pr checkout 123 --repo=acme/widget", { number: 123, owner: "acme", repo: "widget" }],
    ["gh pr checkout --branch local-review 123 -R acme/widget", { number: 123, owner: "acme", repo: "widget" }],
  ])("parses %s", (input, expected) => {
    expect(parseGithubPullRequestReference(input)).toEqual(expected);
  });

  it.each(["", "#0", "-1", "github.com/acme/widget/pull/1", "gh pr checkout", "gh pr checkout branch-name"])(
    "rejects invalid reference %s",
    (input) => expect(() => parseGithubPullRequestReference(input)).toThrow(),
  );

  it("rejects conflicting URL and --repo repositories", () => {
    expect(() => parseGithubPullRequestReference(
      "gh pr checkout https://github.com/acme/widget/pull/12 --repo other/widget",
    )).toThrow(/different repositories/);
  });

  it("creates a stable SHA-specific local branch", () => {
    expect(githubPullRequestLocalBranch(42, "ABCDEF1234567890")).toBe("autopr/pr-42-abcdef123456");
  });

  it("rejects pull requests from a different project repository", () => {
    expect(githubRepositoriesMatch("Acme/Widget.git", "acme/widget")).toBe(true);
    expect(githubRepositoriesMatch("other/widget", "acme/widget")).toBe(false);
  });

  it("preserves the persisted source branch and owner for imported fork pull requests", () => {
    expect(resolveGithubPullRequestHead({
      baseOwner: "acme",
      localBranch: "autopr/pr-42-abcdef123456",
      importedHeadBranch: "retry-fix",
      importedHeadRepository: "contributor/widget",
    })).toEqual({
      branch: "retry-fix",
      owner: "contributor",
      reference: "contributor:retry-fix",
    });
  });

  it("only attaches to threads without live or materialized work", () => {
    expect(isThreadCompatibleWithGithubPullRequest({ worktreeStatus: "pending" })).toBe(true);
    expect(isThreadCompatibleWithGithubPullRequest({ worktreeStatus: "cleaned" })).toBe(true);
    expect(isThreadCompatibleWithGithubPullRequest({ worktreeStatus: "ready" })).toBe(false);
    expect(isThreadCompatibleWithGithubPullRequest({ worktreeStatus: "failed" })).toBe(false);
    expect(isThreadCompatibleWithGithubPullRequest({ isLive: true })).toBe(false);
    expect(isThreadCompatibleWithGithubPullRequest({ currentRunId: "run-1" })).toBe(false);
    expect(isThreadCompatibleWithGithubPullRequest({ triggerSessionCreatedAt: 1 })).toBe(false);
    expect(isThreadCompatibleWithGithubPullRequest({ hasMessages: true })).toBe(false);
    expect(isThreadCompatibleWithGithubPullRequest({ pullRequestNumber: 42 })).toBe(false);
  });
});
