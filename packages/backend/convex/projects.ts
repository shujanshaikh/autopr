import { ConvexError, v, type Infer } from "convex/values";

import type { Doc } from "./_generated/dataModel";
import { internalMutation, internalQuery, mutation, query, type QueryCtx } from "./_generated/server";
import { findOwnedProject, requireOwnedProject, requireOwnedThread, requireUserId } from "./lib/auth";
import { deleteProjectData } from "./lib/cascadeDelete";
import { mostRecentProject } from "./lib/projectRecency";
import { replaceLegacyUltra } from "./lib/codexModels";
import { getProjectReasoningEfforts, isValidModelId, projectSettingsValidator, type ProjectSettings } from "./lib/projectSettings";
import {
  sandboxEnvironmentVariableValidator,
  sandboxRuntimeStatusValidator,
} from "./lib/sandboxStatus";
import { requireThreadMachineAvailable, setupSnapshotValidator } from "./lib/threadMachine";
import { machineThread } from "./lib/agentRun";
import { nextSandboxEnvironmentRevision } from "./lib/sandboxEnvironment";
import { requireServer } from "./lib/serverIdentity";
import { requireDemoAllowed } from "./lib/userSettings";

const desktopSandboxValidator = v.object({
  sandboxId: v.string(),
  repoName: v.string(),
  sandboxWorkDir: v.optional(v.string()),
  sandboxRuntimeStatus: v.optional(sandboxRuntimeStatusValidator),
});

const sandboxEnvironmentValidator = v.object({
  revision: v.number(),
  variables: v.array(sandboxEnvironmentVariableValidator),
  ciphertext: v.optional(v.string()),
  legacySandboxId: v.optional(v.string()),
});
export type SandboxEnvironment = Infer<typeof sandboxEnvironmentValidator>;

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
  },
  returns: v.object({ projectId: v.string() }),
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
        repoBranch: args.repoBranch,
        currentBranch: args.repoBranch,
        lastOpenedAt: now,
        updatedAt: now,
      });

      return { projectId: existing.projectId };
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
      sandboxCacheKey: projectId,
      createdAt: now,
      updatedAt: now,
      lastOpenedAt: now,
    });

    return { projectId };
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

    return await ctx.db
      .query("projects")
      .withIndex("by_author", (q) => q.eq("authorId", identity.subject))
      .order("desc")
      .collect();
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

async function ownedThreadMachine(
  ctx: QueryCtx,
  project: Doc<"projects">,
  threadId: string,
  authorId: string,
) {
  const thread = await requireOwnedThread(ctx, threadId, authorId);
  if (thread.projectId !== project.projectId) throw new ConvexError({ code: "UNAUTHORIZED" });
  return await machineThread(ctx, thread);
}

export const updateSandboxRuntimeStatusInternal = internalMutation({
  args: {
    authorId: v.string(),
    projectId: v.string(),
    threadId: v.string(),
    sandboxRuntimeStatus: sandboxRuntimeStatusValidator,
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const project = await requireOwnedProject(ctx, args.projectId, args.authorId);
    const thread = await ownedThreadMachine(ctx, project, args.threadId, args.authorId);
    if (!thread.sandboxId || thread.sandboxDeletionClaim) return null;
    await ctx.db.patch(thread._id, {
      sandboxRuntimeStatus: args.sandboxRuntimeStatus,
      ...(args.sandboxRuntimeStatus === "started" ? { sandboxLastActiveAt: Date.now() } : {}),
    });
    return null;
  },
});

const sandboxLookupArgs = {
  authorId: v.string(),
  projectId: v.string(),
  threadId: v.string(),
};

