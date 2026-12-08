import { activeRun, isThreadBusy, queuedRun } from "@autopr/shared/thread-run";
import { ConvexError, v, type Infer } from "convex/values";

import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { action, internalMutation, internalQuery, mutation, query, type MutationCtx, type QueryCtx } from "./_generated/server";
import {
  hashAgentPersistenceToken,
  requireAgentPersistenceGrant,
} from "./lib/agentPersistence";
import { completedCiOutcome } from "./lib/modelScorecard";
import { boundedRunIssue, endRun, machineThread, markThreadSandboxStarted, runIssueValidator, type RunIssue } from "./lib/agentRun";
import {
  findOwnedProject,
  findOwnedThread,
  identityOrganizationId,
  requireOwnedProject,
  requireOwnedThread,
  requireUserId,
} from "./lib/auth";
import { deleteThreadData } from "./lib/cascadeDelete";
import {
  autopilotFollowUp,
  autopilotPublishOperationId,
  initialAutopilotState,
  type RunOutcome,
  runOutcomeValidator,
} from "./lib/autopilot";
import { releaseCrew } from "./lib/pilot";
import { pilotDrive, deleteDriveData } from "./lib/drive";
import { boundedError } from "./lib/errors";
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
import {
  DEFAULT_THREAD_TITLE,
  MAX_BRANCH_LENGTH,
  readyThreadWorktree,
  worktreeStatusValidator,
} from "./lib/threadWorktree";
import {
  requireThreadMachineAvailable,
  threadMachineTarget,
  THREAD_MACHINE_DELETION_LEASE_MS,
} from "./lib/threadMachine";

type AutopilotFollowUp = ReturnType<typeof autopilotFollowUp>;

const MAX_THREAD_TITLE_LENGTH = 200;
const WORKTREE_PROVISION_LEASE_MS = 10 * 60_000;

export const create = mutation({
  args: {
    projectId: v.string(),
    title: v.optional(v.string()),
    baseBranch: v.optional(v.string()),
    agentProvider: v.optional(requestedAgentProviderValidator),
    agentModel: v.optional(v.string()),
    agentReasoningEffort: v.optional(requestedReasoningEffortValidator),
  },
  handler: async (ctx, args) => {
    const authorId = await requireUserId(ctx);
    const { projectId, ...thread } = args;
    return await insertNewThread(ctx, authorId, await requireOwnedProject(ctx, projectId, authorId), thread);
  },
});

async function hasMessages(ctx: QueryCtx, threadId: string) {
  const message = await ctx.db
    .query("messages")
    .withIndex("by_thread", (q) => q.eq("threadId", threadId))
    .first();
  return message !== null;
}

async function listOwnedSideThreads(ctx: QueryCtx, parent: Doc<"threads">) {
  const threads = await ctx.db
    .query("threads")
    .withIndex("by_parent", (q) => q.eq("parentThreadId", parent.threadId))
    .order("desc")
    .collect();
  return threads.filter((thread) => thread.authorId === parent.authorId);
}

export const createSideThread = mutation({
  args: {
    parentThreadId: v.string(),
  },
  handler: async (ctx, args) => {
    const parent = await requireOwnedThread(ctx, args.parentThreadId);
    if (parent.parentThreadId) {
      throw new ConvexError({ code: "SIDE_THREAD_NESTING" });
    }

    for (const sideThread of await listOwnedSideThreads(ctx, parent)) {
      if (!activeRun(sideThread) && !await hasMessages(ctx, sideThread.threadId)) {
        return sideThread.threadId;
      }
    }

    const now = Date.now();
    const threadId = crypto.randomUUID();
    await ctx.db.insert("threads", {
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
    });

    return threadId;
  },
});

export const listSideThreads = query({
  args: {
    parentThreadId: v.string(),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    const parent = identity ? await findOwnedThread(ctx, args.parentThreadId, identity.subject) : null;
    if (!parent) return [];

    return await Promise.all((await listOwnedSideThreads(ctx, parent)).map(async (thread) => ({
      threadId: thread.threadId,
      title: thread.title,
      createdAt: thread.createdAt,
      hasMessages: await hasMessages(ctx, thread.threadId),
    })));
  },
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
  handler: async (ctx, args) => {
    const authorId = await requireUserId(ctx);
    const project = await requireOwnedProject(ctx, args.projectId, authorId);

    const existing = await ctx.db
      .query("threads")
      .withIndex("by_author_project_pull_request", (q) =>
        q.eq("authorId", authorId).eq("projectId", args.projectId).eq("pullRequest.number", args.pullRequest.number),
      )
      .first();
    if (existing) return { threadId: existing.threadId, reused: true };

    const agentSettings = project.agentSettings ?? DEFAULT_PROJECT_SETTINGS;
    const projectModel = storedModelSelection(agentSettings.model);

    const now = Date.now();
    const threadId = crypto.randomUUID();
    await ctx.db.insert("threads", {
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
    });
    return { threadId, reused: false };
  },
});

export const attachGithubPullRequest = mutation({
  args: { projectId: v.string(), threadId: v.string(), pullRequest: githubPullRequestInputValidator },
  handler: async (ctx, args) => {
    const { thread } = await requireOwnedThreadInProject(
      ctx, args.projectId, args.threadId, await requireUserId(ctx),
    );
    if (thread.pullRequest?.number === args.pullRequest.number) {
      return { threadId: thread.threadId, reused: true };
    }
    if (thread.pullRequest) {
      throw new ConvexError({ code: "THREAD_ALREADY_HAS_PULL_REQUEST" });
    }
    const existingMessage = await ctx.db
      .query("messages")
      .withIndex("by_thread", (q) => q.eq("threadId", args.threadId))
      .first();
    if (!isThreadCompatibleWithGithubPullRequest({
      ...thread,
      hasMessages: Boolean(existingMessage),
    })) {
      throw new ConvexError({
        code: "THREAD_NOT_COMPATIBLE",
        message: "Choose a thread that has not started and does not have a materialized worktree.",
      });
    }

    const now = Date.now();
    await ctx.db.patch(thread._id, {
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
    });
    return { threadId: thread.threadId, reused: false };
  },
});

