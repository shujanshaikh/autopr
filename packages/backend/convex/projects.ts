import { resolvedSandboxProvider } from "@autopr/config/sandbox-providers";
import { ConvexError, v, type Infer } from "convex/values";

import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { internalMutation, internalQuery, mutation, query, type QueryCtx } from "./_generated/server";
import { findOwnedProject, requireOwnedProject, requireOwnedThread, requireUserId } from "./lib/auth";
import { deleteProjectData } from "./lib/cascadeDelete";
import { boundedError } from "./lib/errors";
import { mostRecentProject } from "./lib/projectRecency";
import { replaceLegacyUltra } from "./lib/codexModels";
import { getProjectReasoningEfforts, isValidModelId, projectSettingsValidator, type ProjectSettings } from "./lib/projectSettings";
import {
  sandboxEnvironmentVariableValidator,
  sandboxProviderValidator,
  sandboxRuntimeStatusValidator,
  sandboxSecretValidator,
  sandboxStatusValidator,
} from "./lib/sandboxProvider";
import {
  requireThreadMachineAvailable,
  setupSnapshotValidator,
  threadOwnsMachine,
  usableSetupSnapshot,
} from "./lib/threadMachine";
import { requireServer } from "./lib/serverIdentity";
import { requireDemoAllowed } from "./lib/userSettings";

const SANDBOX_ENVIRONMENT_LOCK_MS = 10 * 60_000;

const desktopSandboxValidator = v.object({
  sandboxId: v.string(),
  sandboxProvider: sandboxProviderValidator,
  repoName: v.string(),
  sandboxWorkDir: v.optional(v.string()),
  sandboxRuntimeStatus: v.optional(sandboxRuntimeStatusValidator),
  sandboxRuntimeCheckedAt: v.optional(v.number()),
});

const sandboxEnvironmentValidator = v.object({
  sandboxId: v.string(),
  sandboxProvider: sandboxProviderValidator,
  repoFullName: v.string(),
  sandboxSecrets: v.array(sandboxSecretValidator),
  sandboxEnvironmentVariables: v.array(sandboxEnvironmentVariableValidator),
  threadSandboxIds: v.array(v.string()),
});
export type SandboxEnvironment = Infer<typeof sandboxEnvironmentValidator>;

export function readySandboxId(project: Doc<"projects">) {
  if (project.sandboxStatus !== "ready" || !project.sandboxId) {
    throw new ConvexError({ code: "PROJECT_SANDBOX_NOT_READY" });
  }
  return project.sandboxId;
}

async function sandboxEnvironment(ctx: QueryCtx, project: Doc<"projects">) {
  const sandboxProvider = resolvedSandboxProvider(project.sandboxProvider);
  const threads = await ctx.db.query("threads").withIndex("by_project", (q) => q.eq("projectId", project.projectId)).collect();
  return {
    sandboxId: readySandboxId(project),
    sandboxProvider,
    repoFullName: project.repoFullName,
    sandboxSecrets: project.sandboxSecrets ?? [],
    sandboxEnvironmentVariables: project.sandboxEnvironmentVariables ?? [],
    threadSandboxIds: threads.flatMap((thread) =>
      thread.sandboxId && threadOwnsMachine(thread) && resolvedSandboxProvider(thread.sandboxProvider) === sandboxProvider
        ? [thread.sandboxId]
        : []),
  };
}

