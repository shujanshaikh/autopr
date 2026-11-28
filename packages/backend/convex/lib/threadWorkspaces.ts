"use node";

import {
  projectRepositoryPath,
  SANDBOX_HOME,
  Sandboxes,
  shellQuote,
  type SandboxError,
} from "@autopr/agent/sandbox";
import { type Infer, v } from "convex/values";
import { Clock, Context, Effect, Layer, Schema } from "effect";

import { internal } from "../_generated/api";
import type { Doc } from "../_generated/dataModel";
import { readySandboxId } from "../projects";
import { type ActionContext, runMutation, runQuery } from "./action";
import { ClientError, convexRule, type ConvexFailure, errorMessage, thrownMessage } from "./errors";
import {
  connectProjectSandbox,
  deleteSandbox,
  runGit,
  type ProjectSandbox,
  type SandboxCommandFailed,
} from "./projectSandbox";
import { sandboxCommandText } from "./sandboxCommandOutput";
import { sandboxEnvironmentVersion } from "./sandboxEnvironment";
import { SandboxEnvironmentUpdates } from "./sandboxEnvironmentUpdates";
import { autoprSandboxLabels } from "./sandboxIdentity";
import { requireThreadMachineAvailable, threadOwnsMachine } from "./threadMachine";
import {
  assessWorktreeCleanup,
  createThreadFeatureBranch,
  readyThreadWorktree,
  resolveThreadBaseBranch,
  resolveThreadWorkspaceMode,
  type ThreadWorkspaceMode,
  workspaceModeValidator,
} from "./threadWorktree";

export interface ThreadWorktreeResult {
  baseBranch: string;
  featureBranch: string;
  worktreePath: string;
  headSha: string;
  upstreamBranch?: string;
}

export interface ThreadWorkspaceResult extends ThreadWorktreeResult {
  workspaceMode: ThreadWorkspaceMode;
}

export const threadWorkspaceValidator = v.object({
  workspaceMode: workspaceModeValidator,
  baseBranch: v.string(),
  featureBranch: v.string(),
  worktreePath: v.string(),
  headSha: v.string(),
  upstreamBranch: v.optional(v.string()),
});

export const threadMachineProvisionValidator = v.union(
  v.object({ status: v.literal("ready"), workspace: threadWorkspaceValidator }),
  v.object({ status: v.literal("provisioning") }),
  v.object({
    status: v.literal("claimed"),
    attemptId: v.string(),
    sandboxId: v.string(),
    worktreePath: v.string(),
    baseBranch: v.string(),
    featureBranch: v.string(),
  }),
);

export type ThreadMachineProvision = Infer<typeof threadMachineProvisionValidator>;

export class WorktreeSetupError extends Schema.TaggedError<WorktreeSetupError>()("WorktreeSetupError", {
  message: Schema.String,
}) {}

type ThreadKey = { authorId: string; projectId: string; threadId: string };

export type WorkspaceError = ClientError | ConvexFailure | SandboxError | SandboxCommandFailed | WorktreeSetupError;

const notReady = new ClientError({
  code: "THREAD_WORKSPACE_NOT_READY",
  message: "This thread's machine is not ready yet. Send a message to prepare it.",
});