export const getWorktreeContextInternal = internalQuery({
  args: {
    authorId: v.string(),
    projectId: v.string(),
    threadId: v.string(),
  },
  handler: async (ctx, args) => {
    return await requireOwnedThreadInProject(ctx, args.projectId, args.threadId, args.authorId);
  },
});

async function requireOwnedThreadInProject(
  ctx: QueryCtx,
  projectId: string,
  threadId: string,
  authorId: string,
) {
  const [project, thread] = await Promise.all([
    requireOwnedProject(ctx, projectId, authorId),
    requireOwnedThread(ctx, threadId, authorId),
  ]);
  if (thread.projectId !== projectId) throw new ConvexError({ code: "UNAUTHORIZED" });
  return { project, thread };
}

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
  handler: async (ctx, args) => {
    const thread = await requireOwnedThread(ctx, args.threadId, args.authorId);
    requireThreadMachineAvailable(thread);
    if (readyThreadWorktree(thread)) return { acquired: false, ready: true };
    if (thread.parentThreadId) {
      throw new ConvexError({ code: "THREAD_WORKTREE_NOT_ENABLED" });
    }
    if (
      (thread.baseBranch && thread.baseBranch !== args.baseBranch) ||
      (thread.featureBranch && thread.featureBranch !== args.featureBranch)
    ) {
      throw new ConvexError({ code: "THREAD_WORKTREE_METADATA_CONFLICT" });
    }

    const now = Date.now();
    if (
      thread.worktreeStatus === "provisioning"
      && thread.worktreeUpdatedAt
      && now - thread.worktreeUpdatedAt < WORKTREE_PROVISION_LEASE_MS
    ) {
      return { acquired: false };
    }
    const shouldInvalidate = thread.worktreeStatus !== "ready";
    await ctx.db.patch(thread._id, {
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
    });
    return { acquired: true, sandboxId: thread.sandboxId };
  },
});

export const recordThreadMachineInternal = internalMutation({
  args: {
    authorId: v.string(),
    threadId: v.string(),
    attemptId: v.string(),
    sandboxId: v.string(),
  },
  returns: v.boolean(),
  handler: async (ctx, args) => {
    const thread = await requireOwnedThread(ctx, args.threadId, args.authorId);
    if (thread.worktreeStatus !== "provisioning" || thread.worktreeProvisionAttemptId !== args.attemptId
      || thread.sandboxId || thread.sandboxDeletionClaim) return false;
    const now = Date.now();
    await ctx.db.patch(thread._id, {
      sandboxId: args.sandboxId,
      worktreeUpdatedAt: now,
      sandboxRuntimeStatus: "started",
      sandboxLastActiveAt: now,
    });
    return true;
  },
});

const machineSetupArgs = { threadId: v.string(), attemptId: v.string(), sandboxId: v.string() };

async function requireMachineSetupAttempt(ctx: MutationCtx, args: { threadId: string; attemptId: string; sandboxId: string }) {
  const thread = await requireOwnedThread(ctx, args.threadId);
  const current = thread.worktreeStatus === "provisioning"
    && thread.worktreeProvisionAttemptId === args.attemptId
    && thread.sandboxId === args.sandboxId
    && !thread.sandboxDeletionClaim;
  return current ? thread : null;
}

export const completeThreadMachineSetup = mutation({
  args: { ...machineSetupArgs, worktreePath: v.string(), headSha: v.string(), upstreamBranch: v.optional(v.string()) },
  returns: v.boolean(),
  handler: async (ctx, args) => {
    const thread = await requireMachineSetupAttempt(ctx, args);
    if (!thread) return false;
    const now = Date.now();
    await ctx.db.patch(thread._id, {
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
    });
    return true;
  },
});

async function failWorktree(ctx: MutationCtx, thread: Doc<"threads">, error: string) {
  const now = Date.now();
  await ctx.db.patch(thread._id, {
    worktreeStatus: "failed",
    worktreeProvisionAttemptId: undefined,
    worktreeError: boundedError(error),
    worktreeUpdatedAt: now,
    updatedAt: now,
  });
}

export const failThreadMachineSetup = mutation({
  args: { ...machineSetupArgs, error: v.string() },
  returns: v.null(),
  handler: async (ctx, args) => {
    const thread = await requireMachineSetupAttempt(ctx, args);
    if (!thread) return null;
    await failWorktree(ctx, thread, args.error);
    return null;
  },
});

export const markWorktreeFailedInternal = internalMutation({
  args: {
    authorId: v.string(),
    threadId: v.string(),
    attemptId: v.string(),
    error: v.string(),
  },
  handler: async (ctx, args) => {
    const thread = await requireOwnedThread(ctx, args.threadId, args.authorId);
    if (
      thread.worktreeStatus !== "provisioning"
      || thread.worktreeProvisionAttemptId !== args.attemptId
    ) {
      return false;
    }
    await failWorktree(ctx, thread, args.error);
    return true;
  },
});

async function forgetThreadMachine(ctx: MutationCtx, thread: Doc<"threads">) {
  const now = Date.now();
  await ctx.db.patch(thread._id, {
    sandboxId: undefined,
    sandboxDeletionClaim: undefined,
    sandboxRuntimeStatus: undefined,
    sandboxLastActiveAt: undefined,
    worktreeStatus: "pending",
    worktreeProvisionAttemptId: undefined,
    worktreeUpdatedAt: now,
    gitStatusInvalidatedAt: now,
    gitStatusInvalidationReason: "worktree_created",
    updatedAt: now,
  });
}

function machineThreadRow(ctx: MutationCtx, threadId: string) {
  return ctx.db.query("threads").withIndex("by_thread_id", (q) => q.eq("threadId", threadId)).unique();
}

const machineKeyArgs = { threadId: v.string(), sandboxId: v.string() };

