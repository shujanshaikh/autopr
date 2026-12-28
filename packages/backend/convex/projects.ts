import { v } from "convex/values";
import { Clock, Effect } from "effect";

import type { Doc } from "./_generated/dataModel";
import { internalMutation, internalQuery, mutation, query } from "./_generated/server";
import { machineThread } from "./lib/agentRun";
import { findOwnedProject, requireOwnedProject, requireOwnedThread } from "./lib/auth";
import { deleteProject } from "./lib/cascadeDelete";
import { ClientError } from "./lib/errors";
import { currentIdentity, currentUserId, dbRead, dbWrite, runMutationHandler, runQueryHandler } from "./lib/functions";
import { projectListRow, projectRecord } from "./lib/projectListRow";
import { MARK_OPENED_THROTTLE_MS, mostRecentProject, shouldSkipMarkOpened } from "./lib/projectRecency";
import { isValidModelId, projectSettingsValidator, storedModelSelection } from "./lib/projectSettings";
import { nextSandboxEnvironmentRevision } from "./lib/sandboxEnvironment";
import {
  sandboxEnvironmentVariableValidator,
  sandboxRuntimeStatusValidator,
} from "./lib/sandboxStatus";
import { requireServer } from "./lib/serverIdentity";
import { machineOwnerId } from "./lib/subagent";
import { requireThreadMachineAvailable, setupSnapshotValidator } from "./lib/threadMachine";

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
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const authorId = yield* currentUserId;
    const now = yield* Clock.currentTimeMillis;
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
      return yield* new ClientError({ code: "INVALID_GITHUB_REPOSITORY" });
    }

    const existing = yield* dbRead((db) => db
      .query("projects")
      .withIndex("by_author_repo", (q) => q.eq("authorId", authorId).eq("repoFullName", args.repoFullName))
      .unique());

    if (existing) {
      yield* dbWrite((db) => db.patch(existing._id, {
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
      }));

      return { projectId: existing.projectId };
    }

    const projectId = crypto.randomUUID();
    yield* dbWrite((db) => db.insert("projects", {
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
    }));

    return { projectId };
  })),
});

export const get = query({
  args: {
    projectId: v.string(),
  },
  handler: (ctx, args) => runQueryHandler(ctx, Effect.gen(function* () {
    const identity = yield* currentIdentity;
    const project = identity ? yield* findOwnedProject(args.projectId, identity.subject) : null;
    return project ? projectRecord(project) : null;
  })),
});

const authorProjects = (authorId: string) =>
  dbRead((db) => db.query("projects").withIndex("by_author", (q) => q.eq("authorId", authorId)).order("desc").collect());

export const latest = query({
  args: {},
  returns: v.union(v.object({ projectId: v.string() }), v.null()),
  handler: (ctx) => runQueryHandler(ctx, Effect.gen(function* () {
    const identity = yield* currentIdentity;
    if (!identity) {
      return null;
    }

    const projects = yield* dbRead((db) => db
      .query("projects")
      .withIndex("by_author", (q) => q.eq("authorId", identity.subject))
      .collect());

    const project = mostRecentProject(projects);
    return project ? { projectId: project.projectId } : null;
  })),
});

export const list = query({
  args: {},
  handler: (ctx) => runQueryHandler(ctx, Effect.gen(function* () {
    const identity = yield* currentIdentity;
    if (!identity) {
      return [];
    }

    return (yield* authorProjects(identity.subject)).map(projectListRow);
  })),
});

export const markOpened = mutation({
  args: {
    projectId: v.string(),
  },
  returns: v.null(),
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const project = yield* requireOwnedProject(args.projectId);
    const now = yield* Clock.currentTimeMillis;

    if (project.lastOpenedAt !== undefined && now - project.lastOpenedAt < MARK_OPENED_THROTTLE_MS) {
      const projects = yield* authorProjects(project.authorId);
      if (shouldSkipMarkOpened(project, projects, now)) {
        return null;
      }
    }

    yield* dbWrite((db) => db.patch(project._id, {
      lastOpenedAt: now,
    }));

    return null;
  })),
});

const ownedThreadMachine = Effect.fnUntraced(function* (
  project: Doc<"projects">,
  threadId: string,
  authorId: string,
) {
  const thread = yield* requireOwnedThread(threadId, authorId);
  if (thread.projectId !== project.projectId) return yield* new ClientError({ code: "UNAUTHORIZED" });
  return yield* machineThread(thread);
});

export const updateSandboxRuntimeStatusInternal = internalMutation({
  args: {
    authorId: v.string(),
    projectId: v.string(),
    threadId: v.string(),
    sandboxRuntimeStatus: sandboxRuntimeStatusValidator,
  },
  returns: v.null(),
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const project = yield* requireOwnedProject(args.projectId, args.authorId);
    const thread = yield* ownedThreadMachine(project, args.threadId, args.authorId);
    if (!thread.sandboxId || thread.sandboxDeletionClaim) return null;
    const now = yield* Clock.currentTimeMillis;
    yield* dbWrite((db) => db.patch(thread._id, {
      sandboxRuntimeStatus: args.sandboxRuntimeStatus,
      ...(args.sandboxRuntimeStatus === "started" ? { sandboxLastActiveAt: now } : {}),
    }));
    return null;
  })),
});

