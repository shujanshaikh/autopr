import { ConvexError, v } from "convex/values";

import { mutation, query } from "./_generated/server";
import { requireOwnedProject, requireOwnedThread } from "./lib/auth";
import {
  autopilotWakeCandidateValidator,
  decideAutopilotWake,
  initialAutopilotState,
  observedAutopilotState,
  pullRequestKey,
  pullRequestReadinessValidator,
} from "./lib/autopilot";
import { requireServer } from "./lib/serverIdentity";

export const threadsForPullRequest = query({
  args: { repository: v.string(), number: v.number() },
  handler: async (ctx, args) => {
    await requireServer(ctx);
    const threads = await ctx.db
      .query("threads")
      .withIndex("by_autopilot_pull_request", (q) =>
        q.eq("autopilot.pullRequestKey", pullRequestKey(args.repository, args.number)))
      .collect();
    return threads
      .filter((thread) => thread.autopilot?.enabled)
      .map((thread) => ({ threadId: thread.threadId, authorId: thread.authorId }));
  },
});

export const observe = mutation({
  args: {
    threadId: v.string(),
    headSha: v.string(),
    readiness: pullRequestReadinessValidator,
    candidates: v.array(autopilotWakeCandidateValidator),
  },
  handler: async (ctx, args) => {
    const thread = await requireOwnedThread(ctx, args.threadId);
    const state = thread.autopilot;
    if (!state) return { action: "none" as const };
    const decision = decideAutopilotWake(state, { ...args, runActive: Boolean(thread.currentRunId) });
    await ctx.db.patch(thread._id, {
      autopilot: observedAutopilotState(state, { ...args, decision, now: Date.now() }),
    });
    return decision;
  },
});

export const settleWake = mutation({
  args: {
    threadId: v.string(),
    key: v.string(),
    outcome: v.union(
      v.object({ status: v.literal("started"), runId: v.string() }),
      v.object({ status: v.literal("busy") }),
      v.object({ status: v.literal("failed") }),
    ),
  },
  handler: async (ctx, args) => {
    const thread = await requireOwnedThread(ctx, args.threadId);
    const state = thread.autopilot;
    if (!state) return null;
    const now = Date.now();
    const { outcome } = args;
    const autopilot = outcome.status === "started"
      ? { ...state, automaticRunId: outcome.runId, updatedAt: now }
      : outcome.status === "busy"
        ? {
            ...state,
            handledWakeKeys: state.handledWakeKeys.filter((key) => key !== args.key),
            turns: Math.max(0, state.turns - 1),
            pendingWake: true,
            updatedAt: now,
          }
        : { ...state, needsUser: true, updatedAt: now };
    await ctx.db.patch(thread._id, { autopilot });
    return null;
  },
});

export const setEnabled = mutation({
  args: { threadId: v.string(), enabled: v.boolean() },
  handler: async (ctx, args) => {
    const thread = await requireOwnedThread(ctx, args.threadId);
    const now = Date.now();
    if (thread.autopilot) {
      await ctx.db.patch(thread._id, {
        autopilot: {
          ...thread.autopilot,
          enabled: args.enabled,
          needsUser: undefined,
          pendingWake: undefined,
          turns: 0,
          feedbackCursor: new Date(now).toISOString(),
          updatedAt: now,
        },
      });
      return null;
    }
    if (!args.enabled) return null;
    if (thread.pullRequestNumber === undefined) {
      throw new ConvexError({ code: "THREAD_HAS_NO_PULL_REQUEST", message: "Open a pull request before turning on autopilot." });
    }
    const project = await requireOwnedProject(ctx, thread.projectId, thread.authorId);
    await ctx.db.patch(thread._id, {
      autopilot: initialAutopilotState({
        enabled: true,
        repository: thread.githubPullRequestBaseRepository ?? project.repoFullName,
        pullRequestNumber: thread.pullRequestNumber,
        now,
      }),
    });
    return null;
  },
});