export const markThreadMachineDeletedInternal = internalMutation({
  args: { ...machineKeyArgs, attemptId: v.optional(v.string()) },
  returns: v.boolean(),
  handler: async (ctx, args) => {
    const thread = await machineThreadRow(ctx, args.threadId);
    if (!thread || thread.sandboxId !== args.sandboxId || thread.sandboxDeletionClaim?.attemptId !== args.attemptId) return false;
    await forgetThreadMachine(ctx, thread);
    return true;
  },
});

export const claimIdleThreadMachineDeletionInternal = internalMutation({
  args: { ...machineKeyArgs, idleSince: v.number(), attemptId: v.string() },
  returns: v.boolean(),
  handler: async (ctx, args) => {
    const thread = await machineThreadRow(ctx, args.threadId);
    const now = Date.now();
    if (!thread || thread.sandboxId !== args.sandboxId || activeRun(thread) || (thread.sandboxLastActiveAt ?? 0) >= args.idleSince
      || (thread.sandboxDeletionClaim && thread.sandboxDeletionClaim.expiresAt > now)) return false;
    await ctx.db.patch(thread._id, { sandboxDeletionClaim: { attemptId: args.attemptId, expiresAt: now + THREAD_MACHINE_DELETION_LEASE_MS } });
    return true;
  },
});

const deletionClaimArgs = { threadId: v.string(), sandboxId: v.optional(v.string()), attemptId: v.string() };

export const claimThreadMachineDeletionInternal = internalMutation({
  args: { ...deletionClaimArgs, worktreeStatus: v.optional(worktreeStatusValidator) },
  returns: v.boolean(),
  handler: async (ctx, args) => {
    const thread = await machineThreadRow(ctx, args.threadId);
    const now = Date.now();
    if (!thread || thread.sandboxId !== args.sandboxId || thread.worktreeStatus !== args.worktreeStatus
      || isThreadBusy(thread, now)
      || isGitLeaseActive(thread, now)
      || (await listOwnedSideThreads(ctx, thread)).some((side) => isThreadBusy(side, now))
      || (thread.worktreeStatus === "provisioning" && now - (thread.worktreeUpdatedAt ?? 0) < WORKTREE_PROVISION_LEASE_MS)
      || (thread.sandboxDeletionClaim && thread.sandboxDeletionClaim.expiresAt > now)) return false;
    await ctx.db.patch(thread._id, { sandboxDeletionClaim: { attemptId: args.attemptId, expiresAt: now + THREAD_MACHINE_DELETION_LEASE_MS } });
    return true;
  },
});

export const releaseThreadMachineDeletionInternal = internalMutation({
  args: deletionClaimArgs,
  returns: v.null(),
  handler: async (ctx, args) => {
    const thread = await machineThreadRow(ctx, args.threadId);
    if (thread && thread.sandboxId === args.sandboxId && thread.sandboxDeletionClaim?.attemptId === args.attemptId) {
      await ctx.db.patch(thread._id, { sandboxDeletionClaim: undefined });
    }
    return null;
  },
});

export const deferIdleThreadMachineDeletionInternal = internalMutation({
  args: { threadId: v.string(), sandboxId: v.optional(v.string()), idleSince: v.number(), attemptId: v.optional(v.string()), activeAt: v.optional(v.number()) },
  returns: v.null(),
  handler: async (ctx, args) => {
    const thread = await machineThreadRow(ctx, args.threadId);
    if (!thread || thread.sandboxId !== args.sandboxId || (thread.sandboxLastActiveAt ?? 0) >= args.idleSince) return null;
    const claim = thread.sandboxDeletionClaim;
    if (args.attemptId ? claim?.attemptId !== args.attemptId : claim && claim.expiresAt > Date.now()) return null;
    await ctx.db.patch(thread._id, { sandboxLastActiveAt: args.activeAt, sandboxDeletionClaim: undefined });
    return null;
  },
});

export const touchThreadMachineInternal = internalMutation({
  args: machineKeyArgs,
  returns: v.boolean(),
  handler: async (ctx, args) => {
    const thread = await machineThreadRow(ctx, args.threadId);
    if (thread?.sandboxId !== args.sandboxId || thread.sandboxDeletionClaim) return false;
    await ctx.db.patch(thread._id, { sandboxLastActiveAt: Date.now() });
    return true;
  },
});

export const listIdleThreadMachinesInternal = internalQuery({
  args: { idleSince: v.number(), limit: v.number() },
  handler: async (ctx, args) => {
    const threads = await ctx.db
      .query("threads")
      .withIndex("by_sandbox_last_active", (q) => q.gt("sandboxLastActiveAt", 0).lt("sandboxLastActiveAt", args.idleSince))
      .take(args.limit);
    return threads.map((thread) => thread.sandboxId
      ? { authorId: thread.authorId, projectId: thread.projectId, threadId: thread.threadId, sandboxId: thread.sandboxId }
      : { threadId: thread.threadId, sandboxId: null });
  },
});

export const markWorktreeCleanedInternal = internalMutation({
  args: { authorId: v.string(), threadId: v.string() },
  handler: async (ctx, args) => {
    const thread = await requireOwnedThread(ctx, args.threadId, args.authorId);
    const now = Date.now();
    await ctx.db.patch(thread._id, {
      worktreeStatus: "cleaned",
      worktreeProvisionAttemptId: undefined,
      worktreeError: undefined,
      worktreeUpdatedAt: now,
      updatedAt: now,
    });
    return null;
  },
});

export const listFeatureBranchesByProject = query({
  args: {
    projectId: v.string(),
    excludeThreadId: v.optional(v.string()),
  },
  returns: v.array(v.string()),
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity || !await findOwnedProject(ctx, args.projectId, identity.subject)) {
      return [];
    }

    const threads = await ctx.db
      .query("threads")
      .withIndex("by_author_project_feature_branch", (q) =>
        q.eq("authorId", identity.subject).eq("projectId", args.projectId).gt("featureBranch", ""),
      )
      .collect();

    return threads.flatMap((thread) =>
      thread.threadId !== args.excludeThreadId && thread.featureBranch ? [thread.featureBranch] : [],
    );
  },
});

