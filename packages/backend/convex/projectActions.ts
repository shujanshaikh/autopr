"use node";

import { SANDBOX_HOME, Sandboxes } from "@autopr/agent/sandbox";
import { v } from "convex/values";
import { Clock, Effect } from "effect";

import { internal } from "./_generated/api";
import { action } from "./_generated/server";
import { currentUserId, runMutation, runQuery } from "./lib/action";
import { reportAs, ClientError } from "./lib/errors";
import { runNodeAction } from "./lib/nodeRuntime";
import { deleteSandbox } from "./lib/projectSandbox";
import { SandboxEnvironmentUpdates } from "./lib/sandboxEnvironmentUpdates";
import { AUTOPR_PROJECT_LABEL } from "./lib/sandboxIdentity";
import { type DesktopPreview, SandboxPreviews, type TerminalPreview } from "./lib/sandboxPreviews";
import { sandboxRuntimeStatusValidator, type SandboxRuntimeStatus } from "./lib/sandboxStatus";
import { type ThreadMachineProvision, threadMachineProvisionValidator, ThreadWorkspaces } from "./lib/threadWorkspaces";
import { isMissingSandbox } from "./lib/threadMachine";

interface SandboxRuntimeStatusResult {
  status: SandboxRuntimeStatus;
  rawState?: string;
  checkedAt: number;
}

const desktopSandbox = Effect.fnUntraced(function* (projectId: string, threadId: string, touch = false) {
  const authorId = yield* currentUserId;
  const args = { authorId, projectId, threadId };
  const project = touch
    ? yield* runMutation(internal.projects.touchSandboxForPreviewInternal, args)
    : yield* runQuery(internal.projects.getDesktopSandboxInternal, args);
  return { authorId, project };
});

const markSandboxStarted = (authorId: string, projectId: string, threadId: string) =>
  runMutation(internal.projects.updateSandboxRuntimeStatusInternal, {
    authorId,
    projectId,
    threadId,
    sandboxRuntimeStatus: "started",
  });

const forgetMissingMachine = Effect.fnUntraced(function* (authorId: string, args: { projectId: string; threadId: string }) {
  const { project, thread } = yield* runQuery(internal.threads.getWorktreeContextInternal, { authorId, ...args });
  if (!thread.sandboxId) return false;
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
});

export const provisionThreadMachine = action({
  args: { projectId: v.string(), threadId: v.string() },
  returns: threadMachineProvisionValidator,
  handler: (ctx, args): Promise<ThreadMachineProvision> => runNodeAction(ctx, Effect.gen(function* () {
    const authorId = yield* currentUserId;
    yield* forgetMissingMachine(authorId, args);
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
    return yield* forgetMissingMachine(yield* currentUserId, args);
  })),
});

