import { activeRun, isThreadBusy, queuedRun } from "@autopr/shared/thread-run";
import { settledThreadsBefore } from "@autopr/shared/thread-settled";
import { paginationOptsValidator } from "convex/server";
import { v, type Infer } from "convex/values";
import { Clock, Effect, Equal } from "effect";

import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { action, internalMutation, internalQuery, mutation, query } from "./_generated/server";
import { runMutation } from "./lib/action";
import {
  hashAgentPersistenceToken,
  requireAgentPersistenceGrant,
} from "./lib/agentPersistence";
import { completedCiOutcome } from "./lib/modelScorecard";
import { boundedRunIssue, endRun, machineThread, markThreadSandboxStarted, nothingToBatch, runIssueValidator, type RunIssue } from "./lib/agentRun";
import {
  findOwnedProject,
  findOwnedThread,
  findOwnedThreads,
  identityOrganizationId,
  requireOwnedProject,
  requireOwnedThread,
} from "./lib/auth";
import { deleteThreads } from "./lib/cascadeDelete";
import {
  autopilotFollowUp,
  autopilotPublishOperationId,
  initialAutopilotState,
  type RunOutcome,
  runOutcomeValidator,
} from "./lib/autopilot";
import { crewOf, crewReportsWaiting, releaseCrew } from "./lib/pilot";
import { hasOwnMachine, machineOwnerId, subagentDescendants, subagentWakeTargets } from "./lib/subagent";
import { forkSourceMachine, forkThread } from "./lib/threadFork";
import { threadListRow } from "./lib/threadListRow";
import { deletionsOf } from "./lib/deletions";
import { boundedError, ClientError } from "./lib/errors";
import { currentIdentity, currentUserId, dbRead, dbWrite, runMutationHandler, runQueryHandler, withMutationCtx } from "./lib/functions";
import { insertNewThread } from "./lib/newThread";
import { githubPullRequestChecksSummaryValidator, gitStatusInvalidationReasonValidator, threadGitStatusValidator } from "./lib/gitStatus";
import {
  gitMutationActionValidator,
  gitWorkflowActionValidator,
  gitWorkflowFailureValidator,
  gitWorkflowPhaseResultValidator,
  gitWorkflowPhaseValidator,
  gitWorkflowPushResultValidator,
  isGitLeaseActive,
  nextGitWorkflowPhase,
} from "./lib/gitWorkflow";
import {
  githubPullRequestLocalBranch,
  isThreadCompatibleWithGithubPullRequest,
  pullRequestStateValidator,
} from "./lib/githubPullRequest";
import {
  DEFAULT_PROJECT_SETTINGS,
  requestedAgentProviderValidator,
  isValidModelId,
  requestedReasoningEffortValidator,
  storedAgentProvider,
  storedModelSelection,
  storedReasoningEffort,
} from "./lib/projectSettings";
import { runDefaultAction } from "./lib/runtime";
import { requireServer } from "./lib/serverIdentity";
import {
  DEFAULT_THREAD_TITLE,
  isTemporaryThreadFeatureBranch,
  MAX_BRANCH_LENGTH,
  readyThreadWorktree,
  resolveAvailableThreadFeatureBranch,
  worktreeStatusValidator,
} from "./lib/threadWorktree";
import {
  LONGEST_SANDBOX_RETENTION_DAYS,
  requireThreadMachineAvailable,
  sandboxIdleSince,
  SHORTER_SANDBOX_RETENTION_DAYS,
  threadMachineTarget,
  THREAD_MACHINE_DELETION_LEASE_MS,
} from "./lib/threadMachine";

type AutopilotFollowUp = ReturnType<typeof autopilotFollowUp>;

const MAX_THREAD_TITLE_LENGTH = 200;
const MAX_SEARCH_RESULTS = 50;
const MAX_SEARCH_READS = 1_000;
const WORKTREE_PROVISION_LEASE_MS = 10 * 60_000;
const IDLE_MACHINES_PER_OWNER = 10;
const MERGED_MACHINE_RETRY_MS = 24 * 60 * 60_000;

export const create = mutation({
  args: {
    projectId: v.string(),
    title: v.optional(v.string()),
    baseBranch: v.optional(v.string()),
    continueOnBranch: v.optional(v.boolean()),
    agentProvider: v.optional(requestedAgentProviderValidator),
    agentModel: v.optional(v.string()),
    agentReasoningEffort: v.optional(requestedReasoningEffortValidator),
  },
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const authorId = yield* currentUserId;
    const { projectId, ...thread } = args;
    return yield* insertNewThread(authorId, yield* requireOwnedProject(projectId, authorId), thread);
  })),
});

const threadsOnPullRequest = Effect.fnUntraced(function* (authorId: string, projectId: string, number: number) {
  const [directMatches, discoveredMatches] = yield* Effect.all([
    dbRead((db) => db
      .query("threads")
      .withIndex("by_author_project_pull_request", (q) =>
        q.eq("authorId", authorId).eq("projectId", projectId).eq("pullRequest.number", number),
      )
      .collect()),
    dbRead((db) => db
      .query("threads")
      .withIndex("by_author_project_git_status_pull_request", (q) =>
        q.eq("authorId", authorId).eq("projectId", projectId).eq("gitStatus.pullRequest.number", number),
      )
      .collect()),
  ], { concurrency: "unbounded" });
  return [
    ...directMatches,
    ...discoveredMatches.filter((thread) => thread.pullRequest === undefined),
  ];
});

const hasMessages = Effect.fnUntraced(function* (threadId: string) {
  const message = yield* dbRead((db) => db.query("messages").withIndex("by_thread", (q) => q.eq("threadId", threadId)).first());
  return message !== null;
});

const listOwnedSideThreads = Effect.fnUntraced(function* (parent: Doc<"threads">) {
  const threads = yield* dbRead((db) => db
    .query("threads")
    .withIndex("by_parent", (q) => q.eq("parentThreadId", parent.threadId))
    .order("desc")
    .collect());
  return threads.filter((thread) => thread.authorId === parent.authorId);
});

export const createSideThread = mutation({
  args: {
    parentThreadId: v.string(),
  },
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const parent = yield* requireOwnedThread(args.parentThreadId);
    if (parent.parentThreadId) {
      return yield* new ClientError({ code: "SIDE_THREAD_NESTING" });
    }
    if (machineOwnerId(parent)) {
      return yield* new ClientError({
        code: "SIDE_THREAD_SHARED_SUBAGENT",
        message: "A shared subagent runs on its parent's machine. Start the side thread from the thread that owns that machine.",
      });
    }

    for (const sideThread of yield* listOwnedSideThreads(parent)) {
      if (!activeRun(sideThread) && !(yield* hasMessages(sideThread.threadId))) {
        return sideThread.threadId;
      }
    }

    const now = yield* Clock.currentTimeMillis;
    const threadId = crypto.randomUUID();
    yield* dbWrite((db) => db.insert("threads", {
      threadId,
      projectId: parent.projectId,
      authorId: parent.authorId,
      title: DEFAULT_THREAD_TITLE,
      agentProvider: parent.agentProvider,
      agentModel: parent.agentModel,
      agentReasoningEffort: parent.agentReasoningEffort,
      agentSettings: parent.agentSettings,
      createdAt: now,
      updatedAt: now,
      parentThreadId: parent.threadId,
    }));

    return threadId;
  })),
});

export const fork = mutation({
  args: { threadId: v.string(), messageId: v.string() },
  returns: v.string(),
  handler: (ctx, args) => runMutationHandler(ctx, forkThread(args)),
});

export const forkSourceMachineInternal = internalQuery({
  args: { authorId: v.string(), threadId: v.string() },
  returns: v.union(v.object({ sandboxId: v.string() }), v.null()),
  handler: (ctx, args) => runQueryHandler(ctx,
    Effect.flatMap(requireOwnedThread(args.threadId, args.authorId), forkSourceMachine)),
});

export const listSideThreads = query({
  args: {
    parentThreadId: v.string(),
  },
  handler: (ctx, args) => runQueryHandler(ctx, Effect.gen(function* () {
    const identity = yield* currentIdentity;
    const parent = identity ? yield* findOwnedThread(args.parentThreadId, identity.subject) : null;
    if (!parent) return [];

    return yield* Effect.forEach(yield* listOwnedSideThreads(parent), (thread) =>
      Effect.map(hasMessages(thread.threadId), (threadHasMessages) => ({
        threadId: thread.threadId,
        title: thread.title,
        createdAt: thread.createdAt,
        hasMessages: threadHasMessages,
      })), { concurrency: "unbounded" });
  })),
});

const githubPullRequestInputValidator = v.object({
  number: v.number(),
  title: v.string(),
  author: v.string(),
  state: pullRequestStateValidator,
  draft: v.boolean(),
  htmlUrl: v.string(),
  head: v.object({
    repositoryId: v.number(),
    repositoryFullName: v.string(),
    cloneUrl: v.string(),
    branch: v.string(),
    sha: v.string(),
    branchAvailable: v.boolean(),
    canPush: v.boolean(),
  }),
  base: v.object({
    repositoryId: v.number(),
    repositoryFullName: v.string(),
    cloneUrl: v.string(),
    branch: v.string(),
    sha: v.string(),
  }),
  isFork: v.boolean(),
});