const sandboxLookupArgs = {
  authorId: v.string(),
  projectId: v.string(),
  threadId: v.string(),
};

const sandboxForPreview = Effect.fnUntraced(function* (project: Doc<"projects">, thread: Doc<"threads">) {
  yield* requireThreadMachineAvailable(thread);
  if (!thread.sandboxId || thread.worktreeStatus !== "ready") {
    return yield* new ClientError({
      code: "THREAD_MACHINE_NOT_READY",
      message: "This thread's machine is not ready yet. Send a message to prepare it.",
    });
  }
  return {
    sandboxId: thread.sandboxId,
    repoName: project.repoName,
    sandboxWorkDir: project.sandboxWorkDir,
    sandboxRuntimeStatus: thread.sandboxRuntimeStatus,
  };
});

export const getDesktopSandboxInternal = internalQuery({
  args: sandboxLookupArgs,
  returns: desktopSandboxValidator,
  handler: (ctx, args) => runQueryHandler(ctx, Effect.gen(function* () {
    const project = yield* requireOwnedProject(args.projectId, args.authorId);
    const thread = yield* ownedThreadMachine(project, args.threadId, args.authorId);
    return yield* sandboxForPreview(project, thread);
  })),
});

export const touchSandboxForPreviewInternal = internalMutation({
  args: sandboxLookupArgs,
  returns: desktopSandboxValidator,
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const project = yield* requireOwnedProject(args.projectId, args.authorId);
    const thread = yield* ownedThreadMachine(project, args.threadId, args.authorId);
    const sandbox = yield* sandboxForPreview(project, thread);
    const now = yield* Clock.currentTimeMillis;
    yield* dbWrite((db) => db.patch(thread._id, { sandboxLastActiveAt: now }));
    return sandbox;
  })),
});

const projectEnvironment = (projectId: string) =>
  dbRead((db) => db.query("projectEnvironments").withIndex("by_project_id", (q) => q.eq("projectId", projectId)).unique());

const readProjectEnvironment = Effect.fnUntraced(function* (args: { authorId: string; projectId: string }) {
  const project = yield* requireOwnedProject(args.projectId, args.authorId);
  const variables = project.sandboxEnvironmentVariables ?? [];
  const stored = yield* projectEnvironment(project.projectId);
  return {
    revision: project.sandboxEnvironmentRevision ?? 0,
    variables,
    ciphertext: stored?.ciphertext,
    legacySandboxId: !stored && variables.length > 0 ? project.sandboxId : undefined,
  };
});

export const getSandboxEnvironmentInternal = internalQuery({
  args: { authorId: v.string(), projectId: v.string() },
  returns: sandboxEnvironmentValidator,
  handler: (ctx, args) => runQueryHandler(ctx, readProjectEnvironment(args)),
});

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
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const project = yield* requireOwnedProject(args.projectId, args.authorId);
    if ((project.sandboxEnvironmentRevision ?? 0) !== args.expectedRevision) return false;
    const stored = yield* projectEnvironment(project.projectId);
    if (stored && !args.bumpRevision) return false;
    if (stored) yield* dbWrite((db) => db.patch(stored._id, { ciphertext: args.ciphertext }));
    else yield* dbWrite((db) => db.insert("projectEnvironments", { projectId: project.projectId, ciphertext: args.ciphertext }));
    if (args.bumpRevision) {
      const now = yield* Clock.currentTimeMillis;
      yield* dbWrite((db) => db.patch(project._id, {
        sandboxEnvironmentVariables: args.variables,
        sandboxEnvironmentRevision: nextSandboxEnvironmentRevision(project.sandboxEnvironmentRevision, now),
        updatedAt: now,
      }));
    }
    return true;
  })),
});

const threadEnvironmentValidator = v.object({
  revision: v.number(),
  variables: v.array(sandboxEnvironmentVariableValidator),
  ciphertext: v.optional(v.string()),
});

const ownedMachineThread = Effect.fnUntraced(function* (args: { authorId: string; projectId: string; threadId: string }) {
  const thread = yield* requireOwnedThread(args.threadId, args.authorId);
  if (thread.projectId !== args.projectId) return yield* new ClientError({ code: "UNAUTHORIZED" });
  if (machineOwnerId(thread)) {
    return yield* new ClientError({ code: "SIDE_THREAD_ENVIRONMENT", message: "Side threads and shared subagents use their parent thread's variables." });
  }
  return thread;
});

const threadEnvironment = (threadId: string) =>
  dbRead((db) => db.query("threadEnvironments").withIndex("by_thread_id", (q) => q.eq("threadId", threadId)).unique());

