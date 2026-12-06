import { describe, expect, it } from "vite-plus/test";
import { latestReviewerDecisions } from "./pull-request-review";
import type { GithubPullRequestTimelineItem } from "#/lib/github-api";

function review(state: string, day: number, login = "reviewer"): GithubPullRequestTimelineItem {
  return { id: `${login}:${day}`, kind: "review", actor: { login }, createdAt: `2026-01-0${day}T00:00:00Z`, body: "", url: "https://github.com/review", state };
}

describe("review decisions", () => {
  it("keeps approvals when followed by a comment and excludes pending reviews", () => {
    expect(latestReviewerDecisions([review("pending", 3), review("commented", 2), review("approved", 1)]))
      .toEqual([review("approved", 1)]);
  });

  it("treats reviewer logins case insensitively", () => {
    expect(latestReviewerDecisions([review("changes_requested", 1, "Reviewer"), review("approved", 2, "reviewer")]))
      .toEqual([review("approved", 2, "reviewer")]);
  });
});
