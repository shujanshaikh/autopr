import { describe, expect, it } from "vite-plus/test";

import type { Doc } from "../_generated/dataModel";
import {
  AUTOPILOT_MAX_TURNS_PER_HEAD,
  AUTOPILOT_REVIEW_TIMEOUT_MS,
  autopilotFollowUp,
  autopilotWakeCandidates,
  decideAutopilotWake,
  initialAutopilotState,
  observedAutopilotState,
  pullRequestReadiness,
  type PullRequestSnapshot,
  type ReviewAgentState,
  reviewAgentVerdict,
  shouldRequestReview,
} from "./autopilot";

const clean: PullRequestSnapshot = {
  state: "open",
  mergeable: true,
  checks: { failed: 0, pending: 0, truncated: false },
  unresolvedReviewThreads: 0,
  changesRequested: false,
  reviewAgent: "clean",
};

const state = initialAutopilotState({ enabled: true, repository: "Acme/App", pullRequestNumber: 7, now: 0 });

describe("pullRequestReadiness", () => {
  it("is done only when CI is green, review is clean and there are no conflicts", () => {
    expect(pullRequestReadiness(clean)).toEqual({ status: "done" });
    expect(pullRequestReadiness({ ...clean, state: "merged", checks: { ...clean.checks, failed: 2 } })).toEqual({ status: "done" });
    expect(pullRequestReadiness({ ...clean, state: "closed" })).toEqual({ status: "closed" });
  });

  it("waits for incomplete checks without masking a known failure", () => {
    const checks = { ...clean.checks, truncated: true };
    expect(pullRequestReadiness({ ...clean, checks })).toEqual({ status: "waiting", reason: "checks" });
    expect(pullRequestReadiness({ ...clean, checks: { ...checks, failed: 1 } })).toEqual({ status: "needs_fix", reason: "ci" });
  });

  it("names the first thing to fix: conflicts, then CI, then review", () => {
    const broken = { ...clean, mergeable: false, checks: { ...clean.checks, failed: 1 }, changesRequested: true };
    expect(pullRequestReadiness(broken)).toEqual({ status: "needs_fix", reason: "conflict" });
    expect(pullRequestReadiness({ ...broken, mergeable: true })).toEqual({ status: "needs_fix", reason: "ci" });
    expect(pullRequestReadiness({ ...clean, changesRequested: true })).toEqual({ status: "needs_fix", reason: "review" });
    expect(pullRequestReadiness({ ...clean, unresolvedReviewThreads: 1 })).toEqual({ status: "needs_fix", reason: "review" });
  });

  it("requires a clean review-agent verdict on the latest head", () => {
    expect(pullRequestReadiness({ ...clean, reviewAgent: "blocking" })).toEqual({ status: "needs_fix", reason: "review" });
    expect(pullRequestReadiness({ ...clean, reviewAgent: "pending" })).toEqual({ status: "waiting", reason: "review" });
    expect(reviewAgentVerdict({ headSha: "old", status: "clean", attempts: 1, findings: [], updatedAt: 0 }, "new")).toBe("pending");
    expect(reviewAgentVerdict({ headSha: "new", status: "blocking", attempts: 1, findings: [], updatedAt: 0 }, "new")).toBe("blocking");
    expect(autopilotWakeCandidates({ readiness: { status: "needs_fix", reason: "review" }, headSha: "new", reviewAgentBlocking: true }))
      .toEqual([{ kind: "review", key: "review-agent:new" }]);
  });

  it("reviews each head once, retrying a failed review once", () => {
    const review: ReviewAgentState = { headSha: "a1", status: "running", attempts: 1, findings: [], updatedAt: 0 };
    expect(shouldRequestReview(undefined, "a1", 0)).toBe(true);
    expect(shouldRequestReview(review, "a1", AUTOPILOT_REVIEW_TIMEOUT_MS - 1)).toBe(false);
    expect(shouldRequestReview(review, "a1", AUTOPILOT_REVIEW_TIMEOUT_MS)).toBe(true);
    expect(shouldRequestReview(review, "b2", 0)).toBe(true);
    expect(shouldRequestReview({ ...review, status: "failed" }, "a1", 0)).toBe(true);
    expect(shouldRequestReview({ ...review, status: "failed", attempts: 2 }, "a1", 0)).toBe(false);
  });

});

