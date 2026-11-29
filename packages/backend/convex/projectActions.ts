"use node";

import { discoverSkills, projectRepositoryPath, Sandboxes } from "@autopr/agent/sandbox";
import { v } from "convex/values";
import { Clock, Effect, Schema } from "effect";

import { internal } from "./_generated/api";
import { action } from "./_generated/server";
import { currentUserId, runMutation, runQuery } from "./lib/action";
import { errorMessage, reportAs, ClientError } from "./lib/errors";
import { runNodeAction } from "./lib/nodeRuntime";
import { deleteSandbox } from "./lib/projectSandbox";
import { SandboxEnvironmentUpdates } from "./lib/sandboxEnvironmentUpdates";
import { isExpectedAutoprSandbox } from "./lib/sandboxIdentity";
import { type DesktopPreview, SandboxPreviews, type TerminalPreview } from "./lib/sandboxPreviews";
import { sandboxRuntimeStatusValidator, type SandboxRuntimeStatus } from "./lib/sandboxStatus";
import {
  type ThreadMachineProvision,
  threadMachineProvisionValidator,
  type ThreadWorkspaceResult,
  threadWorkspaceValidator,
  ThreadWorkspaces,
} from "./lib/threadWorkspaces";
import { isMissingSandbox, threadOwnsMachine } from "./lib/threadMachine";

const SANDBOX_RUNTIME_STATUS_CACHE_MS = 60_000;


interface SandboxRuntimeStatusResult {
  status: SandboxRuntimeStatus;
  rawState?: string;
  checkedAt: number;
}

class SandboxBindingError extends Schema.TaggedError<SandboxBindingError>()("SandboxBindingError", {
  message: Schema.String,
}) {}

const desktopSandbox = Effect.fnUntraced(function* (projectId: string, threadId?: string, touch = false) {
  const authorId = yield* currentUserId;
  const args = { authorId, projectId, threadId };
  const project = touch
    ? yield* runMutation(internal.projects.touchSandboxForPreviewInternal, args)
    : yield* runQuery(internal.projects.getDesktopSandboxInternal, args);
  return { authorId, project };
});

const markSandboxStarted = (authorId: string, projectId: string, threadId?: string) =>
  runMutation(internal.projects.updateSandboxRuntimeStatusInternal, {
    authorId,
    projectId,
    threadId,
    sandboxRuntimeStatus: "started",
  });

export const resolveThreadWorkspace = action({
  args: { projectId: v.string(), threadId: v.string() },
  returns: threadWorkspaceValidator,
  handler: (ctx, args): Promise<ThreadWorkspaceResult> => runNodeAction(ctx, Effect.gen(function* () {
    const authorId = yield* currentUserId;
    return yield* ThreadWorkspaces.use((workspaces) => workspaces.resolve({ authorId, ...args }));
  })),
});

export const provisionThreadMachine = action({
  args: { projectId: v.string(), threadId: v.string() },
  returns: threadMachineProvisionValidator,
  handler: (ctx, args): Promise<ThreadMachineProvision> => runNodeAction(ctx, Effect.gen(function* () {
    const authorId = yield* currentUserId;
    return yield* ThreadWorkspaces.use((workspaces) => workspaces.provision({ authorId, ...args }));
  })),
});

export const removeThreadWithWorktree = action({
  args: { projectId: v.string(), threadId: v.string() },
  returns: v.object({ projectId: v.string(), threadId: v.string(), branchPreserved: v.boolean() }),
  handler: (ctx, args): Promise<{ projectId: string; threadId: string; branchPreserved: boolean }> => runNodeAction(ctx, Effect.gen(function* () {
    const authorId = yield* currentUserId;
    const cleanup = yield* ThreadWorkspaces.use((workspaces) => workspaces.cleanup({ authorId, ...args }));
    yield* runMutation(internal.threads.removeInternal, { authorId, threadId: args.threadId });
    return { projectId: args.projectId, threadId: args.threadId, branchPreserved: cleanup.branchPreserved };
  })),
});