function importedPullRequest({ head, ...pullRequest }: Infer<typeof githubPullRequestInputValidator>): Doc<"threads">["pullRequest"] {
  return {
    number: pullRequest.number,
    url: pullRequest.htmlUrl,
    branch: head.branch,
    imported: {
      title: pullRequest.title,
      state: pullRequest.state,
      draft: pullRequest.draft,
      headRepository: head.repositoryFullName,
      headCloneUrl: head.cloneUrl,
      headBranch: head.branch,
      headSha: head.sha,
      headCanPush: head.canPush,
      baseRepository: pullRequest.base.repositoryFullName,
      isFork: pullRequest.isFork,
    },
  };
}

export const createFromGithubPullRequest = mutation({
  args: { projectId: v.string(), pullRequest: githubPullRequestInputValidator },
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const authorId = yield* currentUserId;
    const project = yield* requireOwnedProject(args.projectId, authorId);

    const existing = yield* dbRead((db) => db
      .query("threads")
      .withIndex("by_author_project_pull_request", (q) =>
        q.eq("authorId", authorId).eq("projectId", args.projectId).eq("pullRequest.number", args.pullRequest.number),
      )
      .first());
    if (existing) return { threadId: existing.threadId, reused: true };

    const agentSettings = project.agentSettings ?? DEFAULT_PROJECT_SETTINGS;
    const projectModel = storedModelSelection(agentSettings.model);

    const now = yield* Clock.currentTimeMillis;
    const threadId = crypto.randomUUID();
    yield* dbWrite((db) => db.insert("threads", {
      threadId,
      projectId: args.projectId,
      authorId,
      title: args.pullRequest.title,
      createdAt: now,
      updatedAt: now,
      agentSettings,
      agentProvider: projectModel?.provider,
      agentModel: projectModel?.modelId,
      agentReasoningEffort: projectModel?.reasoningEffort,
      baseBranch: args.pullRequest.base.branch,
      featureBranch: githubPullRequestLocalBranch(args.pullRequest.number, args.pullRequest.head.sha),
      worktreeStatus: "pending",
      worktreeUpdatedAt: now,
      gitStatusInvalidatedAt: now,
      gitStatusInvalidationReason: "worktree_created",
      pullRequest: importedPullRequest(args.pullRequest),
    }));
    return { threadId, reused: false };
  })),
});

export const attachGithubPullRequest = mutation({
  args: { projectId: v.string(), threadId: v.string(), pullRequest: githubPullRequestInputValidator },
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const { thread } = yield* requireOwnedThreadInProject(args.projectId, args.threadId, yield* currentUserId);
    if (thread.pullRequest?.number === args.pullRequest.number) {
      return { threadId: thread.threadId, reused: true };
    }
    if (thread.pullRequest) {
      return yield* new ClientError({ code: "THREAD_ALREADY_HAS_PULL_REQUEST" });
    }
    const existingMessage = yield* dbRead((db) => db
      .query("messages")
      .withIndex("by_thread", (q) => q.eq("threadId", args.threadId))
      .first());
    if (!isThreadCompatibleWithGithubPullRequest({
      ...thread,
      hasMessages: Boolean(existingMessage),
    })) {
      return yield* new ClientError({
        code: "THREAD_NOT_COMPATIBLE",
        message: "Choose a thread that has not started and does not have a materialized worktree.",
      });
    }

    const now = yield* Clock.currentTimeMillis;
    yield* dbWrite((db) => db.patch(thread._id, {
      title: thread.title === DEFAULT_THREAD_TITLE ? args.pullRequest.title : thread.title,
      baseBranch: args.pullRequest.base.branch,
      featureBranch: githubPullRequestLocalBranch(args.pullRequest.number, args.pullRequest.head.sha),
      worktreeStatus: "pending",
      worktreeError: undefined,
      worktreeUpdatedAt: now,
      gitStatusInvalidatedAt: now,
      gitStatusInvalidationReason: "worktree_created",
      updatedAt: now,
      pullRequest: importedPullRequest(args.pullRequest),
    }));
    return { threadId: thread.threadId, reused: false };
  })),
});

export const getWorktreeContextInternal = internalQuery({
  args: {
    authorId: v.string(),
    projectId: v.string(),
    threadId: v.string(),
  },
  handler: (ctx, args) => runQueryHandler(ctx, requireOwnedThreadInProject(args.projectId, args.threadId, args.authorId)),
});

const requireOwnedThreadInProject = Effect.fnUntraced(function* (projectId: string, threadId: string, authorId: string) {
  const [project, thread] = yield* Effect.all([
    requireOwnedProject(projectId, authorId),
    requireOwnedThread(threadId, authorId),
  ], { concurrency: "unbounded" });
  if (thread.projectId !== projectId) return yield* new ClientError({ code: "UNAUTHORIZED" });
  return { project, thread };
});

export const reserveWorktreeInternal = internalMutation({
  args: {
    authorId: v.string(),
    threadId: v.string(),
    baseBranch: v.string(),
    featureBranch: v.string(),
    attemptId: v.string(),
  },
  returns: v.object({
    acquired: v.boolean(),
    ready: v.optional(v.boolean()),
    sandboxId: v.optional(v.string()),
  }),
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const thread = yield* requireOwnedThread(args.threadId, args.authorId);
    yield* requireThreadMachineAvailable(thread);
    if (readyThreadWorktree(thread)) return { acquired: false, ready: true };
    if (!hasOwnMachine(thread)) {
      return yield* new ClientError({ code: "THREAD_WORKTREE_NOT_ENABLED" });
    }
    if (thread.baseBranch && thread.baseBranch !== args.baseBranch) {
      return yield* new ClientError({ code: "THREAD_WORKTREE_METADATA_CONFLICT" });
    }

    const now = yield* Clock.currentTimeMillis;
    if (
      thread.worktreeStatus === "provisioning"
      && thread.worktreeUpdatedAt
      && now - thread.worktreeUpdatedAt < WORKTREE_PROVISION_LEASE_MS
    ) {
      return { acquired: false };
    }
    const shouldInvalidate = thread.worktreeStatus !== "ready";
    yield* dbWrite((db) => db.patch(thread._id, {
      baseBranch: thread.baseBranch ?? args.baseBranch,
      featureBranch: thread.featureBranch ?? args.featureBranch,
      worktreeStatus: "provisioning",
      worktreeProvisionAttemptId: args.attemptId,
      worktreeError: undefined,
      worktreeUpdatedAt: now,
      ...(shouldInvalidate ? {
        gitStatusInvalidatedAt: now,
        gitStatusInvalidationReason: "worktree_created" as const,
      } : {}),
      updatedAt: now,
    }));
    return { acquired: true, sandboxId: thread.sandboxId };
  })),
});

export const recordThreadMachineInternal = internalMutation({
  args: {
    authorId: v.string(),
    threadId: v.string(),
    attemptId: v.string(),
    sandboxId: v.string(),
  },
  returns: v.boolean(),
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const thread = yield* requireOwnedThread(args.threadId, args.authorId);
    if (thread.worktreeStatus !== "provisioning" || thread.worktreeProvisionAttemptId !== args.attemptId
      || thread.sandboxId || thread.sandboxDeletionClaim) return false;
    const now = yield* Clock.currentTimeMillis;
    yield* dbWrite((db) => db.patch(thread._id, {
      sandboxId: args.sandboxId,
      worktreeUpdatedAt: now,
      sandboxRuntimeStatus: "started",
      sandboxLastActiveAt: now,
    }));
    return true;
  })),
});

const machineSetupArgs = { threadId: v.string(), attemptId: v.string(), sandboxId: v.string() };

const requireMachineSetupAttempt = Effect.fnUntraced(function* (args: { threadId: string; attemptId: string; sandboxId: string }) {
  const thread = yield* requireOwnedThread(args.threadId);
  const current = thread.worktreeStatus === "provisioning"
    && thread.worktreeProvisionAttemptId === args.attemptId
    && thread.sandboxId === args.sandboxId
    && !thread.sandboxDeletionClaim;
  return current ? thread : null;
});

export const completeThreadMachineSetup = mutation({
  args: {
    ...machineSetupArgs,
    worktreePath: v.string(),
    featureBranch: v.string(),
    headSha: v.string(),
    upstreamBranch: v.optional(v.string()),
  },
  returns: v.union(
    v.object({ status: v.literal("ready") }),
    v.object({ status: v.literal("replaced") }),
    v.object({ status: v.literal("renamed"), featureBranch: v.string() }),
  ),
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const thread = yield* requireMachineSetupAttempt(args);
    if (!thread) return { status: "replaced" as const };
    if (thread.featureBranch && thread.featureBranch !== args.featureBranch) {
      return { status: "renamed" as const, featureBranch: thread.featureBranch };
    }
    const now = yield* Clock.currentTimeMillis;
    yield* dbWrite((db) => db.patch(thread._id, {
      worktreePath: args.worktreePath,
      headSha: args.headSha,
      upstreamBranch: args.upstreamBranch,
      worktreeStatus: "ready",
      worktreeProvisionAttemptId: undefined,
      worktreeError: undefined,
      worktreeUpdatedAt: now,
      gitStatusInvalidatedAt: now,
      gitStatusInvalidationReason: "worktree_created",
      updatedAt: now,
    }));
    return { status: "ready" as const };
  })),
});

