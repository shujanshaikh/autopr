import { activeRun, isThreadBusy } from "@autopr/shared/thread-run";
import { v } from "convex/values";
import { Clock, Effect } from "effect";

import { mutation, query } from "./_generated/server";
import { identityOrganizationId, requireOwnedProject, requireOwnedThread } from "./lib/auth";
import {
  autopilotWakeCandidateValidator,
  decideAutopilotWake,
  initialAutopilotState,
  isCurrentReviewClaim,
  isCurrentWakeClaim,
  observedAutopilotState,
  parsePullRequestKey,
  pullRequestKey,
  pullRequestReadinessValidator,
  reviewFindingValidator,
  reviewAgentVerdict,
  reviewAttemptFailed,
  shouldRequestReview,
} from "./lib/autopilot";
import { deletionsOf } from "./lib/deletions";
import { ClientError } from "./lib/errors";
import { dbRead, dbWrite, runMutationHandler, runQueryHandler } from "./lib/functions";
import { isGitLeaseActive } from "./lib/gitWorkflow";
import { requireServer } from "./lib/serverIdentity";

const MAX_STORED_FINDINGS = 20;

export const threadsForPullRequest = query({
  args: { repository: v.string(), number: v.number() },
  handler: (ctx, args) => runQueryHandler(ctx, Effect.gen(function* () {
    yield* requireServer;
    const threads = yield* dbRead((db) => db
      .query("threads")
      .withIndex("by_autopilot_pull_request", (q) =>
        q.eq("autopilot.pullRequestKey", pullRequestKey(args.repository, args.number)))
      .collect());
    const live = yield* Effect.filter(threads, (thread) => Effect.map(deletionsOf(thread.authorId), (isDeleted) => !isDeleted(thread)), {
      concurrency: "unbounded",
    });
    return live
      .filter((thread) => thread.autopilot?.enabled)
      .map((thread) => ({
        threadId: thread.threadId,
        authorId: thread.authorId,
        organizationId: thread.autopilot?.organizationId,
      }));
  })),
});

export const observe = mutation({
  args: {
    threadId: v.string(),
    feedbackCursor: v.string(),
    headSha: v.string(),
    reviewUpdatedAt: v.optional(v.number()),
    readiness: pullRequestReadinessValidator,
    candidates: v.array(autopilotWakeCandidateValidator),
  },
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const thread = yield* requireOwnedThread(args.threadId);
    const state = thread.autopilot;
    if (!state || state.feedbackCursor !== args.feedbackCursor
      || (state.review?.headSha === args.headSha && state.review.updatedAt !== args.reviewUpdatedAt)) {
      return { action: "none" as const };
    }
    const decision = decideAutopilotWake(state, { ...args, runActive: Boolean(activeRun(thread)) });
    const now = yield* Clock.currentTimeMillis;
    yield* dbWrite((db) => db.patch(thread._id, {
      autopilot: observedAutopilotState(state, { ...args, decision, now }),
    }));
    return decision.action === "start" ? { ...decision, wakeGeneration: state.wakeGeneration } : decision;
  })),
});

export const settleWake = mutation({
  args: {
    threadId: v.string(),
    key: v.string(),
    wakeGeneration: v.optional(v.number()),
    outcome: v.union(v.literal("busy"), v.literal("failed")),
  },
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const thread = yield* requireOwnedThread(args.threadId);
    const state = thread.autopilot;
    if (!state || !isCurrentWakeClaim(state, args.key, args.wakeGeneration)) {
      return { idle: false, gitBusy: false };
    }
    const now = yield* Clock.currentTimeMillis;
    const autopilot = args.outcome === "busy"
      ? {
          ...state,
          handledWakeKeys: state.handledWakeKeys.filter((key) => key !== args.key),
          turns: Math.max(0, state.turns - 1),
          automaticTurns: Math.max(0, state.automaticTurns - 1),
          pendingWake: true,
          updatedAt: now,
        }
      : { ...state, needsUser: true, updatedAt: now };
    yield* dbWrite((db) => db.patch(thread._id, { autopilot }));
    const gitBusy = isGitLeaseActive(thread, now);
    return {
      idle: !isThreadBusy(thread, now) && !gitBusy,
      gitBusy,
    };
  })),
});