export const forgetMissingThreadMachine = action({
  args: { projectId: v.string(), threadId: v.string() },
  returns: v.boolean(),
  handler: (ctx, args): Promise<boolean> => runNodeAction(ctx, Effect.gen(function* () {
    const authorId = yield* currentUserId;
    const { project, thread } = yield* runQuery(internal.threads.getWorktreeContextInternal, { authorId, ...args });
    if (!threadOwnsMachine(thread) || !thread.sandboxId) return false;
    const machine = {
      authorId,
      projectId: args.projectId,
      sandboxId: thread.sandboxId,
      repoFullName: project.repoFullName,
    };
    const active = yield* runMutation(internal.threads.touchThreadMachineInternal, { threadId: args.threadId, sandboxId: machine.sandboxId });
    if (!active) return false;
    const status = yield* Sandboxes.use((sandboxes) => sandboxes.status(machine.sandboxId)).pipe(
      Effect.catchReason("SandboxError", "SandboxNotFound", () => Effect.succeed({ status: "unknown" as const, rawState: "deleted" })),
      reportAs("SANDBOX_STATUS_FAILED", { all: true }),
    );
    if (!isMissingSandbox(status.rawState)) return false;
    yield* deleteSandbox(machine, { alreadyDeleting: true }).pipe(reportAs("SANDBOX_DELETE_FAILED", { all: true }));
    return yield* runMutation(internal.threads.markThreadMachineDeletedInternal, { threadId: args.threadId, sandboxId: machine.sandboxId });
  })),
});

export const getSandboxRuntimeStatus = action({
  args: {
    projectId: v.string(),
    threadId: v.optional(v.string()),
    forceRefresh: v.optional(v.boolean()),
  },
  returns: v.object({
    status: sandboxRuntimeStatusValidator,
    rawState: v.optional(v.string()),
    checkedAt: v.number(),
  }),
  handler: (ctx, args): Promise<SandboxRuntimeStatusResult> => runNodeAction(ctx, Effect.gen(function* () {
    const { authorId, project } = yield* desktopSandbox(args.projectId, args.threadId);
    const now = yield* Clock.currentTimeMillis;
    if (
      !args.forceRefresh &&
      project.sandboxRuntimeStatus &&
      project.sandboxRuntimeCheckedAt &&
      now - project.sandboxRuntimeCheckedAt < SANDBOX_RUNTIME_STATUS_CACHE_MS
    ) {
      return { status: project.sandboxRuntimeStatus, checkedAt: project.sandboxRuntimeCheckedAt };
    }

    return yield* Effect.gen(function* () {
      const status = yield* Sandboxes.use((sandboxes) => sandboxes.status(project.sandboxId));
      yield* runMutation(internal.projects.updateSandboxRuntimeStatusInternal, {
        authorId,
        projectId: args.projectId,
        threadId: args.threadId,
        sandboxRuntimeStatus: status.status,
      });
      return { ...status, checkedAt: yield* Clock.currentTimeMillis };
    }).pipe(reportAs("SANDBOX_STATUS_FAILED", { all: true }));
  })),
});

export const startSandbox = action({
  args: {
    projectId: v.string(),
  },
  returns: v.object({
    status: sandboxRuntimeStatusValidator,
  }),
  handler: (ctx, args): Promise<{ status: SandboxRuntimeStatus }> => runNodeAction(ctx, Effect.gen(function* () {
    const { authorId, project } = yield* desktopSandbox(args.projectId);
    return yield* Effect.gen(function* () {
      yield* Sandboxes.use((sandboxes) => sandboxes.start(project.sandboxId));
      yield* markSandboxStarted(authorId, args.projectId);
      yield* runMutation(internal.threads.invalidateProjectGitStatusesInternal, {
        authorId,
        projectId: args.projectId,
        reason: "sandbox_reconnect",
      });
      return { status: "started" as const };
    }).pipe(reportAs("SANDBOX_START_FAILED"));
  })),
});

