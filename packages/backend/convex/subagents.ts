import {
  childSubagentPath,
  MAX_SUBAGENT_DEPTH,
  MAX_SUBAGENTS_PER_THREAD,
  subagentDepth,
  subagentLabel,
} from "@autopr/shared/subagent";
import { v } from "convex/values";
import { Clock, Effect } from "effect";

import type { Doc } from "./_generated/dataModel";
import { internalQuery, mutation, query } from "./_generated/server";
import { machineThread } from "./lib/agentRun";
import { findOwnedThread, identityOrganizationId, requireOwnedProject, requireOwnedThread } from "./lib/auth";
import { ClientError } from "./lib/errors";
import { currentIdentity, currentUserId, dbRead, dbWrite, runMutationHandler, runQueryHandler } from "./lib/functions";
import { MAX_MODEL_ID_LENGTH, requestedAgentProviderValidator, storedAgentProvider, storedReasoningEffort } from "./lib/projectSettings";
import {
  hasOwnMachine,
  machineOwnerId,
  pendingSubagentReports,
  subagentDescendants,
  subagentPlacementValidator,
  subagentsOf,
  subagentSummary,
  subagentWakeTargets,
} from "./lib/subagent";
import { createThreadFeatureBranch, MAX_BRANCH_LENGTH, resolveThreadBaseBranch } from "./lib/threadWorktree";

const MAX_TITLE_LENGTH = 120;
const MAX_PROMPT_LENGTH = 50_000;

const requireText = (value: string, limit: number, code: string, message: string) => {
  const text = value.trim();
  return text && text.length <= limit ? Effect.succeed(text) : Effect.fail(new ClientError({ code, message }));
};

const requireTitle = (title: string) =>
  requireText(title, MAX_TITLE_LENGTH, "INVALID_SUBAGENT_TITLE", `Give the subagent a title of 1 to ${MAX_TITLE_LENGTH} characters.`);

const requirePrompt = (prompt: string) =>
  requireText(prompt, MAX_PROMPT_LENGTH, "INVALID_SUBAGENT_PROMPT", `Give the subagent a prompt of 1 to ${MAX_PROMPT_LENGTH} characters.`);

const requireSubagent = Effect.fnUntraced(function* (threadId: string, authorId: string) {
  const thread = yield* findOwnedThread(threadId, authorId);
  if (!thread?.subagent) return yield* new ClientError({ code: "SUBAGENT_NOT_FOUND", message: "That subagent no longer exists." });
  return { ...thread, subagent: thread.subagent };
});

const requireDraft = Effect.fnUntraced(function* (threadId: string, authorId: string) {
  const thread = yield* requireSubagent(threadId, authorId);
  if (thread.subagent.startedAt) {
    return yield* new ClientError({
      code: "SUBAGENT_STARTED",
      message: `${subagentLabel(thread.subagent.path)} has already started. Send it a message instead.`,
    });
  }
  return thread;
});

export const list = query({
  args: { threadId: v.string() },
  handler: (ctx, args) => runQueryHandler(ctx, Effect.gen(function* () {
    const identity = yield* currentIdentity;
    const parent = identity ? yield* findOwnedThread(args.threadId, identity.subject) : null;
    if (!parent) return [];
    const now = yield* Clock.currentTimeMillis;
    return yield* Effect.forEach(yield* subagentsOf(parent), (child) =>
      Effect.map(subagentsOf(child), (children) => subagentSummary(child, children, now)), { concurrency: "unbounded" });
  })),
});

export const tree = query({
  args: { threadId: v.string() },
  handler: (ctx, args) => runQueryHandler(ctx, Effect.gen(function* () {
    const identity = yield* currentIdentity;
    const root = identity ? yield* findOwnedThread(args.threadId, identity.subject) : null;
    if (!root) return [];
    const now = yield* Clock.currentTimeMillis;
    const descendants = yield* subagentDescendants(root);
    return descendants.map((thread) => subagentSummary(
      thread,
      descendants.filter((child) => child.subagent?.parentThreadId === thread.threadId),
      now,
    ));
  })),
});

export const getDraftPrompt = query({
  args: { threadId: v.string() },
  handler: (ctx, args) => runQueryHandler(ctx, Effect.gen(function* () {
    const identity = yield* currentIdentity;
    const thread = identity ? yield* findOwnedThread(args.threadId, identity.subject) : null;
    if (!thread?.subagent || thread.subagent.startedAt) return null;
    return thread.subagent.prompt;
  })),
});

