import { describe, expect, it } from "vite-plus/test";

import {
  AUTOPILOT_MAX_AUTOMATIC_TURNS,
  AUTOPILOT_MAX_TURNS_PER_HEAD,
  AUTOPILOT_REVIEW_TIMEOUT_MS,
  autopilotStatus,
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
  checks: { failed: 0, pending: 0 },
  unresolvedReviewThreads: 0,
  changesRequested: false,
  reviewAgent: "clean",
};

const state = initialAutopilotState({ enabled: true, repository: "Acme/App", pullRequestNumber: 7, now: 0 });

describe("pullRequestReadiness", () => {
  it("is done only when CI is green, review is clean and there are no conflicts", () => {
    expect(pullRequestReadiness(clean)).toEqual({ status: "done" });
    expect(pullRequestReadiness({ ...clean, state: "merged", checks: { failed: 2, pending: 0 } })).toEqual({ status: "done" });
    expect(pullRequestReadiness({ ...clean, state: "closed" })).toEqual({ status: "closed" });
  });

  it("names the first thing to fix: conflicts, then CI, then review", () => {
    const broken = { ...clean, mergeable: false, checks: { failed: 1, pending: 0 }, changesRequested: true };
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

  it("stops waking and shows Review failed when the final attempt times out", () => {
    const review: ReviewAgentState = { headSha: "a1", status: "running", attempts: 2, findings: [], updatedAt: 0 };
    const now = AUTOPILOT_REVIEW_TIMEOUT_MS;
    expect(reviewAgentVerdict(review, "a1", now - 1)).toBe("pending");
    const readiness = pullRequestReadiness({ ...clean, reviewAgent: reviewAgentVerdict(review, "a1", now) });
    const observation = { headSha: "a1", readiness, candidates: [], runActive: false, now };
    const reviewing = { ...state, review };
    const decision = decideAutopilotWake(reviewing, observation);
    const next = observedAutopilotState(reviewing, { ...observation, decision });
    expect(decision).toEqual({ action: "needs_user" });
    expect(next).toMatchObject({ needsUser: true, review: { status: "failed" } });
    expect(autopilotStatus(next)).toEqual({ label: "Review failed", tone: "danger" });
  });

  it("waits on pending checks and on GitHub computing mergeability", () => {
    expect(pullRequestReadiness({ ...clean, checks: { failed: 0, pending: 3 } })).toEqual({ status: "waiting", reason: "checks" });
    expect(pullRequestReadiness({ ...clean, mergeable: null })).toEqual({ status: "waiting", reason: "mergeability" });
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

  it("asks for the user after too many automatic turns even when each one pushed a new head", () => {
    let current = state;
    for (let turn = 0; turn < AUTOPILOT_MAX_AUTOMATIC_TURNS; turn += 1) {
      const headSha = `h${turn}`;
      const decision = decideAutopilotWake(current, {
        headSha,
        readiness: ciFailed,
        candidates: autopilotWakeCandidates({ readiness: ciFailed, headSha }),
        runActive: false,
      });
      expect(decision).toMatchObject({ action: "start" });
      current = observedAutopilotState(current, { headSha, readiness: ciFailed, decision, now: turn });
    }
    expect(decideAutopilotWake(current, {
      headSha: "next",
      readiness: ciFailed,
      candidates: autopilotWakeCandidates({ readiness: ciFailed, headSha: "next" }),
      runActive: false,
    })).toEqual({ action: "needs_user" });
  });

  it("lets a new head wake even if the previous head needed the user", () => {
    const stuck = { ...state, needsUser: true, headSha: "a1", turns: AUTOPILOT_MAX_TURNS_PER_HEAD, turnsHeadSha: "a1" };
    expect(observe(stuck)).toEqual({ action: "none" });
    expect(decideAutopilotWake(stuck, {
      headSha: "b2",
      readiness: ciFailed,
      candidates: autopilotWakeCandidates({ readiness: ciFailed, headSha: "b2" }),
      runActive: false,
    })).toMatchObject({ action: "start", wake: { key: "ci:b2" } });
  });

  it("stops waking once the pull request is done, closed or autopilot is off", () => {
    const done = { status: "done" } as const;
    expect(decideAutopilotWake(state, { headSha: "a1", readiness: done, candidates, runActive: false })).toEqual({ action: "none" });
    expect(observe({ ...state, enabled: false })).toEqual({ action: "none" });
  });
});

describe("autopilotStatus", () => {
  it("shows the one thing that matters, with the user's attention first", () => {
    expect(autopilotStatus(undefined)).toBeUndefined();
    expect(autopilotStatus({ ...state, enabled: false })).toEqual({ label: "Autopilot off", tone: "neutral" });
    expect(autopilotStatus({ ...state, needsUser: true, readiness: { status: "needs_fix", reason: "ci" } }))
      .toEqual({ label: "Needs you", tone: "danger" });
    expect(autopilotStatus({ ...state, readiness: { status: "needs_fix", reason: "ci" } })).toEqual({ label: "CI failing", tone: "warning" });
    expect(autopilotStatus({ ...state, readiness: { status: "done" } })).toEqual({ label: "Done", tone: "success" });
  });
});