export const claimReview = mutation({
  args: { threadId: v.string(), headSha: v.string() },
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const thread = yield* requireOwnedThread(args.threadId);
    const state = thread.autopilot;
    const now = yield* Clock.currentTimeMillis;
    if (!state?.enabled || state.headSha !== args.headSha || !shouldRequestReview(state.review, args.headSha, now)) return null;
    const attempts = state.review?.headSha === args.headSha ? state.review.attempts + 1 : 1;
    const claimedAt = Math.max(now, (state.review?.updatedAt ?? 0) + 1);
    yield* dbWrite((db) => db.patch(thread._id, {
      autopilot: {
        ...state,
        review: { headSha: args.headSha, status: "running", attempts, findings: [], updatedAt: claimedAt },
        updatedAt: now,
      },
    }));
    return claimedAt;
  })),
});

export const recordReview = mutation({
  args: {
    threadId: v.string(),
    headSha: v.string(),
    claimedAt: v.number(),
    status: v.union(v.literal("clean"), v.literal("blocking"), v.literal("failed")),
    findings: v.array(reviewFindingValidator),
  },
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const thread = yield* requireOwnedThread(args.threadId);
    const state = thread.autopilot;
    if (!state?.review || !isCurrentReviewClaim(state, args)) return false;
    const now = yield* Clock.currentTimeMillis;
    const review = {
      ...state.review,
      status: args.status,
      findings: args.findings.slice(0, MAX_STORED_FINDINGS),
      updatedAt: Math.max(now, args.claimedAt + 1),
    };
    const exhausted = reviewAgentVerdict(review, args.headSha, now) === "failed";
    yield* dbWrite((db) => db.patch(thread._id, {
      autopilot: {
        ...state,
        ...(exhausted ? { needsUser: true, readiness: { status: "review_failed" as const }, pendingWake: undefined } : {}),
        review,
        updatedAt: now,
      },
    }));
    return true;
  })),
});

export const setEnabled = mutation({
  args: { threadId: v.string(), enabled: v.boolean() },
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const thread = yield* requireOwnedThread(args.threadId);
    const now = yield* Clock.currentTimeMillis;
    const organizationId = yield* identityOrganizationId;
    if (thread.autopilot) {
      const { review } = thread.autopilot;
      const autopilot = thread.autopilot;
      yield* dbWrite((db) => db.patch(thread._id, {
        autopilot: {
          ...autopilot,
          review: args.enabled && review && reviewAttemptFailed(review, now) ? undefined : review,
          organizationId: organizationId ?? autopilot.organizationId,
          enabled: args.enabled,
          needsUser: undefined,
          pendingWake: undefined,
          wakeGeneration: (autopilot.wakeGeneration ?? 0) + 1,
          handledWakeKeys: [],
          turns: 0,
          automaticTurns: 0,
          feedbackCursor: args.enabled ? autopilot.feedbackCursor : new Date(now).toISOString(),
          updatedAt: now,
        },
      }));
      return args.enabled ? parsePullRequestKey(thread.autopilot.pullRequestKey) : null;
    }
    if (!args.enabled) return null;
    if (!thread.pullRequest) {
      return yield* new ClientError({ code: "THREAD_HAS_NO_PULL_REQUEST", message: "Open a pull request before turning on autopilot." });
    }
    const { pullRequest } = thread;
    const project = yield* requireOwnedProject(thread.projectId, thread.authorId);
    const repository = pullRequest.imported?.baseRepository ?? project.repoFullName;
    yield* dbWrite((db) => db.patch(thread._id, {
      autopilot: initialAutopilotState({
        enabled: true,
        repository,
        pullRequestNumber: pullRequest.number,
        organizationId,
        now,
      }),
    }));
    return { repository, number: pullRequest.number };
  })),
});