export const ensureForGithubSelection = mutation({
  args: {
    githubRepositoryId: v.number(),
    githubUrl: v.string(),
    cloneUrl: v.string(),
    repoFullName: v.string(),
    repoOwner: v.string(),
    repoName: v.string(),
    defaultBranch: v.string(),
    repoBranch: v.string(),
    sandboxProvider: sandboxProviderValidator,
  },
  returns: v.object({
    projectId: v.string(),
    created: v.boolean(),
    sandboxStatus: sandboxStatusValidator,
    sandboxId: v.optional(v.string()),
    sandboxWorkDir: v.optional(v.string()),
    sandboxProvider: sandboxProviderValidator,
  }),
  handler: async (ctx, args) => {
    const authorId = await requireUserId(ctx);
    const now = Date.now();
    const repoFullName = `${args.repoOwner}/${args.repoName}`.toLowerCase();
    const githubUrl = `https://github.com/${args.repoOwner}/${args.repoName}`;
    const cloneUrl = `${githubUrl}.git`;

    if (
      args.repoFullName !== repoFullName ||
      args.githubUrl !== githubUrl ||
      args.cloneUrl !== cloneUrl ||
      !args.defaultBranch.trim() ||
      !args.repoBranch.trim()
    ) {
      throw new ConvexError({ code: "INVALID_GITHUB_REPOSITORY" });
    }

    const existing = await ctx.db
      .query("projects")
      .withIndex("by_author_repo", (q) => q.eq("authorId", authorId).eq("repoFullName", args.repoFullName))
      .unique();

    if (existing) {
      await ctx.db.patch(existing._id, {
        githubProvider: "oauth",
        githubRepositoryId: args.githubRepositoryId,
        githubUrl: args.githubUrl,
        cloneUrl: args.cloneUrl,
        repoOwner: args.repoOwner,
        repoName: args.repoName,
        defaultBranch: args.defaultBranch,
        lastOpenedAt: now,
        updatedAt: now,
      });

      return {
        projectId: existing.projectId,
        created: false,
        sandboxStatus: existing.sandboxStatus,
        sandboxId: existing.sandboxId,
        sandboxWorkDir: existing.sandboxWorkDir,
        sandboxProvider: resolvedSandboxProvider(existing.sandboxProvider),
      };
    }

    const projectId = crypto.randomUUID();
    await ctx.db.insert("projects", {
      projectId,
      authorId,
      githubUrl: args.githubUrl,
      cloneUrl: args.cloneUrl,
      repoFullName: args.repoFullName,
      repoOwner: args.repoOwner,
      repoName: args.repoName,
      repoBranch: args.repoBranch,
      githubProvider: "oauth",
      githubRepositoryId: args.githubRepositoryId,
      defaultBranch: args.defaultBranch,
      currentBranch: args.repoBranch,
      branchSwitchStatus: "idle",
      sandboxCacheKey: projectId,
      sandboxProvider: args.sandboxProvider,
      sandboxStatus: "creating",
      createdAt: now,
      updatedAt: now,
      lastOpenedAt: now,
    });

    return {
      projectId,
      created: true,
      sandboxStatus: "creating" as const,
      sandboxProvider: args.sandboxProvider,
    };
  },
});

export const markSandboxReadyInternal = internalMutation({
  args: {
    authorId: v.string(),
    projectId: v.string(),
    sandboxId: v.string(),
    sandboxProvider: sandboxProviderValidator,
    sandboxName: v.optional(v.string()),
    sandboxSnapshot: v.optional(v.string()),
    sandboxWorkDir: v.optional(v.string()),
    e2bCpuCount: v.optional(v.number()),
    e2bMemoryMB: v.optional(v.number()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const project = await requireOwnedProject(ctx, args.projectId, args.authorId);

    await ctx.db.patch(project._id, {
      sandboxId: args.sandboxId,
      sandboxName: args.sandboxName,
      sandboxSnapshot: args.sandboxSnapshot,
      sandboxWorkDir: args.sandboxWorkDir,
      sandboxProvider: args.sandboxProvider,
      sandboxStatus: "ready",
      sandboxRuntimeStatus: "started",
      sandboxRuntimeCheckedAt: Date.now(),
      branchSwitchStatus: "idle",
      sandboxError: undefined,
      updatedAt: Date.now(),
    });
    await ctx.runMutation(internal.sandboxCosts.upsertWhenSandboxReadyInternal, {
      authorId: args.authorId,
      projectId: args.projectId,
      sandboxId: args.sandboxId,
      sandboxName: args.sandboxName,
      repoFullName: project.repoFullName,
      sandboxProvider: args.sandboxProvider,
      e2bCpuCount: args.e2bCpuCount,
      e2bMemoryMB: args.e2bMemoryMB,
      sandboxCreatedAt: project.createdAt,
    });

    return null;
  },
});

export const getSandboxBindingTargetInternal = internalQuery({
  args: {
    authorId: v.string(),
    projectId: v.string(),
  },
  handler: async (ctx, args) => {
    const project = await requireOwnedProject(ctx, args.projectId, args.authorId);

    return {
      projectId: project.projectId,
      repoName: project.repoName,
      cloneUrl: project.cloneUrl,
      sandboxProvider: resolvedSandboxProvider(project.sandboxProvider),
    };
  },
});

export const markSandboxFailed = mutation({
  args: {
    projectId: v.string(),
    sandboxError: v.string(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const project = await requireOwnedProject(ctx, args.projectId);

    await ctx.db.patch(project._id, {
      sandboxStatus: "failed",
      sandboxError: boundedError(args.sandboxError),
      updatedAt: Date.now(),
    });

    return null;
  },
});

export const get = query({
  args: {
    projectId: v.string(),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    return identity ? await findOwnedProject(ctx, args.projectId, identity.subject) : null;
  },
});

export const latest = query({
  args: {},
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      return null;
    }

    const projects = await ctx.db
      .query("projects")
      .withIndex("by_author", (q) => q.eq("authorId", identity.subject))
      .collect();

    return mostRecentProject(projects) ?? null;
  },
});