function sandboxForPreview(project: Doc<"projects">, thread: Doc<"threads">) {
  requireThreadMachineAvailable(thread);
  if (!thread.sandboxId || thread.worktreeStatus !== "ready") {
    throw new ConvexError({ code: "THREAD_MACHINE_NOT_READY", message: "This thread's machine is not ready yet. Send a message to prepare it." });
  }
  return {
    sandboxId: thread.sandboxId,
    repoName: project.repoName,
    sandboxWorkDir: project.sandboxWorkDir,
    sandboxRuntimeStatus: thread.sandboxRuntimeStatus,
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

async function projectEnvironment(ctx: QueryCtx, projectId: string) {
  return await ctx.db
    .query("projectEnvironments")
    .withIndex("by_project_id", (q) => q.eq("projectId", projectId))
    .unique();
}

export const getSandboxEnvironmentInternal = internalQuery({
  args: { authorId: v.string(), projectId: v.string() },
  returns: sandboxEnvironmentValidator,
  handler: (ctx, args) => readProjectEnvironment(ctx, args),
});

async function readProjectEnvironment(ctx: QueryCtx, args: { authorId: string; projectId: string }) {
  const project = await requireOwnedProject(ctx, args.projectId, args.authorId);
  const variables = project.sandboxEnvironmentVariables ?? [];
  const stored = await projectEnvironment(ctx, project.projectId);
  return {
    revision: project.sandboxEnvironmentRevision ?? 0,
    variables,
    ciphertext: stored?.ciphertext,
    legacySandboxId: !stored && variables.length > 0 ? project.sandboxId : undefined,
  };
}

export const writeSandboxEnvironmentInternal = internalMutation({
  args: {
    authorId: v.string(),
    projectId: v.string(),
    expectedRevision: v.number(),
    ciphertext: v.string(),
    variables: v.array(sandboxEnvironmentVariableValidator),
    bumpRevision: v.boolean(),
  },
  returns: v.boolean(),
  handler: async (ctx, args) => {
    const project = await requireOwnedProject(ctx, args.projectId, args.authorId);
    if ((project.sandboxEnvironmentRevision ?? 0) !== args.expectedRevision) return false;
    const stored = await projectEnvironment(ctx, project.projectId);
    if (stored && !args.bumpRevision) return false;
    if (stored) await ctx.db.patch(stored._id, { ciphertext: args.ciphertext });
    else await ctx.db.insert("projectEnvironments", { projectId: project.projectId, ciphertext: args.ciphertext });
    if (args.bumpRevision) {
      const now = Date.now();
      await ctx.db.patch(project._id, {
        sandboxEnvironmentVariables: args.variables,
        sandboxEnvironmentRevision: nextSandboxEnvironmentRevision(project.sandboxEnvironmentRevision, now),
        updatedAt: now,
      });
    }
    return true;
  },
});

const threadEnvironmentValidator = v.object({
  revision: v.number(),
  variables: v.array(sandboxEnvironmentVariableValidator),
  ciphertext: v.optional(v.string()),
});

async function ownedMachineThread(ctx: QueryCtx, args: { authorId: string; projectId: string; threadId: string }) {
  const thread = await requireOwnedThread(ctx, args.threadId, args.authorId);
  if (thread.projectId !== args.projectId) throw new ConvexError({ code: "UNAUTHORIZED" });
  if (thread.parentThreadId) {
    throw new ConvexError({ code: "SIDE_THREAD_ENVIRONMENT", message: "Side threads use their parent thread's variables." });
  }
  return thread;
}

async function threadEnvironment(ctx: QueryCtx, threadId: string) {
  return await ctx.db
    .query("threadEnvironments")
    .withIndex("by_thread_id", (q) => q.eq("threadId", threadId))
    .unique();
}

export const getThreadEnvironmentInternal = internalQuery({
  args: { authorId: v.string(), projectId: v.string(), threadId: v.string() },
  returns: threadEnvironmentValidator,
  handler: (ctx, args) => readThreadEnvironment(ctx, args),
});

async function readThreadEnvironment(ctx: QueryCtx, args: { authorId: string; projectId: string; threadId: string }) {
  const thread = await ownedMachineThread(ctx, args);
  return {
    revision: thread.sandboxEnvironmentRevision ?? 0,
    variables: thread.sandboxEnvironmentVariables ?? [],
    ciphertext: (await threadEnvironment(ctx, thread.threadId))?.ciphertext,
  };
}

export const getMachineEnvironmentInternal = internalQuery({
  args: { authorId: v.string(), projectId: v.string(), threadId: v.optional(v.string()) },
  returns: v.object({ project: sandboxEnvironmentValidator, thread: v.optional(threadEnvironmentValidator) }),
  handler: async (ctx, args) => {
    const { threadId } = args;
    return {
      project: await readProjectEnvironment(ctx, args),
      thread: threadId ? await readThreadEnvironment(ctx, { ...args, threadId }) : undefined,
    };
  },
});

export const writeThreadEnvironmentInternal = internalMutation({
  args: {
    authorId: v.string(),
    projectId: v.string(),
    threadId: v.string(),
    expectedRevision: v.number(),
    ciphertext: v.string(),
    variables: v.array(sandboxEnvironmentVariableValidator),
  },
  returns: v.boolean(),
  handler: async (ctx, args) => {
    const thread = await ownedMachineThread(ctx, args);
    if ((thread.sandboxEnvironmentRevision ?? 0) !== args.expectedRevision) return false;
    const stored = await threadEnvironment(ctx, thread.threadId);
    if (stored) await ctx.db.patch(stored._id, { ciphertext: args.ciphertext });
    else await ctx.db.insert("threadEnvironments", { threadId: thread.threadId, projectId: thread.projectId, ciphertext: args.ciphertext });
    const now = Date.now();
    await ctx.db.patch(thread._id, {
      sandboxEnvironmentVariables: args.variables,
      sandboxEnvironmentRevision: nextSandboxEnvironmentRevision(thread.sandboxEnvironmentRevision, now),
    });
    return true;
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
      repoFullName: project.repoFullName,
      createdAt: project.createdAt,
      setupSnapshot: project.setupSnapshot,
      threadMachines: (await ctx.db
        .query("threads")
        .withIndex("by_project", (q) => q.eq("projectId", project.projectId))
        .collect())
        .flatMap((thread) => thread.sandboxId && thread.authorId === args.authorId
          ? [{ threadId: thread.threadId, sandboxId: thread.sandboxId }]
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
    const current = project?.setupSnapshot;
    if (current?.snapshotId === args.snapshot.snapshotId) return null;
    if (!project || (current && current.createdAt >= args.snapshot.createdAt)) return args.snapshot;
    await ctx.db.patch(project._id, { setupSnapshot: args.snapshot, updatedAt: Date.now() });
    if (!current) return null;
    const { snapshotId, setupHash, createdAt } = current;
    return { snapshotId, setupHash, createdAt };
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
    return project.setupSnapshot?.snapshotId ?? null;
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