const failWorktree = Effect.fnUntraced(function* (thread: Doc<"threads">, error: string) {
  const now = yield* Clock.currentTimeMillis;
  yield* dbWrite((db) => db.patch(thread._id, {
    worktreeStatus: "failed",
    worktreeProvisionAttemptId: undefined,
    worktreeError: boundedError(error),
    worktreeUpdatedAt: now,
    updatedAt: now,
  }));
});

export const failThreadMachineSetup = mutation({
  args: { ...machineSetupArgs, error: v.string() },
  returns: v.null(),
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const thread = yield* requireMachineSetupAttempt(args);
    if (!thread) return null;
    yield* failWorktree(thread, args.error);
    return null;
  })),
});

export const markWorktreeFailedInternal = internalMutation({
  args: {
    authorId: v.string(),
    threadId: v.string(),
    attemptId: v.string(),
    error: v.string(),
  },
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const thread = yield* requireOwnedThread(args.threadId, args.authorId);
    if (
      thread.worktreeStatus !== "provisioning"
      || thread.worktreeProvisionAttemptId !== args.attemptId
    ) {
      return false;
    }
    yield* failWorktree(thread, args.error);
    return true;
  })),
});

const forgetThreadMachine = Effect.fnUntraced(function* (thread: Doc<"threads">) {
  const now = yield* Clock.currentTimeMillis;
  yield* dbWrite((db) => db.patch(thread._id, {
    sandboxId: undefined,
    sandboxDeletionClaim: undefined,
    sandboxRuntimeStatus: undefined,
    sandboxLastActiveAt: undefined,
    worktreeStatus: "pending",
    worktreeProvisionAttemptId: undefined,
    worktreeUpdatedAt: now,
    gitStatusInvalidatedAt: now,
    gitStatusInvalidationReason: "worktree_created",
  }));
});

const machineThreadRow = (threadId: string) =>
  dbRead((db) => db.query("threads").withIndex("by_thread_id", (q) => q.eq("threadId", threadId)).unique());

const machineKeyArgs = { threadId: v.string(), sandboxId: v.string() };

export const markThreadMachineDeletedInternal = internalMutation({
  args: { ...machineKeyArgs, attemptId: v.optional(v.string()) },
  returns: v.boolean(),
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const thread = yield* machineThreadRow(args.threadId);
    if (!thread || thread.sandboxId !== args.sandboxId || thread.sandboxDeletionClaim?.attemptId !== args.attemptId) return false;
    yield* forgetThreadMachine(thread);
    return true;
  })),
});

export const claimIdleThreadMachineDeletionInternal = internalMutation({
  args: { ...machineKeyArgs, idleSince: v.number(), attemptId: v.string() },
  returns: v.boolean(),
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const thread = yield* machineThreadRow(args.threadId);
    const now = yield* Clock.currentTimeMillis;
    if (!thread || thread.sandboxId !== args.sandboxId || isThreadBusy(thread, now) || (thread.sandboxLastActiveAt ?? 0) >= args.idleSince
      || (thread.sandboxDeletionClaim && thread.sandboxDeletionClaim.expiresAt > now)) return false;
    yield* dbWrite((db) => db.patch(thread._id, {
      sandboxDeletionClaim: { attemptId: args.attemptId, expiresAt: now + THREAD_MACHINE_DELETION_LEASE_MS },
    }));
    return true;
  })),
});

const deletionClaimArgs = { threadId: v.string(), sandboxId: v.optional(v.string()), attemptId: v.string() };

const isThreadMachineBusy = Effect.fnUntraced(function* (thread: Doc<"threads">, now: number) {
  return isThreadBusy(thread, now)
    || (yield* listOwnedSideThreads(thread)).some((side) => isThreadBusy(side, now))
    || (yield* subagentDescendants(thread)).some((child) => machineOwnerId(child) === thread.threadId && isThreadBusy(child, now));
});

export const claimThreadMachineDeletionInternal = internalMutation({
  args: { ...deletionClaimArgs, worktreeStatus: v.optional(worktreeStatusValidator) },
  returns: v.boolean(),
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const thread = yield* machineThreadRow(args.threadId);
    const now = yield* Clock.currentTimeMillis;
    if (!thread || thread.sandboxId !== args.sandboxId || thread.worktreeStatus !== args.worktreeStatus
      || isGitLeaseActive(thread, now)
      || (yield* isThreadMachineBusy(thread, now))
      || (thread.worktreeStatus === "provisioning" && now - (thread.worktreeUpdatedAt ?? 0) < WORKTREE_PROVISION_LEASE_MS)
      || (thread.sandboxDeletionClaim && thread.sandboxDeletionClaim.expiresAt > now)) return false;
    yield* dbWrite((db) => db.patch(thread._id, {
      sandboxDeletionClaim: { attemptId: args.attemptId, expiresAt: now + THREAD_MACHINE_DELETION_LEASE_MS },
    }));
    return true;
  })),
});

export const releaseThreadMachineDeletionInternal = internalMutation({
  args: deletionClaimArgs,
  returns: v.null(),
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const thread = yield* machineThreadRow(args.threadId);
    if (thread && thread.sandboxId === args.sandboxId && thread.sandboxDeletionClaim?.attemptId === args.attemptId) {
      yield* dbWrite((db) => db.patch(thread._id, { sandboxDeletionClaim: undefined }));
    }
    return null;
  })),
});

export const deferIdleThreadMachineDeletionInternal = internalMutation({
  args: { threadId: v.string(), sandboxId: v.optional(v.string()), idleSince: v.number(), attemptId: v.optional(v.string()), activeAt: v.optional(v.number()) },
  returns: v.null(),
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const thread = yield* machineThreadRow(args.threadId);
    if (!thread || thread.sandboxId !== args.sandboxId || (thread.sandboxLastActiveAt ?? 0) >= args.idleSince) return null;
    const claim = thread.sandboxDeletionClaim;
    const now = yield* Clock.currentTimeMillis;
    if (args.attemptId ? claim?.attemptId !== args.attemptId : claim && claim.expiresAt > now) return null;
    yield* dbWrite((db) => db.patch(thread._id, { sandboxLastActiveAt: args.activeAt, sandboxDeletionClaim: undefined }));
    return null;
  })),
});

export const touchThreadMachineInternal = internalMutation({
  args: machineKeyArgs,
  returns: v.boolean(),
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const thread = yield* machineThreadRow(args.threadId);
    if (thread?.sandboxId !== args.sandboxId || thread.sandboxDeletionClaim) return false;
    const now = yield* Clock.currentTimeMillis;
    yield* dbWrite((db) => db.patch(thread._id, { sandboxLastActiveAt: now }));
    return true;
  })),
});

const idleMachinesOfOwnersKeeping = Effect.fnUntraced(function* (days: (typeof SHORTER_SANDBOX_RETENTION_DAYS)[number], now: number, limit: number) {
  const idleSince = sandboxIdleSince(now, days);
  const owners = yield* dbRead((db) => db
    .query("userSettings")
    .withIndex("by_sandbox_retention", (q) => q.eq("sandboxRetentionDays", days))
    .collect());
  const threads = yield* Effect.forEach(owners, ({ authorId }) => dbRead((db) => db
    .query("threads")
    .withIndex("by_author_sandbox_last_active", (q) =>
      q.eq("authorId", authorId).gt("sandboxLastActiveAt", 0).lt("sandboxLastActiveAt", idleSince))
    .take(Math.min(limit, IDLE_MACHINES_PER_OWNER))), { concurrency: "unbounded" });
  return threads.flat().map((thread) => ({ thread, idleSince }));
});

const listIdleThreadMachines = Effect.fnUntraced(function* (now: number, limit: number) {
  const longest = sandboxIdleSince(now, LONGEST_SANDBOX_RETENTION_DAYS);
  const pastLongest = yield* dbRead((db) => db
    .query("threads")
    .withIndex("by_sandbox_last_active", (q) => q.gt("sandboxLastActiveAt", 0).lt("sandboxLastActiveAt", longest))
    .take(limit));
  const pastShorter = yield* Effect.forEach(SHORTER_SANDBOX_RETENTION_DAYS, (days) => idleMachinesOfOwnersKeeping(days, now, limit));
  const idle = new Map([...pastLongest.map((thread) => ({ thread, idleSince: longest })), ...pastShorter.flat()]
    .map((machine) => [machine.thread.threadId, machine]));
  const overdue = ({ thread, idleSince }: { thread: Doc<"threads">; idleSince: number }) => idleSince - (thread.sandboxLastActiveAt ?? 0);
  return [...idle.values()]
    .sort((left, right) => overdue(right) - overdue(left))
    .slice(0, limit)
    .map(({ thread, idleSince }) => thread.sandboxId
      ? { authorId: thread.authorId, projectId: thread.projectId, threadId: thread.threadId, sandboxId: thread.sandboxId, idleSince }
      : { threadId: thread.threadId, sandboxId: null, idleSince });
});