export const list = query({
  args: {},
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      return [];
    }

    const projects = await ctx.db
      .query("projects")
      .withIndex("by_author", (q) => q.eq("authorId", identity.subject))
      .order("desc")
      .collect();
    const costs = await ctx.db
      .query("sandboxCosts")
      .withIndex("by_author", (q) => q.eq("authorId", identity.subject))
      .collect();
    const costBySandboxId = new Map(costs.map((cost) => [cost.sandboxId, cost]));
    return projects.map((project) => ({
      ...project,
      sandboxCost: project.sandboxId ? costBySandboxId.get(project.sandboxId) ?? null : null,
    }));
  },
});

export const markOpened = mutation({
  args: {
    projectId: v.string(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const project = await requireOwnedProject(ctx, args.projectId);

    await ctx.db.patch(project._id, {
      lastOpenedAt: Date.now(),
    });

    return null;
  },
});

export const markBranchSwitching = mutation({
  args: {
    projectId: v.string(),
    repoBranch: v.string(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const project = await requireOwnedProject(ctx, args.projectId);

    await ctx.db.patch(project._id, {
      repoBranch: args.repoBranch,
      currentBranch: args.repoBranch,
      branchSwitchStatus: "switching",
      branchSwitchError: undefined,
      updatedAt: Date.now(),
    });

    return null;
  },
});

export const markBranchSwitchReady = mutation({
  args: {
    projectId: v.string(),
    repoBranch: v.string(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const project = await requireOwnedProject(ctx, args.projectId);

    await ctx.db.patch(project._id, {
      repoBranch: args.repoBranch,
      currentBranch: args.repoBranch,
      branchSwitchStatus: "idle",
      branchSwitchError: undefined,
      branchSwitchedAt: Date.now(),
      updatedAt: Date.now(),
    });

    return null;
  },
});

export const markBranchSwitchFailed = mutation({
  args: {
    projectId: v.string(),
    branchSwitchError: v.string(),
    previousBranch: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const project = await requireOwnedProject(ctx, args.projectId);

    await ctx.db.patch(project._id, {
      branchSwitchStatus: "failed",
      branchSwitchError: boundedError(args.branchSwitchError),
      repoBranch: args.previousBranch ?? project.repoBranch,
      currentBranch: args.previousBranch ?? project.currentBranch,
      updatedAt: Date.now(),
    });

    return null;
  },
});

async function ownedThreadMachine(
  ctx: Parameters<typeof requireOwnedThread>[0],
  project: Doc<"projects">,
  threadId: string | undefined,
  authorId: string,
) {
  if (!threadId) return undefined;
  const thread = await requireOwnedThread(ctx, threadId, authorId);
  if (thread.projectId !== project.projectId) throw new ConvexError({ code: "UNAUTHORIZED" });
  return threadOwnsMachine(thread) ? thread : undefined;
}

export const updateSandboxRuntimeStatusInternal = internalMutation({
  args: {
    authorId: v.string(),
    projectId: v.string(),
    threadId: v.optional(v.string()),
    sandboxRuntimeStatus: sandboxRuntimeStatusValidator,
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const project = await requireOwnedProject(ctx, args.projectId, args.authorId);
    const thread = await ownedThreadMachine(ctx, project, args.threadId, args.authorId);
    if (thread) {
      if (!thread.sandboxId || thread.sandboxDeletionClaim) return null;
      await ctx.db.patch(thread._id, {
        sandboxRuntimeStatus: args.sandboxRuntimeStatus,
        ...(args.sandboxRuntimeStatus === "started" ? { sandboxLastActiveAt: Date.now() } : {}),
      });
      return null;
    }

    await ctx.db.patch(project._id, {
      sandboxRuntimeStatus: args.sandboxRuntimeStatus,
      sandboxRuntimeCheckedAt: Date.now(),
      updatedAt: Date.now(),
    });

    return null;
  },
});

const sandboxLookupArgs = {
  authorId: v.string(),
  projectId: v.string(),
  threadId: v.optional(v.string()),
};

function sandboxForPreview(project: Doc<"projects">, thread?: Doc<"threads">) {
  if (thread) {
    requireThreadMachineAvailable(thread);
    if (!thread.sandboxId || thread.worktreeStatus !== "ready") {
      throw new ConvexError({ code: "THREAD_MACHINE_NOT_READY", message: "This thread's machine is not ready yet. Send a message to prepare it." });
    }
    return {
      sandboxId: thread.sandboxId,
      sandboxProvider: resolvedSandboxProvider(thread.sandboxProvider ?? project.sandboxProvider),
      repoName: project.repoName,
      sandboxWorkDir: project.sandboxWorkDir,
      sandboxRuntimeStatus: thread.sandboxRuntimeStatus,
    };
  }
  return {
    sandboxId: readySandboxId(project),
    sandboxProvider: resolvedSandboxProvider(project.sandboxProvider),
    repoName: project.repoName,
    sandboxWorkDir: project.sandboxWorkDir,
    sandboxRuntimeStatus: project.sandboxRuntimeStatus,
    sandboxRuntimeCheckedAt: project.sandboxRuntimeCheckedAt,
  };
}

export const getDesktopSandboxInternal = internalQuery({
  args: sandboxLookupArgs,
  returns: desktopSandboxValidator,
  handler: async (ctx, args) => {
    const project = await requireOwnedProject(ctx, args.projectId, args.authorId);
    const thread = await ownedThreadMachine(ctx, project, args.threadId, args.authorId);
    return sandboxForPreview(project, thread);
  },
});

export const touchSandboxForPreviewInternal = internalMutation({
  args: sandboxLookupArgs,
  returns: desktopSandboxValidator,
  handler: async (ctx, args) => {
    const project = await requireOwnedProject(ctx, args.projectId, args.authorId);
    const thread = await ownedThreadMachine(ctx, project, args.threadId, args.authorId);
    const sandbox = sandboxForPreview(project, thread);
    if (thread) await ctx.db.patch(thread._id, { sandboxLastActiveAt: Date.now() });
    return sandbox;
  },
});

export const getSandboxEnvironmentInternal = internalQuery({
  args: {
    authorId: v.string(),
    projectId: v.string(),
  },
  returns: sandboxEnvironmentValidator,
  handler: async (ctx, args) => {
    return await sandboxEnvironment(ctx, await requireOwnedProject(ctx, args.projectId, args.authorId));
  },
});

export const acquireSandboxEnvironmentUpdateInternal = internalMutation({
  args: {
    authorId: v.string(),
    projectId: v.string(),
    operationId: v.string(),
  },
  returns: sandboxEnvironmentValidator,
  handler: async (ctx, args) => {
    const project = await requireOwnedProject(ctx, args.projectId, args.authorId);
    const environment = await sandboxEnvironment(ctx, project);
    const now = Date.now();
    const lock = project.sandboxEnvironmentUpdateLock;
    if (lock && lock.operationId !== args.operationId && lock.expiresAt > now) {
      throw new ConvexError({
        code: "SANDBOX_ENVIRONMENT_UPDATE_IN_PROGRESS",
        message: "Another sandbox environment update is still in progress.",
      });
    }
    await ctx.db.patch(project._id, {
      sandboxEnvironmentUpdateLock: {
        operationId: args.operationId,
        expiresAt: now + SANDBOX_ENVIRONMENT_LOCK_MS,
      },
    });
    return environment;
  },
});

export const releaseSandboxEnvironmentUpdateInternal = internalMutation({
  args: {
    authorId: v.string(),
    projectId: v.string(),
    operationId: v.string(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const project = await requireOwnedProject(ctx, args.projectId, args.authorId);
    if (project.sandboxEnvironmentUpdateLock?.operationId === args.operationId) {
      await ctx.db.patch(project._id, { sandboxEnvironmentUpdateLock: undefined });
    }
    return null;
  },
});

export const renewSandboxEnvironmentUpdateInternal = internalMutation({
  args: {
    authorId: v.string(),
    projectId: v.string(),
    operationId: v.string(),
  },
  returns: v.boolean(),
  handler: async (ctx, args) => {
    const project = await requireOwnedProject(ctx, args.projectId, args.authorId);
    if (project.sandboxEnvironmentUpdateLock?.operationId !== args.operationId) {
      return false;
    }
    await ctx.db.patch(project._id, {
      sandboxEnvironmentUpdateLock: {
        operationId: args.operationId,
        expiresAt: Date.now() + SANDBOX_ENVIRONMENT_LOCK_MS,
      },
    });
    return true;
  },
});

export const upsertSandboxEnvironmentVariablesInternal = internalMutation({
  args: {
    authorId: v.string(),
    projectId: v.string(),
    variables: v.array(sandboxEnvironmentVariableValidator),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const project = await requireOwnedProject(ctx, args.projectId, args.authorId);

    const updatedNames = new Set(args.variables.map((variable) => variable.envName));
    const sandboxEnvironmentVariables = (project.sandboxEnvironmentVariables ?? []).filter(
      (variable) => !updatedNames.has(variable.envName),
    );
    sandboxEnvironmentVariables.push(...args.variables);
    sandboxEnvironmentVariables.sort((left, right) => left.envName.localeCompare(right.envName));

    await ctx.db.patch(project._id, {
      sandboxEnvironmentVariables,
      sandboxSecrets: (project.sandboxSecrets ?? []).filter(
        (secret) => !updatedNames.has(secret.envName),
      ),
      updatedAt: Date.now(),
    });
    return null;
  },
});

export const upsertSandboxSecretsInternal = internalMutation({
  args: {
    authorId: v.string(),
    projectId: v.string(),
    operationId: v.string(),
    secrets: v.array(sandboxSecretValidator),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const project = await requireOwnedProject(ctx, args.projectId, args.authorId);
    const lock = project.sandboxEnvironmentUpdateLock;
    if (lock?.operationId !== args.operationId || lock.expiresAt <= Date.now()) {
      throw new ConvexError({ code: "SANDBOX_ENVIRONMENT_UPDATE_LOCK_LOST" });
    }
    const updatedNames = new Set(args.secrets.map((secret) => secret.envName));
    const sandboxSecrets = (project.sandboxSecrets ?? []).filter(
      (secret) => !updatedNames.has(secret.envName),
    );
    sandboxSecrets.push(...args.secrets);
    sandboxSecrets.sort((left, right) => left.envName.localeCompare(right.envName));
    await ctx.db.patch(project._id, {
      sandboxSecrets,
      sandboxEnvironmentVariables: (project.sandboxEnvironmentVariables ?? []).filter(
        (variable) => !updatedNames.has(variable.envName),
      ),
      updatedAt: Date.now(),
    });
    return null;
  },
});

export const removeSandboxEnvironmentVariableInternal = internalMutation({
  args: {
    authorId: v.string(),
    projectId: v.string(),
    envName: v.string(),
    operationId: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const project = await requireOwnedProject(ctx, args.projectId, args.authorId);
    const lock = project.sandboxEnvironmentUpdateLock;
    const ownsActiveLock = lock !== undefined
      && lock.operationId === args.operationId
      && lock.expiresAt > Date.now();
    if (
      resolvedSandboxProvider(project.sandboxProvider) === "e2b"
      && !ownsActiveLock
    ) {
      throw new ConvexError({ code: "SANDBOX_ENVIRONMENT_UPDATE_LOCK_LOST" });
    }

    await ctx.db.patch(project._id, {
      sandboxSecrets: (project.sandboxSecrets ?? []).filter(
        (secret) => secret.envName !== args.envName,
      ),
      sandboxEnvironmentVariables: (project.sandboxEnvironmentVariables ?? []).filter(
        (variable) => variable.envName !== args.envName,
      ),
      updatedAt: Date.now(),
    });
    return null;
  },
});

export const getForRemovalInternal = internalQuery({
  args: {
    authorId: v.string(),
    projectId: v.string(),
  },
  handler: async (ctx, args) => {
    const project = await requireOwnedProject(ctx, args.projectId, args.authorId);

    return {
      projectId: project.projectId,
      sandboxId: project.sandboxId,
      sandboxName: project.sandboxName,
      sandboxProvider: resolvedSandboxProvider(project.sandboxProvider),
      repoFullName: project.repoFullName,
      createdAt: project.createdAt,
      sandboxSecrets: project.sandboxSecrets ?? [],
      setupSnapshot: project.setupSnapshot,
      threadMachines: (await ctx.db
        .query("threads")
        .withIndex("by_project", (q) => q.eq("projectId", project.projectId))
        .collect())
        .flatMap((thread) => thread.sandboxId && thread.authorId === args.authorId
          ? [{ threadId: thread.threadId, sandboxId: thread.sandboxId, sandboxProvider: resolvedSandboxProvider(thread.sandboxProvider) }]
          : []),
    };
  },
});

export const recordSetupSnapshot = mutation({
  args: { authorId: v.string(), projectId: v.string(), snapshot: setupSnapshotValidator },
  returns: v.union(setupSnapshotValidator, v.null()),
  handler: async (ctx, args) => {
    await requireServer(ctx);
    const project = await findOwnedProject(ctx, args.projectId, args.authorId);
    const current = project && usableSetupSnapshot(project);
    if (current?.snapshotId === args.snapshot.snapshotId) return null;
    if (!project || resolvedSandboxProvider(project.sandboxProvider) !== args.snapshot.provider
      || (current && current.createdAt >= args.snapshot.createdAt)) {
      return args.snapshot;
    }
    const previous = project.setupSnapshot;
    await ctx.db.patch(project._id, { setupSnapshot: args.snapshot, updatedAt: Date.now() });
    if (!previous) return null;
    const { snapshotId, provider, setupHash, createdAt } = previous;
    return { snapshotId, provider, setupHash, createdAt };
  },
});

export const removeInternal = internalMutation({
  args: {
    authorId: v.string(),
    projectId: v.string(),
  },
  handler: async (ctx, args) => {
    const project = await requireOwnedProject(ctx, args.projectId, args.authorId);
    await deleteProjectData(ctx, project);
    return project.setupSnapshot ? { provider: project.setupSnapshot.provider, snapshotId: project.setupSnapshot.snapshotId } : null;
  },
});

export const updateAgentSettings = mutation({
  args: { projectId: v.string(), settings: v.union(projectSettingsValidator, v.null()) },
  handler: async (ctx, args) => {
    const authorId = await requireUserId(ctx);
    const project = await requireOwnedProject(ctx, args.projectId, authorId);
    const settings = args.settings && {
      ...args.settings,
      model: withoutLegacyUltra(args.settings.model),
      planningModel: withoutLegacyUltra(args.settings.planningModel),
    };
    for (const model of [settings?.model, settings?.planningModel]) {
      if (model && !isValidModelId(model.modelId)) {
        throw new ConvexError({ code: "INVALID_AGENT_MODEL_SELECTION" });
      }
      if (model?.reasoningEffort && !getProjectReasoningEfforts(model).includes(model.reasoningEffort)) {
        throw new ConvexError({ code: "INVALID_REASONING_EFFORT" });
      }
    }
    if (settings?.demoEnabled) await requireDemoAllowed(ctx, authorId, settings.computerUseEnabled);
    await ctx.db.patch(project._id, { agentSettings: settings ?? undefined, updatedAt: Date.now() });
    return null;
  },
});

function withoutLegacyUltra(model: ProjectSettings["model"]) {
  return model && { ...model, reasoningEffort: replaceLegacyUltra(model.reasoningEffort) };
}