export class ThreadWorkspaces extends Context.Service<ThreadWorkspaces, {
  provision(thread: ThreadKey): Effect.Effect<ThreadMachineProvision, WorkspaceError, ActionContext>;
  resolve(thread: ThreadKey): Effect.Effect<ThreadWorkspaceResult, WorkspaceError, ActionContext>;
  terminalDirectory(thread: ThreadKey): Effect.Effect<string, WorkspaceError, ActionContext>;
  cleanup(thread: ThreadKey): Effect.Effect<{ removed: boolean; branchPreserved: boolean }, WorkspaceError, ActionContext>;
}>()("@autopr/backend/ThreadWorkspaces") {
  static readonly layer: Layer.Layer<ThreadWorkspaces, never, Sandboxes | SandboxEnvironmentUpdates> =
    Layer.effect(ThreadWorkspaces, Effect.gen(function* () {
    const sandboxes = yield* Sandboxes;
    const environment = yield* SandboxEnvironmentUpdates;
    const connect = (project: ProjectSandbox) =>
      connectProjectSandbox(project).pipe(Effect.provideService(Sandboxes, sandboxes));
    const deleteMachine = (machine: Parameters<typeof deleteSandbox>[0]) =>
      deleteSandbox(machine).pipe(Effect.provideService(Sandboxes, sandboxes));

    const worktreeContext = (thread: ThreadKey) => runQuery(internal.threads.getWorktreeContextInternal, thread);

    const repositoryPath = (project: Doc<"projects">) =>
      Effect.try({ try: () => projectRepositoryPath(project), catch: (cause) => new WorktreeSetupError({ message: errorMessage(cause) }) });

    const createMachine = Effect.fnUntraced(function* (key: ThreadKey, project: Doc<"projects">) {
      const create = (snapshot?: string) => sandboxes.create({ snapshot, labels: autoprSandboxLabels(project.projectId) });
      const snapshot = project.setupSnapshot;
      const handle = snapshot
        ? yield* create(snapshot.snapshotId).pipe(Effect.catch((error) =>
          Effect.logWarning("Could not boot the thread machine from the setup snapshot; booting a fresh one", error).pipe(
            Effect.andThen(create()),
          )))
        : yield* create();
      yield* runMutation(internal.sandboxCosts.upsertWhenSandboxReadyInternal, {
        ...key,
        sandboxId: handle.id,
        sandboxName: handle.name,
        repoFullName: project.repoFullName,
        sandboxCreatedAt: yield* Clock.currentTimeMillis,
      }).pipe(Effect.catch((error) => Effect.logWarning("Could not start cost tracking for the thread machine", error)));
      return { sandboxId: handle.id };
    });

    const syncEnvironment = (threadId: string, project: Doc<"projects">, machine: ProjectSandbox, current?: string) => {
      const version = sandboxEnvironmentVersion(project.sandboxEnvironmentVariables ?? []);
      const projectSandboxId = project.sandboxId;
      if (!projectSandboxId || (current ?? "") === version) return Effect.void;
      return Effect.gen(function* () {
        yield* environment.copy(projectSandboxId, { ...(yield* connect(machine)), workDir: SANDBOX_HOME });
        yield* runMutation(internal.threads.recordThreadMachineEnvironmentInternal, { threadId, sandboxId: machine.sandboxId, version });
      });
    };

    const provision = Effect.fn("ThreadWorkspaces.provision")(function* (key: ThreadKey) {
      const { project, thread } = yield* worktreeContext(key);
      yield* convexRule(() => requireThreadMachineAvailable(thread));
      if (!threadOwnsMachine(thread)) return yield* new ClientError({ code: "THREAD_WORKTREE_NOT_ENABLED" });
      const ready = readyThreadWorktree(thread);
      if (ready) {
        if (thread.sandboxId) {
          yield* syncEnvironment(key.threadId, project, { sandboxId: thread.sandboxId }, thread.sandboxEnvironmentVersion);
        }
        return { status: "ready", workspace: { workspaceMode: "worktree", ...ready } } satisfies ThreadMachineProvision;
      }

      yield* convexRule(() => readySandboxId(project));
      const worktreePath = yield* repositoryPath(project);
      const baseBranch = resolveThreadBaseBranch(thread, project);
      if (!baseBranch) return yield* new ClientError({ code: "THREAD_BASE_BRANCH_UNKNOWN" });
      const featureBranch = thread.featureBranch ?? createThreadFeatureBranch(thread.title, thread.threadId);

      const attemptId = `machine:${(yield* Clock.currentTimeMillis).toString(36)}:${crypto.randomUUID()}`;
      const reservation = yield* runMutation(internal.threads.reserveWorktreeInternal, {
        authorId: key.authorId,
        threadId: key.threadId,
        baseBranch,
        featureBranch,
        attemptId,
      });
      if (reservation.ready) {
        const latest = yield* worktreeContext(key);
        const current = readyThreadWorktree(latest.thread);
        if (current && latest.thread.sandboxId) {
          yield* syncEnvironment(key.threadId, latest.project, { sandboxId: latest.thread.sandboxId }, latest.thread.sandboxEnvironmentVersion);
          return { status: "ready", workspace: { workspaceMode: "worktree", ...current } } satisfies ThreadMachineProvision;
        }
      }
      if (!reservation.acquired) return { status: "provisioning" } satisfies ThreadMachineProvision;

      return yield* Effect.gen(function* () {
        const machine = reservation.sandboxId ? { sandboxId: reservation.sandboxId } : yield* createMachine(key, project);
        if (!reservation.sandboxId) {
          yield* runMutation(internal.threads.recordThreadMachineInternal, {
            authorId: key.authorId, threadId: key.threadId, attemptId, ...machine,
          }).pipe(
            Effect.flatMap((recorded) => recorded
              ? Effect.void
              : Effect.fail(new WorktreeSetupError({ message: "A newer provisioning attempt replaced this one." }))),
            Effect.tapError(() => deleteMachine({ ...key, ...machine, repoFullName: project.repoFullName }).pipe(Effect.ignore)),
          );
        }
        yield* syncEnvironment(key.threadId, project, machine, reservation.sandboxId && reservation.sandboxId === thread.sandboxId ? thread.sandboxEnvironmentVersion : undefined);
        return machine;
      }).pipe(
        Effect.map((machine): ThreadMachineProvision => ({ status: "claimed", attemptId, ...machine, worktreePath, baseBranch, featureBranch })),
        Effect.catch((error) => {
          const message = thrownMessage(error);
          return runMutation(internal.threads.markWorktreeFailedInternal, {
            authorId: key.authorId,
            threadId: key.threadId,
            attemptId,
            error: message,
          }).pipe(
            Effect.catch((markError) => Effect.logWarning("Failed to mark the thread machine as failed", markError)),
            Effect.andThen(Effect.fail(new ClientError({ code: "THREAD_WORKTREE_PROVISION_FAILED", message }))),
          );
        }),
      );
    });

    const resolve = Effect.fn("ThreadWorkspaces.resolve")(function* (key: ThreadKey) {
      const { project, thread } = yield* worktreeContext(key);
      const workspaceMode = resolveThreadWorkspaceMode(thread);
      if (workspaceMode === "worktree") {
        const ready = readyThreadWorktree(thread);
        if (!ready) return yield* notReady;
        return { workspaceMode, ...ready } satisfies ThreadWorkspaceResult;
      }

      const target = yield* convexRule((): ProjectSandbox => ({ sandboxId: readySandboxId(project) }));
      const repository = shellQuote(yield* repositoryPath(project));
      const session = yield* connect(target);
      const featureBranch = sandboxCommandText(yield* runGit(session, `git -C ${repository} branch --show-current`));
      if (!featureBranch) {
        return yield* new ClientError({
          code: "PROJECT_CHECKOUT_DETACHED",
          message: "The project checkout is detached. Check out a branch before running this thread.",
        });
      }
      const headSha = sandboxCommandText(yield* runGit(session, `git -C ${repository} rev-parse HEAD`));
      const upstream = yield* runGit(
        session,
        `git -C ${repository} rev-parse --abbrev-ref --symbolic-full-name '@{upstream}'`,
        { allowFailure: true },
      );
      return {
        workspaceMode,
        baseBranch: project.defaultBranch ?? thread.baseBranch ?? featureBranch,
        featureBranch,
        worktreePath: yield* repositoryPath(project),
        headSha,
        upstreamBranch: upstream.exitCode === 0 ? sandboxCommandText(upstream) || undefined : undefined,
      } satisfies ThreadWorkspaceResult;
    });

    const terminalDirectory = Effect.fn("ThreadWorkspaces.terminalDirectory")(function* (key: ThreadKey) {
      const { project, thread } = yield* worktreeContext(key);
      if (!threadOwnsMachine(thread)) return yield* repositoryPath(project);
      const ready = readyThreadWorktree(thread);
      if (!ready || !thread.sandboxId) return yield* notReady;
      yield* syncEnvironment(key.threadId, project, { sandboxId: thread.sandboxId }, thread.sandboxEnvironmentVersion);
      return ready.worktreePath;
    });

    const cleanup = Effect.fn("ThreadWorkspaces.cleanup")(function* (key: ThreadKey) {
      const { project, thread } = yield* worktreeContext(key);
      if (!threadOwnsMachine(thread)) return { removed: false, branchPreserved: true };
      const target = thread.sandboxId ? { sandboxId: thread.sandboxId } : undefined;
      const claim = { threadId: key.threadId, sandboxId: thread.sandboxId, attemptId: crypto.randomUUID() };
      if (!(yield* runMutation(internal.threads.claimThreadMachineDeletionInternal, { ...claim, worktreeStatus: thread.worktreeStatus }))) {
        return yield* new ClientError({ code: "THREAD_MACHINE_UNAVAILABLE", message: "The thread machine is busy. Try again shortly." });
      }
      const release = runMutation(internal.threads.releaseThreadMachineDeletionInternal, claim).pipe(Effect.ignore);
      if (target) {
        yield* Effect.gen(function* () {
          if (thread.worktreeStatus !== "ready") return;
          const repository = shellQuote(yield* repositoryPath(project));
          const workWouldBeLost = yield* Effect.gen(function* () {
            const session = yield* connect(target);
            const status = sandboxCommandText(yield* runGit(session, `git -C ${repository} status --porcelain`));
            if (!assessWorktreeCleanup(status).canRemoveWorktree) return true;
            const unpushed = yield* runGit(session, `git -C ${repository} rev-list --count HEAD --not --remotes`);
            return sandboxCommandText(unpushed) !== "0";
          }).pipe(Effect.catchReason("SandboxError", "SandboxNotFound", () => Effect.succeed(false)));
          if (workWouldBeLost) {
            return yield* new ClientError({
              code: "THREAD_WORKTREE_DIRTY",
              message: "This thread's machine has uncommitted or unpushed changes. Commit and push the work you want to keep, then delete the thread.",
            });
          }
        }).pipe(Effect.tapError(() => release));
        yield* deleteMachine({ ...key, ...target, repoFullName: project.repoFullName }).pipe(Effect.tapError(() => release));
      }
      yield* runMutation(internal.threads.markWorktreeCleanedInternal, { authorId: key.authorId, threadId: key.threadId });
      return { removed: true, branchPreserved: false };
    });

    return ThreadWorkspaces.of({ provision, resolve, terminalDirectory, cleanup });
  }));
}