export const listIdleThreadMachinesInternal = internalQuery({
  args: { now: v.number(), limit: v.number() },
  handler: (ctx, args) => runQueryHandler(ctx, listIdleThreadMachines(args.now, args.limit)),
});

export const startIdleThreadMachineCleanupInternal = internalMutation({
  args: {},
  returns: v.null(),
  handler: (ctx) => runMutationHandler(ctx, Effect.gen(function* () {
    const due = yield* listIdleThreadMachines(yield* Clock.currentTimeMillis, 1);
    if (due.length > 0) {
      yield* withMutationCtx((ctx): Promise<unknown> => ctx.scheduler.runAfter(0, internal.threadMachineActions.deleteIdleThreadMachines, {}));
    }
    return null;
  })),
});

export const deleteMergedPullRequestMachines = mutation({
  args: { repository: v.string(), number: v.number(), headSha: v.string(), mergedAt: v.number() },
  returns: v.null(),
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    yield* requireServer;
    const { repository, number, headSha, mergedAt } = args;
    const projects = yield* dbRead((db) => db
      .query("projects")
      .withIndex("by_repo", (q) => q.eq("repoFullName", repository.toLowerCase()))
      .collect());
    const threads = (yield* Effect.forEach(projects, (project) =>
      threadsOnPullRequest(project.authorId, project.projectId, number), { concurrency: "unbounded" })).flat();
    const retryUntil = (yield* Clock.currentTimeMillis) + MERGED_MACHINE_RETRY_MS;
    for (const { authorId, projectId, threadId, sandboxId, ...thread } of threads) {
      if (!sandboxId || !hasOwnMachine(thread)) continue;
      yield* withMutationCtx((ctx): Promise<unknown> => ctx.scheduler.runAfter(0, internal.threadMachineActions.deleteMergedThreadMachine, {
        authorId, projectId, threadId, sandboxId, headSha, mergedAt, retryUntil,
      }));
    }
    return null;
  })),
});

export const isMergedMachineUnusedInternal = internalQuery({
  args: { ...machineKeyArgs, mergedAt: v.number() },
  returns: v.boolean(),
  handler: (ctx, args) => runQueryHandler(ctx, Effect.gen(function* () {
    const thread = yield* machineThreadRow(args.threadId);
    if (thread?.sandboxId !== args.sandboxId) return false;
    const laterMessage = yield* dbRead((db) => db
      .query("messages")
      .withIndex("by_thread_role_created", (q) => q.eq("threadId", args.threadId).eq("role", "user").gt("createdAt", args.mergedAt))
      .first());
    return laterMessage === null;
  })),
});

export const markWorktreeCleanedInternal = internalMutation({
  args: { authorId: v.string(), threadId: v.string() },
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const thread = yield* requireOwnedThread(args.threadId, args.authorId);
    const now = yield* Clock.currentTimeMillis;
    yield* dbWrite((db) => db.patch(thread._id, {
      worktreeStatus: "cleaned",
      worktreeProvisionAttemptId: undefined,
      worktreeError: undefined,
      worktreeUpdatedAt: now,
      updatedAt: now,
    }));
    return null;
  })),
});

export const listFeatureBranchesByProject = query({
  args: {
    projectId: v.string(),
    excludeThreadId: v.optional(v.string()),
  },
  returns: v.array(v.string()),
  handler: (ctx, args) => runQueryHandler(ctx, Effect.gen(function* () {
    const identity = yield* currentIdentity;
    if (!identity || !(yield* findOwnedProject(args.projectId, identity.subject))) {
      return [];
    }

    const threads = yield* dbRead((db) => db
      .query("threads")
      .withIndex("by_author_project_feature_branch", (q) =>
        q.eq("authorId", identity.subject).eq("projectId", args.projectId).gt("featureBranch", ""),
      )
      .collect());

    return threads.flatMap((thread) =>
      thread.threadId !== args.excludeThreadId && thread.featureBranch ? [thread.featureBranch] : [],
    );
  })),
});

export const listByProject = query({
  args: {
    projectId: v.string(),
  },
  handler: (ctx, args) => runQueryHandler(ctx, Effect.gen(function* () {
    const identity = yield* currentIdentity;
    if (!identity || !(yield* findOwnedProject(args.projectId, identity.subject))) {
      return [];
    }

    const threads = yield* dbRead((db) => db
      .query("threads")
      .withIndex("by_author_project", (q) => q.eq("authorId", identity.subject).eq("projectId", args.projectId))
      .order("desc")
      .collect());

    return yield* Effect.forEach(
      threads.filter((thread) => !thread.parentThreadId && !thread.subagent),
      (thread) => Effect.map(hasMessages(thread.threadId), (threadHasMessages) => ({ ...threadListRow(thread), hasMessages: threadHasMessages })),
      { concurrency: "unbounded" },
    );
  })),
});

export const listForSidebar = query({
  args: { settledBefore: v.optional(v.number()) },
  handler: (ctx, args) => runQueryHandler(ctx, Effect.gen(function* () {
    const identity = yield* currentIdentity;
    if (!identity) {
      return [];
    }

    const authorId = identity.subject;
    const settledBefore = args.settledBefore ?? settledThreadsBefore(yield* Clock.currentTimeMillis);
    const [isDeleted, recent, snoozed, keptActive, pilots] = yield* Effect.all([
      deletionsOf(authorId),
      dbRead((db) => db
        .query("threads")
        .withIndex("by_author_top_level_updated", (q) => q
          .eq("authorId", authorId)
          .eq("parentThreadId", undefined)
          .eq("subagent.parentThreadId", undefined)
          .gte("updatedAt", settledBefore))
        .collect()),
      dbRead((db) => db
        .query("threads")
        .withIndex("by_author_snoozed", (q) => q.eq("authorId", authorId).gte("snoozedUntil", settledBefore))
        .collect()),
      dbRead((db) => db
        .query("threads")
        .withIndex("by_author_settled_override", (q) => q.eq("authorId", authorId).eq("settledOverride", "active"))
        .collect()),
      dbRead((db) => db
        .query("threads")
        .withIndex("by_author_pilot", (q) => q.eq("authorId", authorId).gte("pilot.face", ""))
        .collect()),
    ], { concurrency: "unbounded" });
    const crews = yield* Effect.forEach(pilots, crewOf, { concurrency: "unbounded" });
    const threads = new Map<string, Doc<"threads">>();
    for (const thread of [...recent, ...snoozed, ...keptActive, ...pilots, ...crews.flat()]) {
      if (!thread.parentThreadId && !thread.subagent && !isDeleted(thread)) threads.set(thread.threadId, thread);
    }
    return [...threads.values()].sort((left, right) => right.updatedAt - left.updatedAt).map(threadListRow);
  })),
});

export const listSettledForSidebar = query({
  args: { settledBefore: v.number(), paginationOpts: paginationOptsValidator },
  handler: (ctx, args) => runQueryHandler(ctx, Effect.gen(function* () {
    const identity = yield* currentIdentity;
    if (!identity) {
      return { page: [], isDone: true, continueCursor: "" };
    }

    const isDeleted = yield* deletionsOf(identity.subject);
    const result = yield* dbRead((db) => db
      .query("threads")
      .withIndex("by_author_top_level_updated", (q) => q
        .eq("authorId", identity.subject)
        .eq("parentThreadId", undefined)
        .eq("subagent.parentThreadId", undefined)
        .lt("updatedAt", args.settledBefore))
      .order("desc")
      .paginate(args.paginationOpts));
    return { ...result, page: result.page.filter((thread) => !isDeleted(thread)).map(threadListRow) };
  })),
});

export const searchForSidebar = query({
  args: { search: v.string() },
  handler: (ctx, args) => runQueryHandler(ctx, Effect.gen(function* () {
    const identity = yield* currentIdentity;
    if (!identity) {
      return [];
    }

    const isDeleted = yield* deletionsOf(identity.subject);
    return yield* dbRead(async (db) => {
      const matches = db
        .query("threads")
        .withSearchIndex("search_title", (q) => q
          .search("title", args.search)
          .eq("authorId", identity.subject)
          .eq("parentThreadId", undefined)
          .eq("subagent.parentThreadId", undefined));
      const rows = [];
      let read = 0;
      for await (const thread of matches) {
        if (!isDeleted(thread)) rows.push(threadListRow(thread));
        read += 1;
        if (rows.length === MAX_SEARCH_RESULTS || read === MAX_SEARCH_READS) break;
      }
      return rows;
    });
  })),
});

export const listForTabs = query({
  args: { threadIds: v.array(v.string()) },
  handler: (ctx, args) => runQueryHandler(ctx, Effect.gen(function* () {
    const identity = yield* currentIdentity;
    if (!identity) {
      return [];
    }

    const threads = yield* findOwnedThreads(args.threadIds, identity.subject);
    return threads.flatMap((thread) => thread && !thread.parentThreadId && !thread.subagent ? [threadListRow(thread)] : []);
  })),
});