export const listByProject = query({
  args: {
    projectId: v.string(),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity || !await findOwnedProject(ctx, args.projectId, identity.subject)) {
      return [];
    }

    const threads = await ctx.db
      .query("threads")
      .withIndex("by_author_project", (q) => q.eq("authorId", identity.subject).eq("projectId", args.projectId))
      .order("desc")
      .collect();

    return await Promise.all(threads.filter((thread) => !thread.parentThreadId).map(async (thread) => ({ ...thread, hasMessages: await hasMessages(ctx, thread.threadId) })));
  },
});

export const listForSidebar = query({
  args: {},
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      return [];
    }

    const threads = await ctx.db
      .query("threads")
      .withIndex("by_author", (q) => q.eq("authorId", identity.subject))
      .order("desc")
      .collect();
    return threads.filter((thread) => !thread.parentThreadId);
  },
});

async function setThreadTitle(
  ctx: MutationCtx,
  args: { threadId: string; title: string; expectedTitle?: string },
) {
  const thread = await requireOwnedThread(ctx, args.threadId);
  const title = args.title.trim();
  if (!title || title.length > MAX_THREAD_TITLE_LENGTH) {
    throw new ConvexError({ code: "INVALID_THREAD_TITLE" });
  }
  if (args.expectedTitle !== undefined && thread.title !== args.expectedTitle) return false;

  await ctx.db.patch(thread._id, { title, updatedAt: Date.now() });
  return true;
}

export const updateTitle = mutation({
  args: {
    threadId: v.string(),
    title: v.string(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    await setThreadTitle(ctx, args);
    return null;
  },
});

export const updateGeneratedTitle = mutation({
  args: {
    threadId: v.string(),
    title: v.string(),
  },
  returns: v.boolean(),
  handler: async (ctx, args) => await setThreadTitle(ctx, { ...args, expectedTitle: DEFAULT_THREAD_TITLE }),
});

export const updateGeneratedFeatureBranch = mutation({
  args: {
    threadId: v.string(),
    expectedBranch: v.string(),
    featureBranch: v.string(),
  },
  returns: v.boolean(),
  handler: async (ctx, args) => {
    const thread = await requireOwnedThread(ctx, args.threadId);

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
      throw new ConvexError({ code: "INVALID_FEATURE_BRANCH" });
    }
    const siblings = await ctx.db
      .query("threads")
      .withIndex("by_author_project_feature_branch", (q) =>
        q.eq("authorId", thread.authorId).eq("projectId", thread.projectId).gt("featureBranch", ""),
      )
      .collect();
    if (siblings.some((other) => other._id !== thread._id && other.featureBranch?.toLowerCase() === featureBranch.toLowerCase())) {
      return false;
    }
    const now = Date.now();
    await ctx.db.patch(thread._id, {
      featureBranch,
      gitStatusInvalidatedAt: now,
      gitStatusInvalidationReason: "manual",
      updatedAt: now,
    });
    return true;
  },
});

export const updateRegeneratedTitle = mutation({
  args: {
    threadId: v.string(),
    title: v.string(),
    expectedTitle: v.string(),
  },
  returns: v.boolean(),
  handler: async (ctx, args) => await setThreadTitle(ctx, args),
});