export const getSandboxRuntimeStatus = action({
  args: {
    projectId: v.string(),
    threadId: v.string(),
  },
  returns: v.object({
    status: sandboxRuntimeStatusValidator,
    rawState: v.optional(v.string()),
    checkedAt: v.number(),
  }),
  handler: (ctx, args): Promise<SandboxRuntimeStatusResult> => runNodeAction(ctx, Effect.gen(function* () {
    const { authorId, project } = yield* desktopSandbox(args.projectId, args.threadId);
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

export const getDesktopPreview = action({
  args: {
    projectId: v.string(),
    threadId: v.string(),
    surface: v.optional(v.union(v.literal("desktop"), v.literal("browser"))),
  },
  returns: v.object({ url: v.string() }),
  handler: (ctx, args): Promise<DesktopPreview> => runNodeAction(ctx, Effect.gen(function* () {
    const { authorId, project } = yield* desktopSandbox(args.projectId, args.threadId, true);
    return yield* Effect.gen(function* () {
      const preview = yield* SandboxPreviews.use((previews) => previews.stream(project, args.surface ?? "desktop"));
      yield* markSandboxStarted(authorId, args.projectId, args.threadId);
      return preview;
    }).pipe(reportAs("SANDBOX_DESKTOP_FAILED"));
  })),
});

export const refreshDesktopActivity = action({
  args: {
    projectId: v.string(),
    threadId: v.string(),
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
    threadId: v.string(),
  },
  returns: v.object({ websocketUrl: v.string() }),
  handler: (ctx, args): Promise<TerminalPreview> => runNodeAction(ctx, Effect.gen(function* () {
    const authorId = yield* currentUserId;
    return yield* Effect.gen(function* () {
      const workDir = yield* ThreadWorkspaces.use((workspaces) =>
        workspaces.terminalDirectory({ authorId, projectId: args.projectId, threadId: args.threadId }));
      const { project } = yield* desktopSandbox(args.projectId, args.threadId, true);
      const preview = yield* SandboxPreviews.use((previews) => previews.terminal(project, workDir));
      yield* markSandboxStarted(authorId, args.projectId, args.threadId);
      return preview;
    }).pipe(reportAs("SANDBOX_TERMINAL_FAILED", { all: true }));
  })),
});

export const importSandboxEnvironmentVariables = action({
  args: {
    projectId: v.string(),
    threadId: v.optional(v.string()),
    entries: v.array(v.object({
      envName: v.string(),
      value: v.string(),
    })),
  },
  returns: v.object({ importedCount: v.number() }),
  handler: (ctx, args): Promise<{ importedCount: number }> => runNodeAction(ctx, Effect.gen(function* () {
    const authorId = yield* currentUserId;
    return yield* SandboxEnvironmentUpdates.use((environment) =>
      environment.import(authorId, { projectId: args.projectId, threadId: args.threadId }, args.entries));
  })),
});

export const installSandboxEnvironment = action({
  args: { projectId: v.string(), sandboxId: v.string() },
  returns: v.null(),
  handler: (ctx, args): Promise<null> => runNodeAction(ctx, Effect.gen(function* () {
    const authorId = yield* currentUserId;
    yield* runQuery(internal.projects.getSandboxEnvironmentInternal, { authorId, projectId: args.projectId });
    const sandbox = yield* Sandboxes.use((sandboxes) => sandboxes.inspect(args.sandboxId)).pipe(
      reportAs("SANDBOX_ENVIRONMENT_INSTALL_FAILED", { all: true }),
    );
    const sdk = yield* sandbox.attach.pipe(reportAs("SANDBOX_ENVIRONMENT_INSTALL_FAILED", { all: true }));
    if (sandbox.labels[AUTOPR_PROJECT_LABEL] !== args.projectId) {
      return yield* new ClientError({ code: "INVALID_SANDBOX_BINDING", message: "The sandbox belongs to a different project." });
    }
    yield* SandboxEnvironmentUpdates.use((environment) =>
      environment.sync(authorId, { projectId: args.projectId }, { sandbox, sdk, workDir: SANDBOX_HOME })).pipe(
      reportAs("SANDBOX_ENVIRONMENT_INSTALL_FAILED"),
    );
    return null;
  })),
});

export const removeSandboxEnvironmentVariable = action({
  args: {
    projectId: v.string(),
    threadId: v.optional(v.string()),
    envName: v.string(),
  },
  returns: v.null(),
  handler: (ctx, args): Promise<null> => runNodeAction(ctx, Effect.gen(function* () {
    const authorId = yield* currentUserId;
    return yield* SandboxEnvironmentUpdates.use((environment) =>
      environment.remove(authorId, { projectId: args.projectId, threadId: args.threadId }, args.envName));
  })),
});

export const revealSandboxEnvironmentVariable = action({
  args: { projectId: v.string(), envName: v.string() },
  returns: v.string(),
  handler: (ctx, args): Promise<string> => runNodeAction(ctx, Effect.gen(function* () {
    const authorId = yield* currentUserId;
    return yield* SandboxEnvironmentUpdates.use((environment) => environment.reveal(authorId, args.projectId, args.envName));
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