const setThreadTitle = Effect.fnUntraced(function* (args: { threadId: string; title: string; expectedTitle?: string }) {
  const thread = yield* requireOwnedThread(args.threadId);
  const title = args.title.trim();
  if (!title || title.length > MAX_THREAD_TITLE_LENGTH) {
    return yield* new ClientError({ code: "INVALID_THREAD_TITLE" });
  }
  if (args.expectedTitle !== undefined && thread.title !== args.expectedTitle) return false;

  const now = yield* Clock.currentTimeMillis;
  yield* dbWrite((db) => db.patch(thread._id, { title, updatedAt: now }));
  return true;
});

export const updateTitle = mutation({
  args: {
    threadId: v.string(),
    title: v.string(),
  },
  returns: v.null(),
  handler: (ctx, args) => runMutationHandler(ctx, Effect.as(setThreadTitle(args), null)),
});

export const updateGeneratedTitle = mutation({
  args: {
    threadId: v.string(),
    title: v.string(),
  },
  returns: v.boolean(),
  handler: (ctx, args) => runMutationHandler(ctx, setThreadTitle({ ...args, expectedTitle: DEFAULT_THREAD_TITLE })),
});

const siblingFeatureBranches = Effect.fnUntraced(function* (thread: Doc<"threads">) {
  const siblings = yield* dbRead((db) => db
    .query("threads")
    .withIndex("by_author_project_feature_branch", (q) =>
      q.eq("authorId", thread.authorId).eq("projectId", thread.projectId).gt("featureBranch", ""),
    )
    .collect());
  return siblings.flatMap((other) => other._id !== thread._id && other.featureBranch ? [other.featureBranch] : []);
});

export const claimFeatureBranchBeforeCheckout = mutation({
  args: {
    threadId: v.string(),
    preferredBranch: v.string(),
    takenBranches: v.array(v.string()),
  },
  returns: v.union(v.string(), v.null()),
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const thread = yield* requireOwnedThread(args.threadId);
    if (thread.headSha || !isTemporaryThreadFeatureBranch(thread.featureBranch, thread.threadId)) return null;
    const featureBranch = resolveAvailableThreadFeatureBranch(args.preferredBranch, [...args.takenBranches, ...yield* siblingFeatureBranches(thread)]);
    const now = yield* Clock.currentTimeMillis;
    yield* dbWrite((db) => db.patch(thread._id, { featureBranch, updatedAt: now }));
    return featureBranch;
  })),
});

export const updateGeneratedFeatureBranch = mutation({
  args: {
    threadId: v.string(),
    expectedBranch: v.string(),
    featureBranch: v.string(),
  },
  returns: v.boolean(),
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const thread = yield* requireOwnedThread(args.threadId);

    if (
      thread.worktreeStatus !== "ready"
      || thread.featureBranch !== args.expectedBranch
      || thread.committedAt !== undefined
      || thread.pullRequest !== undefined
    ) {
      return false;
    }

    const featureBranch = args.featureBranch.trim();
    if (!featureBranch || featureBranch.length > MAX_BRANCH_LENGTH) {
      return yield* new ClientError({ code: "INVALID_FEATURE_BRANCH" });
    }
    if ((yield* siblingFeatureBranches(thread)).some((other) => other.toLowerCase() === featureBranch.toLowerCase())) {
      return false;
    }
    const now = yield* Clock.currentTimeMillis;
    yield* dbWrite((db) => db.patch(thread._id, {
      featureBranch,
      gitStatusInvalidatedAt: now,
      gitStatusInvalidationReason: "manual",
      updatedAt: now,
    }));
    return true;
  })),
});

export const updateRegeneratedTitle = mutation({
  args: {
    threadId: v.string(),
    title: v.string(),
    expectedTitle: v.string(),
  },
  returns: v.boolean(),
  handler: (ctx, args) => runMutationHandler(ctx, setThreadTitle(args)),
});

export const setPinned = mutation({
  args: {
    threadId: v.string(),
    pinned: v.boolean(),
  },
  returns: v.null(),
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const thread = yield* requireOwnedThread(args.threadId);

    const now = yield* Clock.currentTimeMillis;
    yield* dbWrite((db) => db.patch(thread._id, {
      pinnedAt: args.pinned ? now : undefined,
      ...(args.pinned ? {
        settledOverride: undefined,
        settledAt: undefined,
        snoozedUntil: undefined,
        updatedAt: now,
      } : {}),
    }));
    return null;
  })),
});

export const setUnread = mutation({
  args: {
    threadId: v.string(),
    unread: v.boolean(),
    seenUnreadAt: v.optional(v.number()),
  },
  returns: v.null(),
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const thread = yield* requireOwnedThread(args.threadId);
    if (args.seenUnreadAt !== undefined && thread.unreadAt !== args.seenUnreadAt) return null;

    const unreadAt = args.unread ? yield* Clock.currentTimeMillis : undefined;
    yield* dbWrite((db) => db.patch(thread._id, { unreadAt }));
    return null;
  })),
});

export const setSnoozedUntil = mutation({
  args: {
    threadId: v.string(),
    snoozedUntil: v.union(v.number(), v.null()),
  },
  returns: v.null(),
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const thread = yield* requireOwnedThread(args.threadId);

    if (args.snoozedUntil !== null && activeRun(thread)) {
      return yield* new ClientError({
        code: "THREAD_IS_RUNNING",
        message: "A running thread cannot be snoozed.",
      });
    }

    const now = yield* Clock.currentTimeMillis;
    if (args.snoozedUntil !== null && args.snoozedUntil <= now) {
      return yield* new ClientError({ code: "INVALID_SNOOZE_TIME" });
    }

    yield* dbWrite((db) => db.patch(thread._id, {
      snoozedUntil: args.snoozedUntil ?? undefined,
    }));
    return null;
  })),
});

export const setSettlement = mutation({
  args: {
    threadId: v.string(),
    settled: v.boolean(),
  },
  returns: v.null(),
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const thread = yield* requireOwnedThread(args.threadId);

    if (args.settled && activeRun(thread)) {
      return yield* new ClientError({
        code: "THREAD_IS_RUNNING",
        message: "A running thread cannot be settled.",
      });
    }

    const now = yield* Clock.currentTimeMillis;
    yield* dbWrite((db) => db.patch(thread._id, {
      settledOverride: args.settled ? "settled" : "active",
      settledAt: args.settled ? now : undefined,
      pinnedAt: args.settled ? undefined : thread.pinnedAt,
      snoozedUntil: undefined,
      updatedAt: now,
    }));
    return null;
  })),
});

export const setAgentModelSelection = mutation({
  args: {
    threadId: v.string(),
    provider: requestedAgentProviderValidator,
    model: v.string(),
  },
  returns: v.null(),
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const thread = yield* requireOwnedThread(args.threadId);

    const model = args.model.trim();
    if (!isValidModelId(model)) {
      return yield* new ClientError({ code: "INVALID_AGENT_MODEL_SELECTION" });
    }

    yield* dbWrite((db) => db.patch(thread._id, {
      agentProvider: args.provider,
      agentModel: model,
      agentReasoningEffort: storedAgentProvider(thread.agentProvider) === args.provider && thread.agentModel === model
        ? storedReasoningEffort(thread.agentReasoningEffort)
        : undefined,
    }));
    return null;
  })),
});

export const get = query({
  args: {
    threadId: v.string(),
  },
  handler: (ctx, args) => runQueryHandler(ctx, Effect.gen(function* () {
    const identity = yield* currentIdentity;
    return identity ? yield* findOwnedThread(args.threadId, identity.subject) : null;
  })),
});

const requireCurrentThreadSandbox = Effect.fnUntraced(function* (sourceThread: Doc<"threads">, sandboxId?: string) {
  const thread = yield* machineThread(sourceThread);
  yield* requireOwnedProject(thread.projectId, thread.authorId);
  yield* requireThreadMachineAvailable(thread);
  if (sandboxId && threadMachineTarget(thread)?.sandboxId !== sandboxId) {
    return yield* new ClientError({ code: "THREAD_MACHINE_CHANGED", message: "The thread machine changed. Try again." });
  }
});

export const reserveThreadSandbox = mutation({
  args: machineKeyArgs,
  returns: v.null(),
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const thread = yield* requireOwnedThread(args.threadId);
    yield* requireCurrentThreadSandbox(thread, args.sandboxId);
    if (thread.sandboxId) {
      const now = yield* Clock.currentTimeMillis;
      yield* dbWrite((db) => db.patch(thread._id, { sandboxLastActiveAt: now }));
    }
    return null;
  })),
});

export const markSandboxAwakeFromAgentInternal = internalMutation({
  args: {
    threadId: v.string(),
    tokenHash: v.string(),
    assistantMessageId: v.string(),
  },
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const { thread } = yield* requireAgentPersistenceGrant(args);
    yield* markThreadSandboxStarted(thread, yield* Clock.currentTimeMillis);
    return null;
  })),
});

export const markSandboxAwakeFromAgent = action({
  args: {
    threadId: v.string(),
    persistenceToken: v.string(),
    assistantMessageId: v.string(),
  },
  handler: (ctx, args): Promise<null> => runDefaultAction(ctx, Effect.gen(function* () {
    return yield* runMutation(internal.threads.markSandboxAwakeFromAgentInternal, {
      threadId: args.threadId,
      tokenHash: yield* hashAgentPersistenceToken(args.persistenceToken),
      assistantMessageId: args.assistantMessageId,
    });
  })),
});