export const setPinned = mutation({
  args: {
    threadId: v.string(),
    pinned: v.boolean(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const thread = await requireOwnedThread(ctx, args.threadId);

    const now = Date.now();
    await ctx.db.patch(thread._id, {
      pinnedAt: args.pinned ? now : undefined,
      ...(args.pinned ? {
        settledOverride: undefined,
        settledAt: undefined,
        snoozedUntil: undefined,
        updatedAt: now,
      } : {}),
    });
    return null;
  },
});

export const setUnread = mutation({
  args: {
    threadId: v.string(),
    unread: v.boolean(),
    seenUnreadAt: v.optional(v.number()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const thread = await requireOwnedThread(ctx, args.threadId);
    if (args.seenUnreadAt !== undefined && thread.unreadAt !== args.seenUnreadAt) return null;

    await ctx.db.patch(thread._id, {
      unreadAt: args.unread ? Date.now() : undefined,
    });
    return null;
  },
});

export const setSnoozedUntil = mutation({
  args: {
    threadId: v.string(),
    snoozedUntil: v.union(v.number(), v.null()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const thread = await requireOwnedThread(ctx, args.threadId);

    if (args.snoozedUntil !== null && activeRun(thread)) {
      throw new ConvexError({
        code: "THREAD_IS_RUNNING",
        message: "A running thread cannot be snoozed.",
      });
    }

    const now = Date.now();
    if (args.snoozedUntil !== null && args.snoozedUntil <= now) {
      throw new ConvexError({ code: "INVALID_SNOOZE_TIME" });
    }

    await ctx.db.patch(thread._id, {
      snoozedUntil: args.snoozedUntil ?? undefined,
    });
    return null;
  },
});

export const setSettlement = mutation({
  args: {
    threadId: v.string(),
    settled: v.boolean(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const thread = await requireOwnedThread(ctx, args.threadId);

    if (args.settled && activeRun(thread)) {
      throw new ConvexError({
        code: "THREAD_IS_RUNNING",
        message: "A running thread cannot be settled.",
      });
    }

    const now = Date.now();
    await ctx.db.patch(thread._id, {
      settledOverride: args.settled ? "settled" : "active",
      settledAt: args.settled ? now : undefined,
      pinnedAt: args.settled ? undefined : thread.pinnedAt,
      snoozedUntil: undefined,
      updatedAt: now,
    });
    return null;
  },
});

export const setAgentModelSelection = mutation({
  args: {
    threadId: v.string(),
    provider: requestedAgentProviderValidator,
    model: v.string(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const thread = await requireOwnedThread(ctx, args.threadId);

    const model = args.model.trim();
    if (!isValidModelId(model)) {
      throw new ConvexError({ code: "INVALID_AGENT_MODEL_SELECTION" });
    }

    await ctx.db.patch(thread._id, {
      agentProvider: args.provider,
      agentModel: model,
      agentReasoningEffort: storedAgentProvider(thread.agentProvider) === args.provider && thread.agentModel === model
        ? storedReasoningEffort(thread.agentReasoningEffort)
        : undefined,
    });
    return null;
  },
});

export const get = query({
  args: {
    threadId: v.string(),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    return identity ? await findOwnedThread(ctx, args.threadId, identity.subject) : null;
  },
});

async function requireCurrentThreadSandbox(ctx: MutationCtx, sourceThread: Doc<"threads">, sandboxId?: string) {
  const thread = await machineThread(ctx, sourceThread);
  await requireOwnedProject(ctx, thread.projectId, thread.authorId);
  requireThreadMachineAvailable(thread);
  if (sandboxId && threadMachineTarget(thread)?.sandboxId !== sandboxId) {
    throw new ConvexError({ code: "THREAD_MACHINE_CHANGED", message: "The thread machine changed. Try again." });
  }
}

export const reserveThreadSandbox = mutation({
  args: machineKeyArgs,
  returns: v.null(),
  handler: async (ctx, args) => {
    const thread = await requireOwnedThread(ctx, args.threadId);
    await requireCurrentThreadSandbox(ctx, thread, args.sandboxId);
    if (thread.sandboxId) await ctx.db.patch(thread._id, { sandboxLastActiveAt: Date.now() });
    return null;
  },
});

export const markSandboxAwakeFromAgentInternal = internalMutation({
  args: {
    threadId: v.string(),
    tokenHash: v.string(),
    assistantMessageId: v.string(),
  },
  handler: async (ctx, args) => {
    const { thread } = await requireAgentPersistenceGrant(ctx, args);
    await markThreadSandboxStarted(ctx, thread, Date.now());
    return null;
  },
});

export const markSandboxAwakeFromAgent = action({
  args: {
    threadId: v.string(),
    persistenceToken: v.string(),
    assistantMessageId: v.string(),
  },
  handler: async (ctx, args): Promise<null> => {
    return await ctx.runMutation(internal.threads.markSandboxAwakeFromAgentInternal, {
      threadId: args.threadId,
      tokenHash: await hashAgentPersistenceToken(args.persistenceToken),
      assistantMessageId: args.assistantMessageId,
    });
  },
});

async function setTaskRunStarted(
  ctx: MutationCtx,
  thread: Doc<"threads">,
  { runId, assistantMessageId }: { runId: string; assistantMessageId: string },
) {
  const now = Date.now();
  const queued = queuedRun(thread);
  if (thread.lastRun?.runId === runId) {
    if (queued?.assistantMessageId === assistantMessageId) await ctx.db.patch(thread._id, { run: undefined });
    return null;
  }
  if (activeRun(thread)?.runId === runId) return null;
  if (queued && queued.assistantMessageId !== assistantMessageId && queued.expiresAt > now) return null;
  await ctx.db.patch(thread._id, {
    run: { status: "running", runId, assistantMessageId },
    lastRun: thread.lastRun && { runId: thread.lastRun.runId },
    ...(thread.sandboxId && !thread.sandboxDeletionClaim ? { sandboxLastActiveAt: now } : {}),
    snoozedUntil: undefined,
    settledOverride: undefined,
    settledAt: undefined,
    updatedAt: now,
  });
  return null;
}

export const markRunStarted = mutation({
  args: {
    threadId: v.string(),
    runId: v.string(),
    assistantMessageId: v.string(),
  },
  handler: async (ctx, args) => {
    const thread = await requireOwnedThread(ctx, args.threadId);
    return await setTaskRunStarted(ctx, thread, args);
  },
});

export const markTaskTurnStartedInternal = internalMutation({
  args: {
    threadId: v.string(),
    assistantMessageId: v.string(),
    tokenHash: v.string(),
    runId: v.string(),
    sandboxId: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const { thread } = await requireAgentPersistenceGrant(ctx, args);
    await requireCurrentThreadSandbox(ctx, thread, args.sandboxId);
    return await setTaskRunStarted(ctx, thread, args);
  },
});

async function handOverRun(ctx: MutationCtx, thread: Doc<"threads">, args: { fromRunId: string; toRunId: string }) {
  if (thread.lastRun?.runId === args.toRunId) return true;
  const run = activeRun(thread);
  if (thread.lastRun?.runId === args.fromRunId || !run || run.stopped) return false;
  if (run.runId !== args.fromRunId && run.runId !== args.toRunId) return false;
  await ctx.db.patch(thread._id, { run: { ...run, runId: args.toRunId }, updatedAt: Date.now() });
  return true;
}

const handOverArgs = { fromRunId: v.string(), toRunId: v.string() };

export const handOverRunFromAgentInternal = internalMutation({
  args: { threadId: v.string(), assistantMessageId: v.string(), tokenHash: v.string(), ...handOverArgs },
  returns: v.boolean(),
  handler: async (ctx, args) => {
    const { thread } = await requireAgentPersistenceGrant(ctx, args);
    return await handOverRun(ctx, thread, args);
  },
});

export const handOverRunFromAgent = action({
  args: { threadId: v.string(), assistantMessageId: v.string(), persistenceToken: v.string(), ...handOverArgs },
  returns: v.boolean(),
  handler: async (ctx, args): Promise<boolean> => {
    const { persistenceToken, ...handover } = args;
    return await ctx.runMutation(internal.threads.handOverRunFromAgentInternal, {
      ...handover,
      tokenHash: await hashAgentPersistenceToken(persistenceToken),
    });
  },
});

export const recoverRun = mutation({
  args: { threadId: v.string(), ...handOverArgs },
  returns: v.boolean(),
  handler: async (ctx, args) => {
    const thread = await requireOwnedThread(ctx, args.threadId);
    return await handOverRun(ctx, thread, args);
  },
});

export const stopActiveTurn = mutation({
  args: { threadId: v.string(), runId: v.string(), assistantMessageId: v.optional(v.string()) },
  returns: v.union(v.string(), v.null()),
  handler: async (ctx, args) => {
    const thread = await requireOwnedThread(ctx, args.threadId);
    const run = activeRun(thread);
    if (!run || (run.runId !== args.runId && run.assistantMessageId !== args.assistantMessageId)) return null;
    if (!run.stopped) await ctx.db.patch(thread._id, { run: { ...run, stopped: true } });
    return run.runId;
  },
});

export const markTaskTurnStartedFromAgent = action({
  args: {
    threadId: v.string(),
    assistantMessageId: v.string(),
    persistenceToken: v.string(),
    runId: v.string(),
    sandboxId: v.optional(v.string()),
  },
  handler: async (ctx, args): Promise<null> => {
    const { persistenceToken, ...turn } = args;
    return await ctx.runMutation(internal.threads.markTaskTurnStartedInternal, {
      ...turn,
      tokenHash: await hashAgentPersistenceToken(persistenceToken),
    });
  },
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

async function applyRunIssue(
  ctx: MutationCtx,
  thread: Doc<"threads">,
  issue: RunIssue,
  options: { assistantMessageId?: string; neverLaunched?: boolean; replaceSameRun?: boolean } = {},
) {
  const { assistantMessageId, neverLaunched } = options;
  if (neverLaunched ? activeRun(thread) : !isLatestRun(thread, { runId: issue.runId, assistantMessageId })) {
    return null;
  }

  if (thread.lastRun?.issue?.runId === issue.runId && !options.replaceSameRun) {
    return null;
  }

  await endRun(ctx, thread, {
    runId: neverLaunched ? thread.lastRun?.runId ?? issue.runId : issue.runId,
    issue: boundedRunIssue(issue),
    assistantMessageId,
  });
  return autopilotFollowUp(thread, { runId: issue.runId, outcome: "failed", canPublish: false });
}

export const recordAgentRunIssue = mutation({
  args: {
    threadId: v.string(),
    issue: runIssueValidator,
    assistantMessageId: v.optional(v.string()),
    neverLaunched: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const thread = await requireOwnedThread(ctx, args.threadId);

    return await applyRunIssue(ctx, thread, args.issue, {
      assistantMessageId: args.assistantMessageId,
      neverLaunched: args.neverLaunched,
    });
  },
});

export const recordAgentRunIssueFromAgentInternal = internalMutation({
  args: {
    threadId: v.string(),
    assistantMessageId: v.string(),
    tokenHash: v.string(),
    issue: runIssueValidator,
  },
  handler: async (ctx, args) => {
    const { thread, assistant } = await requireAgentPersistenceGrant(ctx, args);
    const result = await applyRunIssue(ctx, thread, args.issue, {
      assistantMessageId: args.assistantMessageId,
      replaceSameRun: true,
    });
    if (!anotherRunActive(thread, args.issue.runId)) {
      await ctx.db.patch(assistant._id, { agentPersistenceTokenHash: undefined });
    }
    return result;
  },
});

export const recordAgentRunIssueFromAgent = action({
  args: {
    threadId: v.string(),
    assistantMessageId: v.string(),
    persistenceToken: v.string(),
    issue: runIssueValidator,
  },
  handler: async (ctx, args): Promise<AutopilotFollowUp> => {
    return await ctx.runMutation(internal.threads.recordAgentRunIssueFromAgentInternal, {
      threadId: args.threadId,
      assistantMessageId: args.assistantMessageId,
      tokenHash: await hashAgentPersistenceToken(args.persistenceToken),
      issue: args.issue,
    });
  },
});

async function applyRunFinished(
  ctx: MutationCtx,
  thread: Doc<"threads">,
  run?: { runId: string; outcome?: RunOutcome; assistantMessageId?: string },
) {
  if (run && !isLatestRun(thread, run)) {
    return null;
  }

  const now = Date.now();
  const followUp = run
    ? autopilotFollowUp(thread, { ...run, outcome: run.outcome ?? "failed", canPublish: !isGitLeaseActive(thread, now) })
    : null;
  await endRun(ctx, thread, run ?? {}, followUp?.automatic
    ? { gitLease: { operationId: autopilotPublishOperationId(followUp.runId), action: "commit_push", startedAt: now } }
    : {});
  return followUp;
}

export const markRunFinished = mutation({
  args: {
    threadId: v.string(),
    runId: v.optional(v.string()),
    cancelledAssistantMessageId: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const thread = await requireOwnedThread(ctx, args.threadId);

    return await applyRunFinished(
      ctx,
      thread,
      args.runId
        ? {
            runId: args.runId,
            outcome: args.cancelledAssistantMessageId ? "cancelled" : "failed",
            assistantMessageId: args.cancelledAssistantMessageId,
          }
        : undefined,
    );
  },
});

export const markRunFinishedFromAgentInternal = internalMutation({
  args: {
    threadId: v.string(),
    assistantMessageId: v.string(),
    tokenHash: v.string(),
    runId: v.string(),
    outcome: v.optional(runOutcomeValidator),
  },
  handler: async (ctx, args) => {
    const { thread, assistant } = await requireAgentPersistenceGrant(ctx, args);
    const result = await applyRunFinished(ctx, thread, {
      runId: args.runId,
      outcome: args.outcome,
      assistantMessageId: args.assistantMessageId,
    });
    if (!anotherRunActive(thread, args.runId)) {
      await ctx.db.patch(assistant._id, { agentPersistenceTokenHash: undefined });
    }
    return result;
  },
});

export const markRunFinishedFromAgent = action({
  args: {
    threadId: v.string(),
    assistantMessageId: v.string(),
    persistenceToken: v.string(),
    runId: v.string(),
    outcome: v.optional(runOutcomeValidator),
  },
  handler: async (ctx, args): Promise<AutopilotFollowUp> => {
    return await ctx.runMutation(internal.threads.markRunFinishedFromAgentInternal, {
      threadId: args.threadId,
      assistantMessageId: args.assistantMessageId,
      tokenHash: await hashAgentPersistenceToken(args.persistenceToken),
      runId: args.runId,
      outcome: args.outcome,
    });
  },
});

const gitOperationInputValidator = {
  commitMessage: v.optional(v.string()),
  pullRequestTitle: v.optional(v.string()),
  pullRequestBody: v.optional(v.string()),
  pullRequestDraft: v.optional(v.boolean()),
};

async function releaseGitLease(ctx: MutationCtx, thread: Doc<"threads">, operationId: string, now = Date.now()) {
  if (thread.gitLease?.operationId !== operationId) return;
  await ctx.db.patch(thread._id, {
    gitLease: undefined,
    updatedAt: now,
  });
}

async function requireGitOperation(ctx: MutationCtx, threadId: string, operationId: string) {
  const operation = await ctx.db.query("gitOperations")
    .withIndex("by_operation_id", (q) => q.eq("operationId", operationId)).unique();
  if (!operation || operation.threadId !== threadId) throw new ConvexError({ code: "OPERATION_NOT_FOUND" });
  return operation;
}

export const beginGitMutation = mutation({
  args: {
    threadId: v.string(),
    mutationId: v.string(),
    action: gitMutationActionValidator,
  },
  handler: async (ctx, args) => {
    const thread = await requireOwnedThread(ctx, args.threadId);
    requireThreadMachineAvailable(thread);
    const now = Date.now();
    if (isGitLeaseActive(thread, now)) {
      return {
        acquired: false as const,
        activeAction: thread.gitLease?.action,
      };
    }

    await ctx.db.patch(thread._id, {
      gitLease: { operationId: args.mutationId, action: args.action, startedAt: now },
      updatedAt: now,
    });

    return { acquired: true as const };
  },
});

export const endGitMutation = mutation({
  args: {
    threadId: v.string(),
    mutationId: v.string(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    await releaseGitLease(ctx, await requireOwnedThread(ctx, args.threadId), args.mutationId);
    return null;
  },
});

export const getGitOperation = query({
  args: { threadId: v.string(), operationId: v.string() },
  handler: async (ctx, args) => {
    const thread = await requireOwnedThread(ctx, args.threadId);
    const operation = await ctx.db
      .query("gitOperations")
      .withIndex("by_operation_id", (q) => q.eq("operationId", args.operationId))
      .unique();
    return operation?.threadId === thread.threadId ? operation : null;
  },
});

export const getLatestGitOperation = query({
  args: { threadId: v.string() },
  handler: async (ctx, args) => {
    await requireOwnedThread(ctx, args.threadId);
    return ctx.db
      .query("gitOperations")
      .withIndex("by_thread_created", (q) => q.eq("threadId", args.threadId))
      .order("desc")
      .first();
  },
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
  handler: async (ctx, args) => {
    const thread = await requireOwnedThread(ctx, args.threadId);
    if (thread.projectId !== args.projectId) {
      throw new ConvexError({ code: "THREAD_NOT_FOUND" });
    }
    requireThreadMachineAvailable(thread);

    const now = Date.now();
    if (args.requireIdle && [thread, ...await listOwnedSideThreads(ctx, thread)].some((candidate) => isThreadBusy(candidate, now))) {
      return { acquired: false as const, reason: "busy" as const, activeAction: undefined, operation: null };
    }
    const existing = await ctx.db
      .query("gitOperations")
      .withIndex("by_operation_id", (q) => q.eq("operationId", args.operationId))
      .unique();

    if (existing && (
      existing.threadId !== args.threadId ||
      existing.authorId !== thread.authorId ||
      existing.requestedAction !== args.action
    )) {
      throw new ConvexError({ code: "OPERATION_ID_CONFLICT" });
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

    let operation;
    if (existing) {
      await ctx.db.patch(existing._id, {
        status: "running",
        currentPhase: nextGitWorkflowPhase(existing.requestedAction, existing.phaseResults),
        failure: undefined,
        attempt: existing.attempt + 1,
        updatedAt: now,
        completedAt: undefined,
      });
      operation = await ctx.db.get(existing._id);
    } else {
      const id = await ctx.db.insert("gitOperations", {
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
      });
      operation = await ctx.db.get(id);
    }

    await ctx.db.patch(thread._id, {
      gitLease: { operationId: args.operationId, action: args.action, startedAt: now },
      updatedAt: now,
    });
    return { acquired: true as const, operation };
  },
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
    threadId: v.string(),
    operationId: v.string(),
    phase: gitWorkflowPhaseValidator,
  },
  handler: async (ctx, args) => {
    await requireOwnedThread(ctx, args.threadId);
    const operation = await requireGitOperation(ctx, args.threadId, args.operationId);
    const now = Date.now();
    const result = { phase: args.phase, status: "running" as const, startedAt: now };
    await ctx.db.patch(operation._id, {
      status: "running",
      currentPhase: args.phase,
      phaseResults: replacePhaseResult(operation.phaseResults, result),
      updatedAt: now,
    });
    return null;
  },
});

export const completeGitOperationPhase = mutation({
  args: {
    threadId: v.string(),
    operationId: v.string(),
    result: gitWorkflowPhaseResultValidator,
    branch: v.optional(v.string()),
    baseBranch: v.optional(v.string()),
    commitSha: v.optional(v.string()),
    commitMessage: v.optional(v.string()),
    pushResult: v.optional(gitWorkflowPushResultValidator),
    pullRequestNumber: v.optional(v.number()),
    pullRequestUrl: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    await requireOwnedThread(ctx, args.threadId);
    const operation = await requireGitOperation(ctx, args.threadId, args.operationId);
    const phaseResults = replacePhaseResult(operation.phaseResults, args.result);
    await ctx.db.patch(operation._id, {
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
      updatedAt: Date.now(),
    });
    return null;
  },
});

export const failGitOperation = mutation({
  args: {
    threadId: v.string(),
    operationId: v.string(),
    result: gitWorkflowPhaseResultValidator,
    failure: gitWorkflowFailureValidator,
  },
  handler: async (ctx, args) => {
    const thread = await requireOwnedThread(ctx, args.threadId);
    const operation = await requireGitOperation(ctx, args.threadId, args.operationId);
    const now = Date.now();
    await ctx.db.patch(operation._id, {
      status: "failed",
      currentPhase: args.failure.phase,
      phaseResults: replacePhaseResult(operation.phaseResults, args.result),
      failure: args.failure,
      updatedAt: now,
      completedAt: now,
    });
    await releaseGitLease(ctx, thread, args.operationId, now);
    return null;
  },
});

export const completeGitOperation = mutation({
  args: { threadId: v.string(), operationId: v.string() },
  handler: async (ctx, args) => {
    const thread = await requireOwnedThread(ctx, args.threadId);
    const operation = await requireGitOperation(ctx, args.threadId, args.operationId);
    const now = Date.now();
    await ctx.db.patch(operation._id, {
      status: "succeeded",
      currentPhase: undefined,
      failure: undefined,
      updatedAt: now,
      completedAt: now,
    });
    await releaseGitLease(ctx, thread, args.operationId, now);
    return null;
  },
});

export const releaseGitOperationLease = mutation({
  args: { threadId: v.string(), operationId: v.string() },
  handler: async (ctx, args) => {
    await releaseGitLease(ctx, await requireOwnedThread(ctx, args.threadId), args.operationId);
    return null;
  },
});

export const updateGitStatus = mutation({
  args: {
    threadId: v.string(),
    status: threadGitStatusValidator,
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const thread = await requireOwnedThread(ctx, args.threadId);
    await ctx.db.patch(thread._id, { gitStatus: args.status, updatedAt: Date.now() });
    return null;
  },
});

export const recordPullRequestCiOutcome = mutation({
  args: {
    projectId: v.string(),
    number: v.number(),
    checks: githubPullRequestChecksSummaryValidator,
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const authorId = await requireUserId(ctx);
    const ciOutcome = completedCiOutcome(args.number, args.checks, Date.now());
    if (!ciOutcome) return null;
    const [directMatches, discoveredMatches] = await Promise.all([
      ctx.db
        .query("threads")
        .withIndex("by_author_project_pull_request", (q) =>
          q.eq("authorId", authorId).eq("projectId", args.projectId).eq("pullRequest.number", args.number),
        )
        .collect(),
      ctx.db
        .query("threads")
        .withIndex("by_author_project_git_status_pull_request", (q) =>
          q.eq("authorId", authorId).eq("projectId", args.projectId).eq("gitStatus.pullRequest.number", args.number),
        )
        .collect(),
    ]);
    const matching = [
      ...directMatches,
      ...discoveredMatches.filter((thread) => thread.pullRequest === undefined),
    ];
    for (const thread of matching) {
      await ctx.db.patch(thread._id, { pullRequestCiOutcome: ciOutcome });
    }
    return null;
  },
});

export const invalidateGitStatus = mutation({
  args: {
    threadId: v.string(),
    reason: gitStatusInvalidationReasonValidator,
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const thread = await requireOwnedThread(ctx, args.threadId);
    const now = Date.now();
    await ctx.db.patch(thread._id, {
      gitStatusInvalidatedAt: now,
      gitStatusInvalidationReason: args.reason,
      updatedAt: now,
    });
    return null;
  },
});

export const markPullRequestCreated = mutation({
  args: {
    threadId: v.string(),
    branch: v.string(),
    url: v.string(),
    number: v.number(),
  },
  handler: async (ctx, args) => {
    const thread = await requireOwnedThread(ctx, args.threadId);
    const project = await requireOwnedProject(ctx, thread.projectId, thread.authorId);
    const now = Date.now();
    const autopilot = initialAutopilotState({
      enabled: true,
      repository: thread.pullRequest?.imported?.baseRepository ?? project.repoFullName,
      pullRequestNumber: args.number,
      organizationId: await identityOrganizationId(ctx),
      now,
    });

    await ctx.db.patch(thread._id, {
      autopilot: thread.autopilot?.pullRequestKey === autopilot.pullRequestKey ? thread.autopilot : autopilot,
      pullRequest: { ...thread.pullRequest, number: args.number, url: args.url, branch: args.branch },
      gitStatusInvalidatedAt: now,
      gitStatusInvalidationReason: "pull_request",
      updatedAt: now,
    });

    return null;
  },
});

export const markChangesCommitted = mutation({
  args: {
    threadId: v.string(),
    status: v.union(v.literal("committed"), v.literal("pushed")),
    branch: v.string(),
    commitSha: v.string(),
  },
  handler: async (ctx, args) => {
    const thread = await requireOwnedThread(ctx, args.threadId);
    const now = Date.now();

    await ctx.db.patch(thread._id, {
      headSha: args.commitSha,
      upstreamBranch: args.status === "pushed" ? `origin/${args.branch}` : thread.upstreamBranch,
      committedAt: now,
      gitStatusInvalidatedAt: now,
      gitStatusInvalidationReason: args.status === "pushed" ? "push" : "commit",
      updatedAt: now,
    });

    return null;
  },
});

export const removeInternal = internalMutation({
  args: {
    authorId: v.string(),
    threadId: v.string(),
  },
  handler: async (ctx, args) => {
    const thread = await requireOwnedThread(ctx, args.threadId, args.authorId);
    for (const sideThread of await listOwnedSideThreads(ctx, thread)) {
      await deleteThreadData(ctx, sideThread);
    }
    if (thread.pilot) {
      await releaseCrew(ctx, thread);
      await deleteDriveData(ctx, thread.authorId, pilotDrive(thread.threadId));
    }
    await deleteThreadData(ctx, thread);
    return { projectId: thread.projectId };
  },
});