export const stopSandbox = action({
  args: {
    projectId: v.string(),
  },
  returns: v.object({
    status: v.literal("stopped"),
  }),
  handler: (ctx, args): Promise<{ status: "stopped" }> => runNodeAction(ctx, Effect.gen(function* () {
    const { authorId, project } = yield* desktopSandbox(args.projectId);
    return yield* Effect.gen(function* () {
      yield* Sandboxes.use((sandboxes) => sandboxes.stop(project.sandboxId));
      yield* runMutation(internal.projects.updateSandboxRuntimeStatusInternal, {
        authorId,
        projectId: args.projectId,
        sandboxRuntimeStatus: "stopped",
      });
      return { status: "stopped" as const };
    }).pipe(reportAs("SANDBOX_STOP_FAILED", { all: true }));
  })),
});

export const getDesktopPreview = action({
  args: {
    projectId: v.string(),
    threadId: v.optional(v.string()),
  },
  returns: v.object({ url: v.string() }),
  handler: (ctx, args): Promise<DesktopPreview> => runNodeAction(ctx, Effect.gen(function* () {
    const { authorId, project } = yield* desktopSandbox(args.projectId, args.threadId, true);
    return yield* Effect.gen(function* () {
      const preview = yield* SandboxPreviews.use((previews) => previews.desktop(project));
      yield* markSandboxStarted(authorId, args.projectId, args.threadId);
      return preview;
    }).pipe(reportAs("SANDBOX_DESKTOP_FAILED"));
  })),
});

export const refreshDesktopActivity = action({
  args: {
    projectId: v.string(),
    threadId: v.optional(v.string()),
  },
  returns: v.null(),
  handler: (ctx, args): Promise<null> => runNodeAction(ctx, Effect.gen(function* () {
    const { project } = yield* desktopSandbox(args.projectId, args.threadId, true);
    yield* SandboxPreviews.use((previews) => previews.refreshActivity(project)).pipe(
      reportAs("SANDBOX_DESKTOP_ACTIVITY_FAILED"),
    );
    return null;
  })),
});

export const getTerminalPreview = action({
  args: {
    projectId: v.string(),
    threadId: v.optional(v.string()),
  },
  returns: v.object({ websocketUrl: v.string() }),
  handler: (ctx, args): Promise<TerminalPreview> => runNodeAction(ctx, Effect.gen(function* () {
    const authorId = yield* currentUserId;
    const base = yield* runQuery(internal.projects.getDesktopSandboxInternal, { authorId, projectId: args.projectId });

    return yield* Effect.gen(function* () {
      const workDir = args.threadId
        ? yield* ThreadWorkspaces.use((workspaces) =>
            workspaces.terminalDirectory({ authorId, projectId: args.projectId, threadId: args.threadId! }))
        : base.sandboxWorkDir;
      const { project } = yield* desktopSandbox(args.projectId, args.threadId, true);
      const preview = yield* SandboxPreviews.use((previews) =>
        previews.terminal(project, workDir ?? projectRepositoryPath(base)));
      yield* markSandboxStarted(authorId, args.projectId, args.threadId);
      return preview;
    }).pipe(reportAs("SANDBOX_TERMINAL_FAILED", { all: true }));
  })),
});

export const importSandboxEnvironmentVariables = action({
  args: {
    projectId: v.string(),
    entries: v.array(v.object({
      envName: v.string(),
      value: v.string(),
    })),
  },
  returns: v.object({ importedCount: v.number() }),
  handler: (ctx, args): Promise<{ importedCount: number }> => runNodeAction(ctx, Effect.gen(function* () {
    const authorId = yield* currentUserId;
    return yield* SandboxEnvironmentUpdates.use((environment) =>
      environment.import(authorId, args.projectId, args.entries));
  })),
});