describe("autopilotFollowUp", () => {
  it("suppresses a pending wake on failure only for a stopped automatic run", () => {
    const run = { status: "running", runId: "run-1", assistantMessageId: "auto-1" } as const;
    const thread = {
      threadId: "thread-1",
      authorId: "owner",
      autopilot: { ...state, pendingWake: true, automaticAssistantMessageId: run.assistantMessageId },
    } as Doc<"threads">;
    const failure = { runId: run.runId, outcome: "failed", canPublish: false } as const;
    const stopped = { ...run, stopped: true };

    expect(autopilotFollowUp({ ...thread, run: stopped }, failure)).toBeNull();
    expect(autopilotFollowUp({ ...thread, run }, failure)).toMatchObject({ automatic: false });
    expect(autopilotFollowUp({ ...thread, run: { ...stopped, assistantMessageId: "user-1" } }, failure))
      .toMatchObject({ automatic: false });
  });
});

describe("decideAutopilotWake", () => {
  const ciFailed = { status: "needs_fix", reason: "ci" } as const;
  const candidates = autopilotWakeCandidates({ readiness: ciFailed, headSha: "a1" });
  const observe = (current = state, runActive = false, headSha = "a1") =>
    decideAutopilotWake(current, { headSha, readiness: ciFailed, candidates, runActive });

  it("starts one wake per head and kind, then stays quiet for the same burst", () => {
    const decision = observe();
    expect(decision).toEqual({ action: "start", wake: { kind: "ci", key: "ci:a1" } });
    const after = observedAutopilotState(state, { headSha: "a1", readiness: ciFailed, decision, now: 1 });
    expect(observe(after)).toEqual({ action: "none" });
  });

  it("queues the wake while a run is active instead of starting a parallel run", () => {
    const decision = observe(state, true);
    expect(decision).toEqual({ action: "queue" });
    expect(observedAutopilotState(state, { headSha: "a1", readiness: ciFailed, decision, now: 1 }).pendingWake).toBe(true);
  });

  it("wakes again for new review feedback on the same head", () => {
    const readiness = { status: "needs_fix", reason: "review" } as const;
    const first = autopilotWakeCandidates({ readiness, headSha: "a1", newestFeedback: { id: "c1", createdAt: "2026-01-01T00:00:00Z" } });
    const decision = decideAutopilotWake(state, { headSha: "a1", readiness, candidates: first, runActive: false });
    expect(decision).toMatchObject({ action: "start", wake: { kind: "review" } });
    const after = observedAutopilotState(state, { headSha: "a1", readiness, decision, now: 1 });
    expect(decideAutopilotWake(after, { headSha: "a1", readiness, candidates: autopilotWakeCandidates({ readiness, headSha: "a1" }), runActive: false }))
      .toEqual({ action: "none" });
    const second = autopilotWakeCandidates({ readiness, headSha: "a1", newestFeedback: { id: "c2", createdAt: "2026-01-02T00:00:00Z" } });
    expect(decideAutopilotWake(after, { headSha: "a1", readiness, candidates: second, runActive: false }))
      .toMatchObject({ action: "start", wake: { key: "review:c2" } });
  });

  it("asks for the user after too many automatic turns without a new head", () => {
    const exhausted = { ...state, turns: AUTOPILOT_MAX_TURNS_PER_HEAD, turnsHeadSha: "a1" };
    const decision = observe(exhausted);
    expect(decision).toEqual({ action: "needs_user" });
    const after = observedAutopilotState(exhausted, { headSha: "a1", readiness: ciFailed, decision, now: 1 });
    expect(after.needsUser).toBe(true);
    expect(observe(after)).toEqual({ action: "none" });
    const pushed = observedAutopilotState(after, { headSha: "b2", readiness: ciFailed, decision: { action: "none" }, now: 2 });
    expect(pushed.needsUser).toBeUndefined();
    expect(decideAutopilotWake(pushed, {
      headSha: "b2",
      readiness: ciFailed,
      candidates: autopilotWakeCandidates({ readiness: ciFailed, headSha: "b2" }),
      runActive: false,
    })).toMatchObject({ action: "start" });
  });
});