const gitBlockedTurn = {
  stepName: "gitLease",
  message: "Git was using the workspace when this turn tried to start. Send your message again when Git finishes.",
};

const setTaskRunStarted = Effect.fnUntraced(function* (
  thread: Doc<"threads">,
  { runId, assistantMessageId }: { runId: string; assistantMessageId: string },
) {
  const now = yield* Clock.currentTimeMillis;
  const queued = queuedRun(thread);
  if (thread.lastRun?.runId === runId) {
    if (queued?.assistantMessageId === assistantMessageId) yield* dbWrite((db) => db.patch(thread._id, { run: undefined }));
    return false;
  }
  const active = activeRun(thread);
  if (active) return active.runId === runId;
  if (queued?.assistantMessageId !== assistantMessageId) return false;
  if (queued.expiresAt <= now) {
    const machine = yield* machineThread(thread);
    const claimedSinceExpiry = (owner: Doc<"threads">) =>
      owner.gitLease && owner.gitLease.startedAt >= queued.expiresAt && isGitLeaseActive(owner, now);
    if (claimedSinceExpiry(thread) || claimedSinceExpiry(machine)) return null;
  }
  yield* dbWrite((db) => db.patch(thread._id, {
    run: { status: "running", runId, assistantMessageId },
    lastRun: thread.lastRun && { runId: thread.lastRun.runId },
    ...(thread.sandboxId && !thread.sandboxDeletionClaim ? { sandboxLastActiveAt: now } : {}),
    snoozedUntil: undefined,
    settledOverride: undefined,
    settledAt: undefined,
    updatedAt: now,
  }));
  return true;
});

export const markRunStarted = mutation({
  args: {
    threadId: v.string(),
    runId: v.string(),
    assistantMessageId: v.string(),
  },
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const thread = yield* requireOwnedThread(args.threadId);
    return (yield* setTaskRunStarted(thread, args)) === true;
  })),
});

export const markTaskTurnStartedInternal = internalMutation({
  args: {
    threadId: v.string(),
    assistantMessageId: v.string(),
    tokenHash: v.string(),
    runId: v.string(),
    sandboxId: v.optional(v.string()),
  },
  returns: v.union(v.boolean(), v.null()),
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const { thread } = yield* requireAgentPersistenceGrant(args);
    yield* requireCurrentThreadSandbox(thread, args.sandboxId);
    const started = yield* setTaskRunStarted(thread, args);
    if (started !== null) return started;
    const occurredAt = yield* Clock.currentTimeMillis;
    yield* endRun(thread, {
      runId: args.runId,
      assistantMessageId: args.assistantMessageId,
      issue: { ...gitBlockedTurn, runId: args.runId, occurredAt },
    }, thread.parentThreadId ? {} : { unreadAt: occurredAt });
    return null;
  })),
});

const handOverRun = Effect.fnUntraced(function* (thread: Doc<"threads">, args: { fromRunId: string; toRunId: string }) {
  if (thread.lastRun?.runId === args.toRunId) return true;
  const run = activeRun(thread);
  if (thread.lastRun?.runId === args.fromRunId || !run || run.stopped) return false;
  if (run.runId !== args.fromRunId && run.runId !== args.toRunId) return false;
  const now = yield* Clock.currentTimeMillis;
  yield* dbWrite((db) => db.patch(thread._id, { run: { ...run, runId: args.toRunId }, updatedAt: now }));
  return true;
});

const handOverArgs = { fromRunId: v.string(), toRunId: v.string() };

export const handOverRunFromAgentInternal = internalMutation({
  args: { threadId: v.string(), assistantMessageId: v.string(), tokenHash: v.string(), ...handOverArgs },
  returns: v.boolean(),
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const { thread } = yield* requireAgentPersistenceGrant(args);
    return yield* handOverRun(thread, args);
  })),
});

export const handOverRunFromAgent = action({
  args: { threadId: v.string(), assistantMessageId: v.string(), persistenceToken: v.string(), ...handOverArgs },
  returns: v.boolean(),
  handler: (ctx, args): Promise<boolean> => runDefaultAction(ctx, Effect.gen(function* () {
    const { persistenceToken, ...handover } = args;
    return yield* runMutation(internal.threads.handOverRunFromAgentInternal, {
      ...handover,
      tokenHash: yield* hashAgentPersistenceToken(persistenceToken),
    });
  })),
});

export const recoverRun = mutation({
  args: { threadId: v.string(), ...handOverArgs },
  returns: v.boolean(),
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const thread = yield* requireOwnedThread(args.threadId);
    return yield* handOverRun(thread, args);
  })),
});

export const stopActiveTurn = mutation({
  args: { threadId: v.string(), runId: v.string(), assistantMessageId: v.optional(v.string()) },
  returns: v.union(v.string(), v.null()),
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const thread = yield* requireOwnedThread(args.threadId);
    const run = activeRun(thread);
    if (!run || (run.runId !== args.runId && run.assistantMessageId !== args.assistantMessageId)) return null;
    if (!run.stopped) yield* dbWrite((db) => db.patch(thread._id, {
      run: { ...run, stopped: true },
      ...(thread.autopilot?.automaticAssistantMessageId === run.assistantMessageId
        ? { autopilot: { ...thread.autopilot, stoppedRunId: run.runId } }
        : {}),
    }));
    return run.runId;
  })),
});

export const markTaskTurnStartedFromAgent = action({
  args: {
    threadId: v.string(),
    assistantMessageId: v.string(),
    persistenceToken: v.string(),
    runId: v.string(),
    sandboxId: v.optional(v.string()),
  },
  returns: v.boolean(),
  handler: (ctx, args): Promise<boolean> => runDefaultAction(ctx, Effect.gen(function* () {
    const { persistenceToken, ...turn } = args;
    const started = yield* runMutation(internal.threads.markTaskTurnStartedInternal, {
      ...turn,
      tokenHash: yield* hashAgentPersistenceToken(persistenceToken),
    });
    if (started === null) return yield* new ClientError({ code: "GIT_OPERATION_ACTIVE", message: gitBlockedTurn.message });
    return started;
  })),
});

function anotherRunActive(thread: Doc<"threads">, runId: string) {
  const run = activeRun(thread);
  return run !== undefined && run.runId !== runId;
}

function isLatestRun(thread: Doc<"threads">, run: { runId: string; assistantMessageId?: string }) {
  const active = activeRun(thread);
  if (active) return active.runId === run.runId;
  const queued = queuedRun(thread);
  if (queued) return queued.assistantMessageId === run.assistantMessageId;
  return thread.lastRun?.runId === run.runId;
}

const applyRunIssue = Effect.fnUntraced(function* (
  thread: Doc<"threads">,
  issue: RunIssue,
  options: { assistantMessageId?: string; neverLaunched?: boolean; replaceSameRun?: boolean } = {},
) {
  const { assistantMessageId, neverLaunched } = options;
  if (neverLaunched ? activeRun(thread) : !isLatestRun(thread, { runId: issue.runId, assistantMessageId })) {
    return null;
  }

  const previous = thread.lastRun?.issue;
  const sameRun = previous?.runId === issue.runId;
  if (!options.replaceSameRun && (sameRun || thread.lastRun?.stop?.diagnostic?.runId === issue.runId)) return null;

  if (!sameRun || previous.stepName !== gitBlockedTurn.stepName) {
    yield* endRun(thread, {
      runId: neverLaunched ? thread.lastRun?.runId ?? issue.runId : issue.runId,
      issue: boundedRunIssue(issue),
      assistantMessageId,
    });
  }
  return autopilotFollowUp(thread, { runId: issue.runId, outcome: "failed", canPublish: false });
});

export const recordAgentRunIssue = mutation({
  args: {
    threadId: v.string(),
    issue: runIssueValidator,
    assistantMessageId: v.optional(v.string()),
    neverLaunched: v.optional(v.boolean()),
  },
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const thread = yield* requireOwnedThread(args.threadId);

    return yield* applyRunIssue(thread, args.issue, {
      assistantMessageId: args.assistantMessageId,
      neverLaunched: args.neverLaunched,
    });
  })),
});

export interface RunFinishedFromAgent {
  readonly autopilot: AutopilotFollowUp;
  readonly wake: string[];
  readonly wakeNow?: string[];
  readonly crewReportsWaiting?: boolean;
}

const wakeAfterRun = Effect.fnUntraced(function* (thread: Doc<"threads">, runId: string, outcome?: RunOutcome) {
  const latest = yield* dbRead((db) => db.get(thread._id));
  const wake = latest ? yield* subagentWakeTargets(latest, runId) : [];
  const wakeNow = yield* Effect.filter(wake, (threadId) => nothingToBatch(threadId, thread.authorId));
  return {
    wake,
    ...(wakeNow.length > 0 ? { wakeNow } : {}),
    ...(thread.pilot && outcome !== "cancelled" ? { crewReportsWaiting: yield* crewReportsWaiting(thread) } : {}),
  };
});