export const draft = mutation({
  args: {
    parentThreadId: v.string(),
    title: v.string(),
    prompt: v.string(),
    agentProvider: v.optional(requestedAgentProviderValidator),
    agentModel: v.optional(v.string()),
  },
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const authorId = yield* currentUserId;
    const parent = yield* requireOwnedThread(args.parentThreadId, authorId);
    if (parent.pilot || parent.parentThreadId) {
      return yield* new ClientError({ code: "SUBAGENTS_NOT_ALLOWED", message: "Pilots and side threads cannot start subagents." });
    }
    if (subagentDepth(parent.subagent?.path) >= MAX_SUBAGENT_DEPTH) {
      return yield* new ClientError({
        code: "SUBAGENT_TOO_DEEP",
        message: `Subagents nest at most ${MAX_SUBAGENT_DEPTH} levels deep, so this subagent cannot start its own.`,
      });
    }
    const siblings = yield* subagentsOf(parent);
    if (siblings.length >= MAX_SUBAGENTS_PER_THREAD) {
      return yield* new ClientError({ code: "SUBAGENTS_FULL", message: `A thread can have at most ${MAX_SUBAGENTS_PER_THREAD} subagents.` });
    }
    yield* requireOwnedProject(parent.projectId, authorId);
    const title = yield* requireTitle(args.title);
    const prompt = yield* requirePrompt(args.prompt);
    const ownModel = args.agentProvider === undefined && args.agentModel === undefined;
    const agentModel = args.agentModel?.trim();
    if (!ownModel && (!args.agentProvider || !agentModel || agentModel.length > MAX_MODEL_ID_LENGTH)) {
      return yield* new ClientError({ code: "INVALID_AGENT_MODEL_SELECTION" });
    }
    const index = Math.max(0, ...siblings.map((sibling) => Number(sibling.subagent?.path.split(".").pop()) || 0)) + 1;
    const path = childSubagentPath(parent.subagent?.path, index);
    const now = yield* Clock.currentTimeMillis;
    const threadId = crypto.randomUUID();
    yield* dbWrite((db) => db.insert("threads", {
      threadId,
      projectId: parent.projectId,
      authorId,
      title,
      agentProvider: ownModel ? storedAgentProvider(parent.agentProvider) : args.agentProvider,
      agentModel: ownModel ? parent.agentModel : agentModel,
      agentReasoningEffort: ownModel ? storedReasoningEffort(parent.agentReasoningEffort) : undefined,
      agentSettings: parent.agentSettings,
      createdAt: now,
      updatedAt: now,
      subagent: { parentThreadId: parent.threadId, path, prompt },
    }));
    return { threadId, path };
  })),
});

export const revise = mutation({
  args: { threadId: v.string(), title: v.optional(v.string()), prompt: v.optional(v.string()) },
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const thread = yield* requireDraft(args.threadId, yield* currentUserId);
    const title = args.title === undefined ? thread.title : yield* requireTitle(args.title);
    const prompt = args.prompt === undefined ? thread.subagent.prompt : yield* requirePrompt(args.prompt);
    const updatedAt = yield* Clock.currentTimeMillis;
    yield* dbWrite((db) => db.patch(thread._id, { title, subagent: { ...thread.subagent, prompt }, updatedAt }));
    return null;
  })),
});

const stackBase = Effect.fnUntraced(function* (thread: Doc<"threads">, stackOnThreadId: string) {
  const sibling = yield* requireSubagent(stackOnThreadId, thread.authorId);
  const label = subagentLabel(sibling.subagent.path);
  if (sibling.subagent.parentThreadId !== thread.subagent?.parentThreadId || sibling.subagent.placement !== "fresh") {
    return yield* new ClientError({ code: "SUBAGENT_CANNOT_STACK", message: `${label} has no branch of its own to stack on.` });
  }
  const branch = sibling.pullRequest?.branch ?? sibling.featureBranch;
  if (!branch || !(sibling.upstreamBranch || sibling.pullRequest)) {
    return yield* new ClientError({
      code: "SUBAGENT_BRANCH_NOT_PUSHED",
      message: `${label}'s branch is not on GitHub yet. Ship it with subagent_open_pr first.`,
    });
  }
  return branch;
});

