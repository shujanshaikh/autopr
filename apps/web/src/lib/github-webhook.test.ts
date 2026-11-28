import { createHmac } from "node:crypto";
import { describe, expect, it } from "vite-plus/test";

import { githubWebhookTargets, verifyGithubWebhookSignature } from "#/lib/github-webhook";

const sign = (secret: string, body: string) => `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
const repository = { full_name: "Acme/App" };

describe("verifyGithubWebhookSignature", () => {
  const body = JSON.stringify({ hello: "world" });

  it("accepts GitHub's HMAC-SHA256 signature of the raw body", async () => {
    expect(await verifyGithubWebhookSignature("secret", body, sign("secret", body))).toBe(true);
  });

  it("rejects missing, malformed, wrong-secret and tampered signatures", async () => {
    expect(await verifyGithubWebhookSignature("secret", body, null)).toBe(false);
    expect(await verifyGithubWebhookSignature("secret", body, "sha1=abc")).toBe(false);
    expect(await verifyGithubWebhookSignature("secret", body, "sha256=zz")).toBe(false);
    expect(await verifyGithubWebhookSignature("secret", body, sign("other", body))).toBe(false);
    expect(await verifyGithubWebhookSignature("secret", `${body} `, sign("secret", body))).toBe(false);
  });
});

describe("githubWebhookTargets", () => {
  const targets = (event: string, payload: object) => githubWebhookTargets(event, JSON.stringify({ repository, ...payload })).pullRequests;

  it("maps completed check suites and failed check runs to their pull requests", () => {
    expect(targets("check_suite", { action: "completed", check_suite: { pull_requests: [{ number: 7 }, { number: 7 }] } }))
      .toEqual([{ repository: "acme/app", number: 7 }]);
    expect(targets("check_run", { action: "completed", check_run: { conclusion: "failure", pull_requests: [{ number: 7 }] } }))
      .toEqual([{ repository: "acme/app", number: 7 }]);
    expect(targets("check_run", { action: "completed", check_run: { conclusion: "success", pull_requests: [{ number: 7 }] } }))
      .toEqual([]);
  });

  it("maps reviews, review comments, review threads, PR comments and pushes", () => {
    const pull_request = { number: 9 };
    expect(targets("pull_request_review", { action: "submitted", pull_request })).toEqual([{ repository: "acme/app", number: 9 }]);
    expect(targets("pull_request_review_comment", { action: "created", pull_request })).toHaveLength(1);
    expect(targets("pull_request_review_thread", { action: "resolved", pull_request })).toHaveLength(1);
    expect(targets("pull_request", { action: "synchronize", pull_request })).toHaveLength(1);
    expect(targets("pull_request", { action: "labeled", pull_request })).toEqual([]);
    expect(targets("issue_comment", { action: "created", issue: { number: 9, pull_request: {} } })).toHaveLength(1);
  });

  it("ignores issue comments on plain issues, unknown events and bodies that are not JSON", () => {
    expect(targets("issue_comment", { action: "created", issue: { number: 9 } })).toEqual([]);
    expect(targets("push", { ref: "refs/heads/main" })).toEqual([]);
    expect(githubWebhookTargets("pull_request", "not json")).toEqual({ pullRequests: [], commits: [], baseBranches: [] });
  });

  it("maps a branch push to that base branch so PRs into it are checked for new conflicts", () => {
    const pushed = (payload: object) => githubWebhookTargets("push", JSON.stringify({ repository, ...payload })).baseBranches;
    expect(pushed({ ref: "refs/heads/release/1.0" })).toEqual([{ repository: "acme/app", branch: "release/1.0" }]);
    expect(pushed({ ref: "refs/heads/main", deleted: true })).toEqual([]);
    expect(pushed({ ref: "refs/tags/v1" })).toEqual([]);
  });

  it("maps finished commit statuses to the commit so status-only CI is noticed", () => {
    const status = (state: string) => githubWebhookTargets("status", JSON.stringify({ repository, sha: "abc", state })).commits;
    expect(status("failure")).toEqual([{ repository: "acme/app", sha: "abc" }]);
    expect(status("success")).toHaveLength(1);
    expect(status("pending")).toEqual([]);
  });
});