export const removeSandboxEnvironmentVariable = action({
  args: {
    projectId: v.string(),
    envName: v.string(),
  },
  returns: v.null(),
  handler: (ctx, args): Promise<null> => runNodeAction(ctx, Effect.gen(function* () {
    const authorId = yield* currentUserId;
    return yield* SandboxEnvironmentUpdates.use((environment) =>
      environment.remove(authorId, args.projectId, args.envName));
  })),
});

export const removeWithSandbox = action({
  args: {
    projectId: v.string(),
  },
  returns: v.null(),
  handler: (ctx, args): Promise<null> => runNodeAction(ctx, Effect.gen(function* () {
    const authorId = yield* currentUserId;
    const project = yield* runQuery(internal.projects.getForRemovalInternal, { authorId, projectId: args.projectId });

    for (const machine of project.threadMachines) {
      yield* deleteSandbox({ ...machine, authorId, projectId: project.projectId, repoFullName: project.repoFullName }).pipe(
        reportAs("SANDBOX_DELETE_FAILED", { all: true }),
      );
    }
    if (project.sandboxId) {
      yield* deleteSandbox({
        authorId,
        projectId: project.projectId,
        sandboxId: project.sandboxId,
        sandboxName: project.sandboxName,
        repoFullName: project.repoFullName,
        sandboxCreatedAt: project.createdAt,
      }).pipe(reportAs("SANDBOX_DELETE_FAILED", { all: true }));
    }

    const snapshot = yield* runMutation(internal.projects.removeInternal, { authorId, projectId: args.projectId });
    if (snapshot) {
      yield* Sandboxes.use((sandboxes) => sandboxes.deleteSnapshot(snapshot)).pipe(
        Effect.catch((error) => Effect.logWarning("Could not delete the project setup snapshot", error)),
      );
    }
    return null;
  })),
});

export const bindProvisionedSandbox = action({
  args: {
    projectId: v.string(),
    sandboxId: v.string(),
  },
  returns: v.null(),
  handler: (ctx, args): Promise<null> => runNodeAction(ctx, Effect.gen(function* () {
    const authorId = yield* currentUserId;

    const { project, sandbox, sandboxWorkDir, repoSkills } = yield* Effect.gen(function* () {
      const project = yield* runQuery(internal.projects.getSandboxBindingTargetInternal, {
        authorId,
        projectId: args.projectId,
      });
      const { sandbox, sdk } = yield* Sandboxes.use((sandboxes) => sandboxes.connect({ sandboxId: args.sandboxId }));
      if (!isExpectedAutoprSandbox(sandbox, project.projectId)) {
        return yield* new ClientError({
          code: "INVALID_SANDBOX_BINDING",
          message: "The provisioned sandbox belongs to a different project.",
        });
      }

      const sandboxWorkDir = yield* Effect.try({
        try: () => projectRepositoryPath({ repoName: project.repoName }),
        catch: (cause) => new SandboxBindingError({ message: errorMessage(cause) }),
      });
      const status = yield* Effect.tryPromise({
        try: () => sdk.git.status(sandboxWorkDir),
        catch: (cause) => new SandboxBindingError({ message: errorMessage(cause) }),
      });
      if (!status.ok) {
        return yield* new SandboxBindingError({ message: status.output || "The sandbox repository is unavailable." });
      }
      const repoSkills = yield* discoverSkills({ sandbox, sdk, workDir: sandboxWorkDir }).pipe(
        Effect.map((skills) => skills.flatMap((skill) => skill.source === "repository"
          ? [{ name: skill.name, path: skill.path, ...(skill.description ? { description: skill.description } : {}) }]
          : [])),
        Effect.orElseSucceed(() => undefined),
      );
      return { project, sandbox, sandboxWorkDir, repoSkills };
    }).pipe(reportAs("SANDBOX_BIND_FAILED"));

    yield* runMutation(internal.projects.markSandboxReadyInternal, {
      authorId,
      projectId: project.projectId,
      sandboxId: sandbox.id,
      sandboxName: sandbox.name,
      sandboxWorkDir,
      repoSkills,
    });
    return null;
  })),
});