export const place = mutation({
  args: {
    threadId: v.string(),
    placement: subagentPlacementValidator,
    stackOnThreadId: v.optional(v.string()),
  },
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const authorId = yield* currentUserId;
    const thread = yield* requireDraft(args.threadId, authorId);
    const parent = yield* requireOwnedThread(thread.subagent.parentThreadId, authorId);
    const project = yield* requireOwnedProject(thread.projectId, authorId);
    const now = yield* Clock.currentTimeMillis;
    if (args.placement === "shared") {
      if (args.stackOnThreadId) {
        return yield* new ClientError({ code: "SUBAGENT_CANNOT_STACK", message: "Only a subagent on a fresh machine can start from another subagent's branch." });
      }
      yield* dbWrite((db) => db.patch(thread._id, {
        subagent: { ...thread.subagent, placement: "shared", machineThreadId: machineOwnerId(parent) ?? parent.threadId, startedAt: now },
        updatedAt: now,
      }));
      return { prompt: thread.subagent.prompt };
    }
    const baseBranch = args.stackOnThreadId
      ? yield* stackBase(thread, args.stackOnThreadId)
      : resolveThreadBaseBranch(yield* machineThread(parent), project);
    if (!baseBranch || baseBranch.length > MAX_BRANCH_LENGTH) return yield* new ClientError({ code: "THREAD_BASE_BRANCH_UNKNOWN" });
    yield* dbWrite((db) => db.patch(thread._id, {
      subagent: { ...thread.subagent, placement: "fresh", startedAt: now },
      baseBranch,
      featureBranch: createThreadFeatureBranch(thread.title, thread.threadId),
      worktreeStatus: "pending",
      worktreeUpdatedAt: now,
      gitStatusInvalidatedAt: now,
      gitStatusInvalidationReason: "worktree_created",
      updatedAt: now,
    }));
    return { prompt: thread.subagent.prompt };
  })),
});

export const pendingReports = query({
  args: { threadId: v.string() },
  handler: (ctx, args) => runQueryHandler(ctx, Effect.gen(function* () {
    const parent = yield* findOwnedThread(args.threadId, yield* currentUserId);
    if (!parent) return null;
    const now = yield* Clock.currentTimeMillis;
    const reports = yield* Effect.forEach(yield* pendingSubagentReports(parent), (child) =>
      Effect.map(subagentsOf(child), (children) => ({ ...subagentSummary(child, children, now), reportedAt: child.subagent?.reportAt ?? now })),
    { concurrency: "unbounded" });
    return { projectId: parent.projectId, reports: reports.sort((left, right) => left.reportedAt - right.reportedAt) };
  })),
});

export const wakeTargets = query({
  args: { threadId: v.string() },
  handler: (ctx, args) => runQueryHandler(ctx, Effect.gen(function* () {
    const thread = yield* findOwnedThread(args.threadId, yield* currentUserId);
    if (!thread) return null;
    return { authorId: thread.authorId, organizationId: yield* identityOrganizationId, threadIds: yield* subagentWakeTargets(thread) };
  })),
});

export const restoreReports = mutation({
  args: {
    threadId: v.string(),
    messageId: v.string(),
    reports: v.array(v.object({ threadId: v.string(), reportedAt: v.number() })),
  },
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const authorId = yield* currentUserId;
    const parent = yield* requireOwnedThread(args.threadId, authorId);
    const message = yield* dbRead((db) => db
      .query("messages")
      .withIndex("by_message_id", (q) => q.eq("messageId", args.messageId))
      .unique());
    if (message?.threadId !== parent.threadId) return null;
    for (const report of args.reports) {
      const child = yield* findOwnedThread(report.threadId, authorId);
      const state = child?.subagent;
      if (child && state?.parentThreadId === parent.threadId && state.reportAt === undefined) {
        yield* dbWrite((db) => db.patch(child._id, { subagent: { ...state, reportAt: report.reportedAt } }));
      }
    }
    yield* dbWrite((db) => db.patch(parent._id, { subagentReportTurns: Math.max(0, (parent.subagentReportTurns ?? 0) - 1) }));
    return null;
  })),
});

export const machineDescendantsInternal = internalQuery({
  args: { authorId: v.string(), threadId: v.string() },
  handler: (ctx, args) => runQueryHandler(ctx, Effect.gen(function* () {
    const thread = yield* findOwnedThread(args.threadId, args.authorId);
    if (!thread) return [];
    return (yield* subagentDescendants(thread)).filter(hasOwnMachine).map((descendant) => descendant.threadId);
  })),
});