const readThreadEnvironment = Effect.fnUntraced(function* (args: { authorId: string; projectId: string; threadId: string }) {
  const thread = yield* ownedMachineThread(args);
  return {
    revision: thread.sandboxEnvironmentRevision ?? 0,
    variables: thread.sandboxEnvironmentVariables ?? [],
    ciphertext: (yield* threadEnvironment(thread.threadId))?.ciphertext,
  };
});

export const getThreadEnvironmentInternal = internalQuery({
  args: { authorId: v.string(), projectId: v.string(), threadId: v.string() },
  returns: threadEnvironmentValidator,
  handler: (ctx, args) => runQueryHandler(ctx, readThreadEnvironment(args)),
});

export const getMachineEnvironmentInternal = internalQuery({
  args: { authorId: v.string(), projectId: v.string(), threadId: v.optional(v.string()) },
  returns: v.object({ project: sandboxEnvironmentValidator, thread: v.optional(threadEnvironmentValidator) }),
  handler: (ctx, args) => runQueryHandler(ctx, Effect.gen(function* () {
    const { threadId } = args;
    return {
      project: yield* readProjectEnvironment(args),
      thread: threadId ? yield* readThreadEnvironment({ ...args, threadId }) : undefined,
    };
  })),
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
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const thread = yield* ownedMachineThread(args);
    if ((thread.sandboxEnvironmentRevision ?? 0) !== args.expectedRevision) return false;
    const stored = yield* threadEnvironment(thread.threadId);
    if (stored) yield* dbWrite((db) => db.patch(stored._id, { ciphertext: args.ciphertext }));
    else {
      yield* dbWrite((db) =>
        db.insert("threadEnvironments", { threadId: thread.threadId, projectId: thread.projectId, ciphertext: args.ciphertext }));
    }
    const now = yield* Clock.currentTimeMillis;
    yield* dbWrite((db) => db.patch(thread._id, {
      sandboxEnvironmentVariables: args.variables,
      sandboxEnvironmentRevision: nextSandboxEnvironmentRevision(thread.sandboxEnvironmentRevision, now),
    }));
    return true;
  })),
});

const REMOVAL_MACHINE_PAGE = 200;

export const listMachinesForRemovalInternal = internalQuery({
  args: {
    authorId: v.string(),
    projectId: v.string(),
    cursor: v.union(v.string(), v.null()),
  },
  returns: v.object({ sandboxIds: v.array(v.string()), cursor: v.union(v.string(), v.null()) }),
  handler: (ctx, args) => runQueryHandler(ctx, Effect.gen(function* () {
    const project = yield* requireOwnedProject(args.projectId, args.authorId);
    const threads = yield* dbRead((db) => db
      .query("threads")
      .withIndex("by_author_project", (q) => q.eq("authorId", args.authorId).eq("projectId", project.projectId))
      .paginate({ cursor: args.cursor, numItems: REMOVAL_MACHINE_PAGE }));
    const machines = threads.isDone ? [...threads.page, project] : threads.page;
    return {
      sandboxIds: machines.flatMap(({ sandboxId }) => sandboxId ? [sandboxId] : []),
      cursor: threads.isDone ? null : threads.continueCursor,
    };
  })),
});

export const recordSetupSnapshot = mutation({
  args: { authorId: v.string(), projectId: v.string(), snapshot: setupSnapshotValidator },
  returns: v.union(setupSnapshotValidator, v.null()),
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    yield* requireServer;
    const project = yield* findOwnedProject(args.projectId, args.authorId);
    const current = project?.setupSnapshot;
    if (current?.snapshotId === args.snapshot.snapshotId) return null;
    if (!project || (current && current.createdAt >= args.snapshot.createdAt)) return args.snapshot;
    const updatedAt = yield* Clock.currentTimeMillis;
    yield* dbWrite((db) => db.patch(project._id, { setupSnapshot: args.snapshot, updatedAt }));
    if (!current) return null;
    const { snapshotId, setupHash, createdAt } = current;
    return { snapshotId, setupHash, createdAt };
  })),
});

export const removeInternal = internalMutation({
  args: {
    authorId: v.string(),
    projectId: v.string(),
  },
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const project = yield* requireOwnedProject(args.projectId, args.authorId);
    yield* deleteProject(project);
    return project.setupSnapshot?.snapshotId ?? null;
  })),
});

export const updateAgentSettings = mutation({
  args: { projectId: v.string(), settings: v.union(projectSettingsValidator, v.null()) },
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const authorId = yield* currentUserId;
    const project = yield* requireOwnedProject(args.projectId, authorId);
    const settings = args.settings && { ...args.settings, model: storedModelSelection(args.settings.model) };
    const model = settings?.model;
    if (model && !isValidModelId(model.modelId)) {
      return yield* new ClientError({ code: "INVALID_AGENT_MODEL_SELECTION" });
    }
    const updatedAt = yield* Clock.currentTimeMillis;
    yield* dbWrite((db) => db.patch(project._id, { agentSettings: settings ?? undefined, updatedAt }));
    return null;
  })),
});