export const recordAgentRunIssueFromAgentInternal = internalMutation({
  args: {
    threadId: v.string(),
    assistantMessageId: v.string(),
    tokenHash: v.string(),
    issue: runIssueValidator,
  },
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const { thread, assistant } = yield* requireAgentPersistenceGrant(args);
    const autopilot = yield* applyRunIssue(thread, args.issue, {
      assistantMessageId: args.assistantMessageId,
      replaceSameRun: true,
    });
    if (!anotherRunActive(thread, args.issue.runId)) {
      yield* dbWrite((db) => db.patch(assistant._id, { agentPersistenceTokenHash: undefined }));
    }
    return { autopilot, ...(yield* wakeAfterRun(thread, args.issue.runId)) };
  })),
});

export const recordAgentRunIssueFromAgent = action({
  args: {
    threadId: v.string(),
    assistantMessageId: v.string(),
    persistenceToken: v.string(),
    issue: runIssueValidator,
  },
  handler: (ctx, args): Promise<RunFinishedFromAgent> => runDefaultAction(ctx, Effect.gen(function* () {
    return yield* runMutation(internal.threads.recordAgentRunIssueFromAgentInternal, {
      threadId: args.threadId,
      assistantMessageId: args.assistantMessageId,
      tokenHash: yield* hashAgentPersistenceToken(args.persistenceToken),
      issue: args.issue,
    });
  })),
});

const applyRunFinished = Effect.fnUntraced(function* (
  thread: Doc<"threads">,
  run?: { runId: string; outcome?: RunOutcome; assistantMessageId?: string },
) {
  if (run && !isLatestRun(thread, run)) {
    return null;
  }

  const now = yield* Clock.currentTimeMillis;
  const followUp = run
    ? autopilotFollowUp(thread, { ...run, outcome: run.outcome ?? "failed", canPublish: !isGitLeaseActive(thread, now) })
    : null;
  const endedBefore = run && !thread.run && thread.lastRun?.runId === run.runId;
  if (endedBefore && run.outcome !== "cancelled" && !followUp?.automatic) return followUp;
  yield* endRun(thread, run ?? {}, followUp?.automatic
    ? { gitLease: { operationId: autopilotPublishOperationId(followUp.runId), action: "commit_push", startedAt: now } }
    : {});
  return followUp;
});

export const markRunFinished = mutation({
  args: {
    threadId: v.string(),
    runId: v.optional(v.string()),
    cancelledAssistantMessageId: v.optional(v.string()),
  },
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const thread = yield* requireOwnedThread(args.threadId);

    return yield* applyRunFinished(
      thread,
      args.runId
        ? {
            runId: args.runId,
            outcome: args.cancelledAssistantMessageId ? "cancelled" : "failed",
            assistantMessageId: args.cancelledAssistantMessageId,
          }
        : undefined,
    );
  })),
});

export const markRunFinishedFromAgentInternal = internalMutation({
  args: {
    threadId: v.string(),
    assistantMessageId: v.string(),
    tokenHash: v.string(),
    runId: v.string(),
    outcome: v.optional(runOutcomeValidator),
  },
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const { thread, assistant } = yield* requireAgentPersistenceGrant(args);
    const autopilot = yield* applyRunFinished(thread, {
      runId: args.runId,
      outcome: args.outcome,
      assistantMessageId: args.assistantMessageId,
    });
    if (!anotherRunActive(thread, args.runId)) {
      yield* dbWrite((db) => db.patch(assistant._id, { agentPersistenceTokenHash: undefined }));
    }
    return { autopilot, ...(yield* wakeAfterRun(thread, args.runId, args.outcome)) };
  })),
});

export const markRunFinishedFromAgent = action({
  args: {
    threadId: v.string(),
    assistantMessageId: v.string(),
    persistenceToken: v.string(),
    runId: v.string(),
    outcome: v.optional(runOutcomeValidator),
  },
  handler: (ctx, args): Promise<RunFinishedFromAgent> => runDefaultAction(ctx, Effect.gen(function* () {
    return yield* runMutation(internal.threads.markRunFinishedFromAgentInternal, {
      threadId: args.threadId,
      assistantMessageId: args.assistantMessageId,
      tokenHash: yield* hashAgentPersistenceToken(args.persistenceToken),
      runId: args.runId,
      outcome: args.outcome,
    });
  })),
});

const gitOperationInputValidator = {
  commitMessage: v.optional(v.string()),
  pullRequestTitle: v.optional(v.string()),
  pullRequestBody: v.optional(v.string()),
  pullRequestDraft: v.optional(v.boolean()),
};

const releaseGitLease = (thread: Doc<"threads">, updatedAt: number) =>
  dbWrite((db) => db.patch(thread._id, { gitLease: undefined, updatedAt }));

const findGitOperation = (operationId: string) => dbRead((db) => db.query("gitOperations")
  .withIndex("by_operation_id", (q) => q.eq("operationId", operationId)).unique());

const gitAttemptArgs = v.object({ threadId: v.string(), operationId: v.string(), attempt: v.number() });

const requireGitAttempt = Effect.fnUntraced(function* ({ threadId, operationId, attempt }: Infer<typeof gitAttemptArgs>) {
  const thread = yield* requireOwnedThread(threadId);
  const operation = yield* findGitOperation(operationId);
  if (!operation || operation.threadId !== threadId) return yield* new ClientError({ code: "OPERATION_NOT_FOUND" });
  if (thread.gitLease?.operationId !== operationId || operation.status !== "running" || operation.attempt !== attempt) {
    return yield* new ClientError({ code: "STALE_GIT_ATTEMPT" });
  }
  return { thread, operation };
});

const finalizeGitLease = Effect.fnUntraced(function* (threadId: string, operationId: string, attempt?: number) {
  const thread = yield* requireOwnedThread(threadId);
  if (thread.gitLease?.operationId !== operationId) return null;
  const operation = yield* findGitOperation(operationId);
  const activeAttempt = operation?.threadId === threadId && operation.status === "running" ? operation.attempt : undefined;
  if (activeAttempt === attempt) yield* releaseGitLease(thread, yield* Clock.currentTimeMillis);
  return null;
});

export const beginGitMutation = mutation({
  args: {
    threadId: v.string(),
    mutationId: v.string(),
    action: gitMutationActionValidator,
  },
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const thread = yield* requireOwnedThread(args.threadId);
    yield* requireThreadMachineAvailable(thread);
    const now = yield* Clock.currentTimeMillis;
    if (isGitLeaseActive(thread, now)) {
      return {
        acquired: false as const,
        activeAction: thread.gitLease?.action,
      };
    }

    yield* dbWrite((db) => db.patch(thread._id, {
      gitLease: { operationId: args.mutationId, action: args.action, startedAt: now },
      updatedAt: now,
    }));

    return { acquired: true as const };
  })),
});

export const endGitMutation = mutation({
  args: {
    threadId: v.string(),
    mutationId: v.string(),
  },
  returns: v.null(),
  handler: (ctx, args) => runMutationHandler(ctx, finalizeGitLease(args.threadId, args.mutationId)),
});

export const getGitOperation = query({
  args: { threadId: v.string(), operationId: v.string() },
  handler: (ctx, args) => runQueryHandler(ctx, Effect.gen(function* () {
    const thread = yield* requireOwnedThread(args.threadId);
    const operation = yield* findGitOperation(args.operationId);
    return operation?.threadId === thread.threadId ? operation : null;
  })),
});

export const getLatestGitOperation = query({
  args: { threadId: v.string() },
  handler: (ctx, args) => runQueryHandler(ctx, Effect.gen(function* () {
    yield* requireOwnedThread(args.threadId);
    return yield* dbRead((db) => db
      .query("gitOperations")
      .withIndex("by_thread_created", (q) => q.eq("threadId", args.threadId))
      .order("desc")
      .first());
  })),
});

export const beginGitOperation = mutation({
  args: {
    threadId: v.string(),
    projectId: v.string(),
    operationId: v.string(),
    action: gitWorkflowActionValidator,
    requireIdle: v.optional(v.boolean()),
    ...gitOperationInputValidator,
  },
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const thread = yield* requireOwnedThread(args.threadId);
    if (thread.projectId !== args.projectId) {
      return yield* new ClientError({ code: "THREAD_NOT_FOUND" });
    }
    yield* requireThreadMachineAvailable(thread);

    const now = yield* Clock.currentTimeMillis;
    if (args.requireIdle && (yield* isThreadMachineBusy(thread, now))) {
      return { acquired: false as const, reason: "busy" as const, activeAction: undefined, operation: null };
    }
    const existing = yield* findGitOperation(args.operationId);

    if (existing && (
      existing.threadId !== args.threadId ||
      existing.authorId !== thread.authorId ||
      existing.requestedAction !== args.action
    )) {
      return yield* new ClientError({ code: "OPERATION_ID_CONFLICT" });
    }

    if (existing?.status === "succeeded") {
      return { acquired: false as const, reason: "completed" as const, operation: existing };
    }

    if (isGitLeaseActive(thread, now) && (existing || thread.gitLease?.operationId !== args.operationId)) {
      return {
        acquired: false as const,
        reason: thread.gitLease?.operationId === args.operationId ? "running" as const : "conflict" as const,
        activeAction: thread.gitLease?.action,
        operation: existing ?? null,
      };
    }

    const operationId = existing?._id ?? (yield* dbWrite((db) => db.insert("gitOperations", {
      operationId: args.operationId,
      threadId: args.threadId,
      projectId: args.projectId,
      authorId: thread.authorId,
      requestedAction: args.action,
      status: "running",
      currentPhase: nextGitWorkflowPhase(args.action, []),
      phaseResults: [],
      commitMessage: args.commitMessage,
      pullRequestTitle: args.pullRequestTitle,
      pullRequestBody: args.pullRequestBody,
      pullRequestDraft: args.pullRequestDraft,
      attempt: 1,
      createdAt: now,
      updatedAt: now,
    })));
    if (existing) {
      yield* dbWrite((db) => db.patch(existing._id, {
        status: "running",
        currentPhase: nextGitWorkflowPhase(existing.requestedAction, existing.phaseResults),
        failure: undefined,
        attempt: existing.attempt + 1,
        updatedAt: now,
        completedAt: undefined,
      }));
    }
    const operation = yield* dbRead((db) => db.get(operationId));
    if (!operation) return yield* new ClientError({ code: "OPERATION_NOT_FOUND" });

    yield* dbWrite((db) => db.patch(thread._id, {
      gitLease: { operationId: args.operationId, action: args.action, startedAt: now },
      updatedAt: now,
    }));
    return { acquired: true as const, operation };
  })),
});

