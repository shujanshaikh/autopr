import { ConvexError, v, type Infer } from "convex/values";

import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { action, internalMutation, internalQuery, mutation, query, type MutationCtx, type QueryCtx } from "./_generated/server";
import {
  hashAgentPersistenceToken,
  requireAgentPersistenceGrant,
  requireAgentSessionPersistenceGrant,
} from "./lib/agentPersistence";
import { completedCiOutcome } from "./lib/modelScorecard";
import { boundedRunIssue, endRun, machineThread, markThreadSandboxStarted, MAX_HARNESS_RECOVERIES, runIssueValidator, type RunIssue } from "./lib/agentRun";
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
} from "./lib/githubPullRequest";
import {
  DEFAULT_PROJECT_SETTINGS,
  harnessValidator,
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
import { getUserSettingsForAuthor, projectDemoDefault, requireDemoAllowed } from "./lib/userSettings";

type AutopilotFollowUp = ReturnType<typeof autopilotFollowUp>;

const MAX_AGENT_SESSION_PERSISTENCE_GRANTS = 16;
const MAX_THREAD_TITLE_LENGTH = 200;
const WORKTREE_PROVISION_LEASE_MS = 10 * 60_000;

export const create = mutation({
  args: {
    projectId: v.string(),
    title: v.optional(v.string()),
    demoEnabled: v.optional(v.boolean()),
    baseBranch: v.optional(v.string()),
    agentProvider: v.optional(harnessValidator),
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
      if (!sideThread.currentRunId && !await hasMessages(ctx, sideThread.threadId)) {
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
      isLive: false,
      demoEnabled: false,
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
  state: v.union(v.literal("open"), v.literal("closed"), v.literal("merged")),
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

function githubPullRequestPatch(pullRequest: Infer<typeof githubPullRequestInputValidator>) {
  return {
    pullRequestStatus: "created" as const,
    pullRequestUrl: pullRequest.htmlUrl,
    pullRequestNumber: pullRequest.number,
    pullRequestBranch: pullRequest.head.branch,
    githubPullRequestTitle: pullRequest.title,
    githubPullRequestAuthor: pullRequest.author,
    githubPullRequestState: pullRequest.state,
    githubPullRequestDraft: pullRequest.draft,
    githubPullRequestHeadRepositoryId: pullRequest.head.repositoryId,
    githubPullRequestHeadRepository: pullRequest.head.repositoryFullName,
    githubPullRequestHeadCloneUrl: pullRequest.head.cloneUrl,
    githubPullRequestHeadBranch: pullRequest.head.branch,
    githubPullRequestHeadSha: pullRequest.head.sha,
    githubPullRequestHeadCanPush: pullRequest.head.canPush,
    githubPullRequestBaseRepositoryId: pullRequest.base.repositoryId,
    githubPullRequestBaseRepository: pullRequest.base.repositoryFullName,
    githubPullRequestBaseCloneUrl: pullRequest.base.cloneUrl,
    githubPullRequestBaseBranch: pullRequest.base.branch,
    githubPullRequestIsFork: pullRequest.isFork,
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
        q.eq("authorId", authorId).eq("projectId", args.projectId).eq("pullRequestNumber", args.pullRequest.number),
      )
      .first();
    if (existing) return { threadId: existing.threadId, reused: true };

    const agentSettings = project.agentSettings ?? DEFAULT_PROJECT_SETTINGS;
    const userSettings = await getUserSettingsForAuthor(ctx, authorId);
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
      isLive: false,
      agentSettings,
      agentProvider: projectModel?.provider,
      agentModel: projectModel?.modelId,
      agentReasoningEffort: projectModel?.reasoningEffort,
      demoEnabled: projectDemoDefault(agentSettings, userSettings),
      workspaceMode: "worktree",
      baseBranch: args.pullRequest.base.branch,
      featureBranch: githubPullRequestLocalBranch(args.pullRequest.number, args.pullRequest.head.sha),
      worktreeStatus: "pending",
      worktreeUpdatedAt: now,
      gitStatusInvalidatedAt: now,
      gitStatusInvalidationReason: "worktree_created",
      ...githubPullRequestPatch(args.pullRequest),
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
    if (thread.pullRequestNumber === args.pullRequest.number) {
      return { threadId: thread.threadId, reused: true };
    }
    if (thread.pullRequestNumber) {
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
      workspaceMode: "worktree",
      baseBranch: args.pullRequest.base.branch,
      featureBranch: githubPullRequestLocalBranch(args.pullRequest.number, args.pullRequest.head.sha),
      worktreeStatus: "pending",
      worktreeError: undefined,
      worktreeUpdatedAt: now,
      gitStatusInvalidatedAt: now,
      gitStatusInvalidationReason: "worktree_created",
      updatedAt: now,
      ...githubPullRequestPatch(args.pullRequest),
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
      workspaceMode: "worktree",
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
    harnessEnvHash: v.optional(v.string()),
  },
  returns: v.boolean(),
  handler: async (ctx, args) => {
    const thread = await requireOwnedThread(ctx, args.threadId, args.authorId);
    if (thread.worktreeStatus !== "provisioning" || thread.worktreeProvisionAttemptId !== args.attemptId
      || thread.sandboxId || thread.sandboxDeletionClaim) return false;
    const now = Date.now();
    await ctx.db.patch(thread._id, {
      sandboxId: args.sandboxId,
      harnessEnvHash: args.harnessEnvHash,
      mcpTokenHash: undefined,
      conversationId: undefined,
      worktreeUpdatedAt: now,
      sandboxRuntimeStatus: "started",
      sandboxLastActiveAt: now,
    });
    return true;
  },
});

export const recordHarnessEnv = mutation({
  args: { threadId: v.string(), sandboxId: v.string(), harnessEnvHash: v.string() },
  returns: v.null(),
  handler: async (ctx, args) => {
    const thread = await requireOwnedThread(ctx, args.threadId);
    if (thread.sandboxId === args.sandboxId) await ctx.db.patch(thread._id, { harnessEnvHash: args.harnessEnvHash });
    return null;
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

export const failThreadMachineSetup = mutation({
  args: { ...machineSetupArgs, error: v.string() },
  returns: v.null(),
  handler: async (ctx, args) => {
    const thread = await requireMachineSetupAttempt(ctx, args);
    if (!thread) return null;
    const now = Date.now();
    await ctx.db.patch(thread._id, {
      worktreeStatus: "failed",
      worktreeProvisionAttemptId: undefined,
      worktreeError: boundedError(args.error),
      worktreeUpdatedAt: now,
      updatedAt: now,
    });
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
    const now = Date.now();
    await ctx.db.patch(thread._id, {
      worktreeStatus: "failed",
      worktreeProvisionAttemptId: undefined,
      worktreeError: boundedError(args.error),
      worktreeUpdatedAt: now,
      updatedAt: now,
    });
    return true;
  },
});

async function forgetThreadMachine(ctx: MutationCtx, thread: Doc<"threads">) {
  const now = Date.now();
  await ctx.db.patch(thread._id, {
    sandboxId: undefined,
    harnessEnvHash: undefined,
    mcpTokenHash: undefined,
    conversationId: undefined,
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
    if (!thread || thread.sandboxId !== args.sandboxId || thread.isLive || (thread.sandboxLastActiveAt ?? 0) >= args.idleSince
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
      || thread.isLive || (thread.runReservation && thread.runReservation.expiresAt > now)
      || isGitLeaseActive(thread, now)
      || (await listOwnedSideThreads(ctx, thread)).some((side) => side.isLive || (side.runReservation && side.runReservation.expiresAt > now))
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
      || thread.commitStatus !== undefined
      || thread.pullRequestNumber !== undefined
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

    if (args.snoozedUntil !== null && thread.isLive) {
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

    if (args.settled && thread.isLive) {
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
    provider: harnessValidator,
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

export const addAgentSessionPersistenceGrant = mutation({
  args: {
    threadId: v.string(),
    tokenHash: v.string(),
  },
  handler: async (ctx, args) => {
    const thread = await requireOwnedThread(ctx, args.threadId);

    const tokenHashes = [
      ...(thread.agentSessionPersistenceTokenHashes ?? []).filter(
        (tokenHash) => tokenHash !== args.tokenHash,
      ),
      args.tokenHash,
    ].slice(-MAX_AGENT_SESSION_PERSISTENCE_GRANTS);

    await ctx.db.patch(thread._id, {
      agentSessionPersistenceTokenHashes: tokenHashes,
      updatedAt: Date.now(),
    });

    return null;
  },
});

export const markAgentSessionCreated = mutation({
  args: {
    threadId: v.string(),
  },
  handler: async (ctx, args) => {
    const thread = await requireOwnedThread(ctx, args.threadId);

    const now = Date.now();
    await ctx.db.patch(thread._id, {
      triggerSessionCreatedAt: thread.triggerSessionCreatedAt ?? now,
      updatedAt: now,
    });

    return null;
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

export const markAgentSessionTurnStartedInternal = internalMutation({
  args: {
    threadId: v.string(),
    tokenHash: v.string(),
    runId: v.string(),
    sandboxId: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const { thread } = await requireAgentSessionPersistenceGrant(ctx, args);
    await requireCurrentThreadSandbox(ctx, thread, args.sandboxId);
    const now = Date.now();

    await ctx.db.patch(thread._id, {
      currentRunId: args.runId,
      currentRunTransport: "session",
      isLive: true,
      ...(thread.sandboxId ? { sandboxLastActiveAt: now } : {}),
      snoozedUntil: undefined,
      settledOverride: undefined,
      settledAt: undefined,
      triggerSessionCreatedAt: thread.triggerSessionCreatedAt ?? now,
      agentRunIssue: undefined,
      workflowIssue: undefined,
      updatedAt: now,
    });

    return null;
  },
});

export const markAgentSessionTurnStartedFromAgent = action({
  args: {
    threadId: v.string(),
    persistenceToken: v.string(),
    runId: v.string(),
    sandboxId: v.optional(v.string()),
  },
  handler: async (ctx, args): Promise<null> => {
    return await ctx.runMutation(internal.threads.markAgentSessionTurnStartedInternal, {
      threadId: args.threadId,
      tokenHash: await hashAgentPersistenceToken(args.persistenceToken),
      runId: args.runId,
      sandboxId: args.sandboxId,
    });
  },
});

export const markSandboxAwakeFromAgentInternal = internalMutation({
  args: {
    threadId: v.string(),
    tokenHash: v.string(),
    assistantMessageId: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const { thread } = args.assistantMessageId
      ? await requireAgentPersistenceGrant(ctx, { ...args, assistantMessageId: args.assistantMessageId })
      : await requireAgentSessionPersistenceGrant(ctx, args);
    await markThreadSandboxStarted(ctx, thread, Date.now());
    return null;
  },
});

export const markSandboxAwakeFromAgent = action({
  args: {
    threadId: v.string(),
    persistenceToken: v.string(),
    assistantMessageId: v.optional(v.string()),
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
  { runId, assistantMessageId }: { runId: string; assistantMessageId?: string },
) {
  const now = Date.now();
  const ownReservation = assistantMessageId !== undefined && thread.runReservation?.assistantMessageId === assistantMessageId;
  if (thread.lastFinishedRunId === runId) {
    if (ownReservation) await ctx.db.patch(thread._id, { runReservation: undefined });
    return null;
  }
  const existingIssueRunId = thread.agentRunIssue?.runId ?? thread.workflowIssue?.workflowRunId;
  if (existingIssueRunId === runId) {
    await ctx.db.patch(thread._id, {
      currentRunId: undefined,
      currentRunTransport: undefined,
      isLive: false,
      updatedAt: now,
    });
    return null;
  }
  if (thread.currentRunId === runId && thread.isLive) {
    if (ownReservation) await ctx.db.patch(thread._id, { runReservation: undefined });
    return null;
  }
  await ctx.db.patch(thread._id, {
    ...(ownReservation ? { runReservation: undefined } : {}),
    currentRunId: runId,
    currentRunTransport: "task",
    isLive: true,
    ...(thread.sandboxId && !thread.sandboxDeletionClaim ? { sandboxLastActiveAt: now } : {}),
    snoozedUntil: undefined,
    settledOverride: undefined,
    settledAt: undefined,
    agentRunIssue: undefined,
    workflowIssue: undefined,
    updatedAt: now,
  });
  return null;
}

export const markRunStarted = mutation({
  args: {
    threadId: v.string(),
    runId: v.string(),
    assistantMessageId: v.optional(v.string()),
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

export const registerMcpTokenFromAgentInternal = internalMutation({
  args: { threadId: v.string(), assistantMessageId: v.string(), tokenHash: v.string(), mcpTokenHash: v.string() },
  returns: v.null(),
  handler: async (ctx, args) => {
    const { thread } = await requireAgentPersistenceGrant(ctx, args);
    const machine = await machineThread(ctx, thread);
    if (machine.mcpTokenHash !== args.mcpTokenHash) await ctx.db.patch(machine._id, { mcpTokenHash: args.mcpTokenHash });
    return null;
  },
});

export const registerMcpTokenFromAgent = action({
  args: { threadId: v.string(), assistantMessageId: v.string(), persistenceToken: v.string(), mcpTokenHash: v.string() },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const { persistenceToken, ...registration } = args;
    return await ctx.runMutation(internal.threads.registerMcpTokenFromAgentInternal, {
      ...registration,
      tokenHash: await hashAgentPersistenceToken(persistenceToken),
    });
  },
});

export const mcpThread = query({
  args: { tokenHash: v.string() },
  handler: async (ctx, args) => {
    const thread = await ctx.db.query("threads").withIndex("by_mcp_token_hash", (q) => q.eq("mcpTokenHash", args.tokenHash)).first();
    if (!thread?.sandboxId || !thread.worktreePath || thread.sandboxDeletionClaim) return null;
    return {
      threadId: thread.threadId,
      projectId: thread.projectId,
      authorId: thread.authorId,
      title: thread.title,
      sandboxId: thread.sandboxId,
      worktreePath: thread.worktreePath,
      ...(thread.agentProvider ? { agentProvider: thread.agentProvider } : {}),
      ...(thread.agentModel ? { agentModel: thread.agentModel } : {}),
      pilot: Boolean(thread.pilot),
      subAgentsEnabled: thread.agentSettings?.subAgentsEnabled ?? true,
      ...(thread.pilot?.organizationId ? { organizationId: thread.pilot.organizationId } : {}),
    };
  },
});

export const recordHarnessPromptFromAgentInternal = internalMutation({
  args: {
    threadId: v.string(),
    assistantMessageId: v.string(),
    tokenHash: v.string(),
    runId: v.string(),
    promptId: v.string(),
    conversationId: v.string(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const { thread } = await requireAgentPersistenceGrant(ctx, args);
    if (thread.currentRunId && thread.currentRunId !== args.runId) return null;
    await ctx.db.patch(thread._id, {
      conversationId: args.conversationId,
      harnessPrompt: { promptId: args.promptId, assistantMessageId: args.assistantMessageId, runId: args.runId },
    });
    return null;
  },
});

export const recordHarnessPromptFromAgent = action({
  args: {
    threadId: v.string(),
    assistantMessageId: v.string(),
    persistenceToken: v.string(),
    runId: v.string(),
    promptId: v.string(),
    conversationId: v.string(),
  },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const { persistenceToken, ...prompt } = args;
    return await ctx.runMutation(internal.threads.recordHarnessPromptFromAgentInternal, {
      ...prompt,
      tokenHash: await hashAgentPersistenceToken(persistenceToken),
    });
  },
});

async function handOverHarnessRun(
  ctx: MutationCtx,
  thread: Doc<"threads">,
  args: { fromRunId: string; toRunId: string; recovery: boolean },
) {
  const prompt = thread.harnessPrompt;
  const runs = new Set([args.fromRunId, args.toRunId]);
  if (!prompt || !runs.has(prompt.runId) || (thread.currentRunId && !runs.has(thread.currentRunId))) return false;
  const recoveries = (prompt.recoveries ?? 0) + (args.recovery && prompt.runId === args.fromRunId ? 1 : 0);
  if (recoveries > MAX_HARNESS_RECOVERIES) return false;
  await ctx.db.patch(thread._id, {
    currentRunId: args.toRunId,
    currentRunTransport: "task",
    isLive: true,
    harnessPrompt: { ...prompt, runId: args.toRunId, recoveries },
    updatedAt: Date.now(),
  });
  return true;
}

const handOverArgs = { fromRunId: v.string(), toRunId: v.string(), recovery: v.boolean() };

export const handOverRunFromAgentInternal = internalMutation({
  args: { threadId: v.string(), assistantMessageId: v.string(), tokenHash: v.string(), ...handOverArgs },
  returns: v.boolean(),
  handler: async (ctx, args) => {
    const { thread } = await requireAgentPersistenceGrant(ctx, args);
    return await handOverHarnessRun(ctx, thread, args);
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

export const recoverHarnessRun = mutation({
  args: { threadId: v.string(), fromRunId: v.string(), toRunId: v.string() },
  returns: v.boolean(),
  handler: async (ctx, args) => {
    const thread = await requireOwnedThread(ctx, args.threadId);
    return await handOverHarnessRun(ctx, thread, { ...args, recovery: true });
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

async function applyRunIssue(
  ctx: MutationCtx,
  thread: Doc<"threads">,
  issue: RunIssue,
  options: { replaceSameRun?: boolean } = {},
) {
  if (thread.currentRunId && thread.currentRunId !== issue.runId) {
    return null;
  }

  if (thread.agentRunIssue?.runId === issue.runId && !options.replaceSameRun) {
    return null;
  }

  await endRun(ctx, thread, { agentRunIssue: boundedRunIssue(issue), workflowIssue: undefined, lastFinishedRunId: issue.runId });
  return autopilotFollowUp(thread, { runId: issue.runId, outcome: "failed", canPublish: false });
}

export const recordAgentRunIssue = mutation({
  args: {
    threadId: v.string(),
    issue: runIssueValidator,
  },
  handler: async (ctx, args) => {
    const thread = await requireOwnedThread(ctx, args.threadId);

    return await applyRunIssue(ctx, thread, args.issue);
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
      replaceSameRun: true,
    });
    await ctx.db.patch(assistant._id, { agentPersistenceTokenHash: undefined });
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
  if (run && thread.currentRunId && thread.currentRunId !== run.runId) {
    return null;
  }
  if (
    run?.assistantMessageId
    && !thread.currentRunId
    && thread.runReservation
    && thread.runReservation.assistantMessageId !== run.assistantMessageId
  ) {
    return null;
  }

  const now = Date.now();
  const followUp = run
    ? autopilotFollowUp(thread, { ...run, outcome: run.outcome ?? "failed", canPublish: !isGitLeaseActive(thread, now) })
    : null;
  await endRun(ctx, thread, {
    ...(run ? { lastFinishedRunId: run.runId } : {}),
    ...(run?.assistantMessageId && thread.runReservation?.assistantMessageId === run.assistantMessageId
      ? { runReservation: undefined }
      : {}),
    ...(followUp?.automatic
      ? { gitMutationId: autopilotPublishOperationId(followUp.runId), gitMutationAction: "commit_push" as const, gitMutationStartedAt: now }
      : {}),
  });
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
    await ctx.db.patch(assistant._id, { agentPersistenceTokenHash: undefined });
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

export const setDemoEnabled = mutation({
  args: {
    threadId: v.string(),
    demoEnabled: v.boolean(),
  },
  handler: async (ctx, args) => {
    const thread = await requireOwnedThread(ctx, args.threadId);

    if (args.demoEnabled) await requireDemoAllowed(ctx, thread.authorId);

    await ctx.db.patch(thread._id, {
      demoEnabled: args.demoEnabled,
      updatedAt: Date.now(),
    });

    return null;
  },
});

const gitOperationInputValidator = {
  commitMessage: v.optional(v.string()),
  pullRequestTitle: v.optional(v.string()),
  pullRequestBody: v.optional(v.string()),
  pullRequestDraft: v.optional(v.boolean()),
};

async function releaseGitLease(ctx: MutationCtx, thread: Doc<"threads">, operationId: string, now = Date.now()) {
  if (thread.gitMutationId !== operationId) return;
  await ctx.db.patch(thread._id, {
    gitMutationId: undefined,
    gitMutationAction: undefined,
    gitMutationStartedAt: undefined,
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
        activeAction: thread.gitMutationAction,
      };
    }

    await ctx.db.patch(thread._id, {
      gitMutationId: args.mutationId,
      gitMutationAction: args.action,
      gitMutationStartedAt: now,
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
    const working = (candidate: Doc<"threads">) =>
      Boolean(candidate.isLive || candidate.currentRunId || (candidate.runReservation && candidate.runReservation.expiresAt > now));
    if (args.requireIdle && (working(thread) || (await listOwnedSideThreads(ctx, thread)).some(working))) {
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

    if (isGitLeaseActive(thread, now) && (existing || thread.gitMutationId !== args.operationId)) {
      return {
        acquired: false as const,
        reason: thread.gitMutationId === args.operationId ? "running" as const : "conflict" as const,
        activeAction: thread.gitMutationAction,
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
      gitMutationId: args.operationId,
      gitMutationAction: args.action,
      gitMutationStartedAt: now,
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
          q.eq("authorId", authorId).eq("projectId", args.projectId).eq("pullRequestNumber", args.number),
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
      ...discoveredMatches.filter((thread) => thread.pullRequestNumber === undefined),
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

export const markPullRequestCreating = mutation({
  args: {
    threadId: v.string(),
    branch: v.string(),
  },
  handler: async (ctx, args) => {
    const thread = await requireOwnedThread(ctx, args.threadId);

    await ctx.db.patch(thread._id, {
      pullRequestStatus: "creating",
      pullRequestBranch: args.branch,
      pullRequestError: undefined,
      updatedAt: Date.now(),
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
      repository: thread.githubPullRequestBaseRepository ?? project.repoFullName,
      pullRequestNumber: args.number,
      organizationId: await identityOrganizationId(ctx),
      now,
    });

    await ctx.db.patch(thread._id, {
      autopilot: thread.autopilot?.pullRequestKey === autopilot.pullRequestKey ? thread.autopilot : autopilot,
      pullRequestStatus: "created",
      pullRequestUrl: args.url,
      pullRequestNumber: args.number,
      pullRequestBranch: args.branch,
      pullRequestError: undefined,
      pullRequestCreatedAt: now,
      gitStatusInvalidatedAt: now,
      gitStatusInvalidationReason: "pull_request",
      updatedAt: now,
    });

    return null;
  },
});

export const markPullRequestFailed = mutation({
  args: {
    threadId: v.string(),
    error: v.string(),
  },
  handler: async (ctx, args) => {
    const thread = await requireOwnedThread(ctx, args.threadId);

    await ctx.db.patch(thread._id, {
      pullRequestStatus: "failed",
      pullRequestError: boundedError(args.error),
      updatedAt: Date.now(),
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
    commitMessage: v.string(),
  },
  handler: async (ctx, args) => {
    const thread = await requireOwnedThread(ctx, args.threadId);
    const now = Date.now();

    await ctx.db.patch(thread._id, {
      commitStatus: args.status,
      commitBranch: args.branch,
      commitSha: args.commitSha,
      commitMessage: args.commitMessage,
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