type StoredGitPhaseResult = Doc<"gitOperations">["phaseResults"][number];

function replacePhaseResult(
  results: StoredGitPhaseResult[],
  result: StoredGitPhaseResult,
) {
  return [...results.filter((item) => item.phase !== result.phase), result];
}

export const startGitOperationPhase = mutation({
  args: {
    ...gitAttemptArgs.fields,
    phase: gitWorkflowPhaseValidator,
  },
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const { operation } = yield* requireGitAttempt(args);
    const now = yield* Clock.currentTimeMillis;
    const result = { phase: args.phase, status: "running" as const, startedAt: now };
    yield* dbWrite((db) => db.patch(operation._id, {
      currentPhase: args.phase,
      phaseResults: replacePhaseResult(operation.phaseResults, result),
      updatedAt: now,
    }));
    return null;
  })),
});

export const completeGitOperationPhase = mutation({
  args: {
    ...gitAttemptArgs.fields,
    result: gitWorkflowPhaseResultValidator,
    branch: v.optional(v.string()),
    baseBranch: v.optional(v.string()),
    commitSha: v.optional(v.string()),
    commitMessage: v.optional(v.string()),
    pushResult: v.optional(gitWorkflowPushResultValidator),
    pullRequestNumber: v.optional(v.number()),
    pullRequestUrl: v.optional(v.string()),
  },
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const { operation } = yield* requireGitAttempt(args);
    const phaseResults = replacePhaseResult(operation.phaseResults, args.result);
    const now = yield* Clock.currentTimeMillis;
    yield* dbWrite((db) => db.patch(operation._id, {
      phaseResults,
      currentPhase: nextGitWorkflowPhase(operation.requestedAction, phaseResults),
      branch: args.branch ?? operation.branch,
      baseBranch: args.baseBranch ?? operation.baseBranch,
      commitSha: args.commitSha ?? operation.commitSha,
      commitMessage: args.commitMessage ?? operation.commitMessage,
      pushResult: args.pushResult ?? operation.pushResult,
      pullRequestNumber: args.pullRequestNumber ?? operation.pullRequestNumber,
      pullRequestUrl: args.pullRequestUrl ?? operation.pullRequestUrl,
      failure: undefined,
      updatedAt: now,
    }));
    return null;
  })),
});

export const failGitOperation = mutation({
  args: {
    ...gitAttemptArgs.fields,
    result: gitWorkflowPhaseResultValidator,
    failure: gitWorkflowFailureValidator,
  },
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const { thread, operation } = yield* requireGitAttempt(args);
    const now = yield* Clock.currentTimeMillis;
    yield* dbWrite((db) => db.patch(operation._id, {
      status: "failed",
      currentPhase: args.failure.phase,
      phaseResults: replacePhaseResult(operation.phaseResults, args.result),
      failure: args.failure,
      updatedAt: now,
      completedAt: now,
    }));
    yield* releaseGitLease(thread, now);
    return null;
  })),
});

export const completeGitOperation = mutation({
  args: gitAttemptArgs,
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const { thread, operation } = yield* requireGitAttempt(args);
    const now = yield* Clock.currentTimeMillis;
    yield* dbWrite((db) => db.patch(operation._id, {
      status: "succeeded",
      currentPhase: undefined,
      failure: undefined,
      updatedAt: now,
      completedAt: now,
    }));
    yield* releaseGitLease(thread, now);
    return null;
  })),
});

export const releaseGitOperationLease = mutation({
  args: gitAttemptArgs,
  handler: (ctx, args) => runMutationHandler(ctx, finalizeGitLease(args.threadId, args.operationId, args.attempt)),
});

export const updateGitStatus = mutation({
  args: {
    threadId: v.string(),
    status: threadGitStatusValidator,
  },
  returns: v.null(),
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const thread = yield* requireOwnedThread(args.threadId);
    const stored = thread.gitStatus;
    const unchanged = stored !== undefined
      && (thread.gitStatusInvalidatedAt ?? 0) <= stored.checkedAt
      && Equal.equals(
        { ...stored, checkedAt: 0, remoteCheckedAt: 0 },
        { ...args.status, checkedAt: 0, remoteCheckedAt: 0 },
      );
    if (unchanged) return null;
    const now = yield* Clock.currentTimeMillis;
    yield* dbWrite((db) => db.patch(thread._id, { gitStatus: args.status, updatedAt: now }));
    return null;
  })),
});

export const recordPullRequestCiOutcome = mutation({
  args: {
    projectId: v.string(),
    number: v.number(),
    checks: githubPullRequestChecksSummaryValidator,
  },
  returns: v.null(),
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const authorId = yield* currentUserId;
    const ciOutcome = completedCiOutcome(args.number, args.checks, yield* Clock.currentTimeMillis);
    if (!ciOutcome || !(yield* findOwnedProject(args.projectId, authorId))) return null;
    for (const thread of yield* threadsOnPullRequest(authorId, args.projectId, args.number)) {
      yield* dbWrite((db) => db.patch(thread._id, { pullRequestCiOutcome: ciOutcome }));
    }
    return null;
  })),
});

export const invalidateGitStatus = mutation({
  args: {
    threadId: v.string(),
    reason: gitStatusInvalidationReasonValidator,
  },
  returns: v.null(),
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const thread = yield* requireOwnedThread(args.threadId);
    const now = yield* Clock.currentTimeMillis;
    yield* dbWrite((db) => db.patch(thread._id, {
      gitStatusInvalidatedAt: now,
      gitStatusInvalidationReason: args.reason,
      updatedAt: now,
    }));
    return null;
  })),
});

export const markPullRequestCreated = mutation({
  args: {
    threadId: v.string(),
    branch: v.string(),
    url: v.string(),
    number: v.number(),
  },
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const thread = yield* requireOwnedThread(args.threadId);
    const project = yield* requireOwnedProject(thread.projectId, thread.authorId);
    const now = yield* Clock.currentTimeMillis;
    const autopilot = initialAutopilotState({
      enabled: true,
      repository: thread.pullRequest?.imported?.baseRepository ?? project.repoFullName,
      pullRequestNumber: args.number,
      organizationId: yield* identityOrganizationId,
      now,
    });

    yield* dbWrite((db) => db.patch(thread._id, {
      autopilot: thread.autopilot?.pullRequestKey === autopilot.pullRequestKey ? thread.autopilot : autopilot,
      pullRequest: { ...thread.pullRequest, number: args.number, url: args.url, branch: args.branch },
      gitStatusInvalidatedAt: now,
      gitStatusInvalidationReason: "pull_request",
      updatedAt: now,
    }));

    return null;
  })),
});

export const markChangesCommitted = mutation({
  args: {
    threadId: v.string(),
    status: v.union(v.literal("committed"), v.literal("pushed")),
    branch: v.string(),
    commitSha: v.string(),
  },
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const thread = yield* requireOwnedThread(args.threadId);
    const now = yield* Clock.currentTimeMillis;

    yield* dbWrite((db) => db.patch(thread._id, {
      headSha: args.commitSha,
      upstreamBranch: args.status === "pushed" ? `origin/${args.branch}` : thread.upstreamBranch,
      committedAt: now,
      gitStatusInvalidatedAt: now,
      gitStatusInvalidationReason: args.status === "pushed" ? "push" : "commit",
      updatedAt: now,
    }));

    return null;
  })),
});

export const removeInternal = internalMutation({
  args: {
    authorId: v.string(),
    threadId: v.string(),
  },
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const thread = yield* requireOwnedThread(args.threadId, args.authorId);
    const owners = [thread, ...(yield* subagentDescendants(thread))];
    const sideThreads = yield* Effect.forEach(owners, listOwnedSideThreads, { concurrency: "unbounded" });
    if (thread.pilot) yield* releaseCrew(thread);
    yield* deleteThreads(thread.authorId, [...owners, ...sideThreads.flat()]);
    return { projectId: thread.projectId };
  })),
});
