"use node";

import {
  E2B_ENV_MANIFEST,
  projectRepositoryPath,
  Sandboxes,
  shellQuote,
  type SandboxError,
  type SandboxSession,
} from "@autopr/agent/sandbox";
import { resolvedSandboxProvider } from "@autopr/config/sandbox-providers";
import { Clock, Context, Effect, Layer, Option, Schema } from "effect";

import { internal } from "../_generated/api";
import type { Doc } from "../_generated/dataModel";
import { readySandboxId } from "../projects";
import { type ActionContext, runAfter, runMutation, runQuery } from "./action";
import { ClientError, convexRule, type ConvexFailure, errorMessage, thrownMessage } from "./errors";
import {
  connectProjectSandbox,
  deleteThreadMachine,
  runGit,
  withBaseMachine,
  type ProjectSandbox,
  type SandboxCommandFailed,
} from "./projectSandbox";
import { sandboxCommandText } from "./sandboxCommandOutput";
import { autoprSandboxLabels } from "./sandboxIdentity";
import {
  BASE_MACHINE_LEASE_MS,
  SETUP_SNAPSHOT_CHECK_INTERVAL_MS,
  setupSnapshotBuilding,
  requireThreadMachineAvailable,
  THREAD_MACHINE_IDLE_DELETE_MINUTES,
  threadOwnsMachine,
  type ThreadSandboxSource,
  type ThreadMachineBinding,
  usableSetupSnapshot,
} from "./threadMachine";
import {
  assessWorktreeCleanup,
  createThreadFeatureBranch,
  createThreadWorktreePath,
  decideWorktreeProvision,
  parseGitWorktreeList,
  readyThreadWorktree,
  resolveThreadBaseBranch,
  resolveThreadWorkspaceMode,
  threadUsesWorktree,
  type ThreadWorkspaceMode,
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

interface ThreadWorktreeProvisioningResult {
  status: "provisioning";
  baseBranch: string;
  featureBranch: string;
  worktreePath: string;
}

export class WorktreeSetupError extends Schema.TaggedError<WorktreeSetupError>()("WorktreeSetupError", {
  message: Schema.String,
}) {}

type ThreadKey = { authorId: string; projectId: string; threadId: string };

export type WorkspaceError = ClientError | ConvexFailure | SandboxError | SandboxCommandFailed | WorktreeSetupError;

export function freshCheckoutCommand(repository: string, featureBranch: string, baseBranch: string) {
  const path = shellQuote(repository);
  return [
    `if [ -n "$(git -C ${path} status --porcelain)" ]; then rm -f "$(git -C ${path} rev-parse --absolute-git-dir)/autopr-setup.done"; fi`,
    `git -C ${path} reset -q --hard && git -C ${path} clean -fdq && git -C ${path} checkout -q -B ${shellQuote(featureBranch)} ${shellQuote(baseBranch)}`,
  ].join(" && ");
}

export class ThreadWorkspaces extends Context.Service<ThreadWorkspaces, {
  resolve(thread: ThreadKey): Effect.Effect<ThreadWorkspaceResult, WorkspaceError, ActionContext>;
  terminalDirectory(thread: ThreadKey): Effect.Effect<string, WorkspaceError, ActionContext>;
  cleanup(thread: ThreadKey): Effect.Effect<{ removed: boolean; branchPreserved: boolean }, WorkspaceError, ActionContext>;
}>()("@autopr/backend/ThreadWorkspaces") {
  static readonly layer: Layer.Layer<ThreadWorkspaces, never, Sandboxes> = Layer.effect(ThreadWorkspaces, Effect.gen(function* () {
    const sandboxes = yield* Sandboxes;
    const connect = (project: ProjectSandbox) =>
      connectProjectSandbox(project).pipe(Effect.provideService(Sandboxes, sandboxes));

    const worktreeContext = (thread: ThreadKey) => runQuery(internal.threads.getWorktreeContextInternal, thread);

    const readySandbox = (project: Doc<"projects">) =>
      convexRule((): ProjectSandbox => ({
        sandboxId: readySandboxId(project),
        sandboxProvider: resolvedSandboxProvider(project.sandboxProvider),
      }));

    const repositoryPath = (project: Doc<"projects">) =>
      Effect.try({ try: () => projectRepositoryPath(project), catch: (cause) => new WorktreeSetupError({ message: errorMessage(cause) }) });

    const readWorktreeState = Effect.fnUntraced(function* (
      session: SandboxSession,
      repository: string,
      featureBranch: string,
    ) {
      const quotedRepository = shellQuote(repository);
      yield* runGit(session, `git -C ${quotedRepository} worktree prune`);
      const list = sandboxCommandText(yield* runGit(session, `git -C ${quotedRepository} worktree list --porcelain`));
      const branchCheck = yield* runGit(
        session,
        `git -C ${quotedRepository} show-ref --verify --quiet ${shellQuote(`refs/heads/${featureBranch}`)}`,
        { allowFailure: true },
      );
      return { entries: parseGitWorktreeList(list), branchExists: branchCheck.exitCode === 0 };
    });

    const readUpstreamBranch = Effect.fnUntraced(function* (session: SandboxSession, quotedPath: string) {
      const upstream = yield* runGit(
        session,
        `git -C ${quotedPath} rev-parse --abbrev-ref --symbolic-full-name '@{upstream}'`,
        { allowFailure: true },
      );
      return upstream.exitCode === 0 ? sandboxCommandText(upstream) || undefined : undefined;
    });

    const createWorktree = Effect.fnUntraced(function* (options: {
      project: Doc<"projects">;
      thread: Doc<"threads">;
      repository: string;
      baseBranch: string;
      featureBranch: string;
      worktreePath: string;
    }) {
      const { thread, repository, baseBranch, featureBranch, worktreePath } = options;
      const session = yield* connect(yield* readySandbox(options.project));
      const decide = (state: { entries: ReturnType<typeof parseGitWorktreeList>; branchExists: boolean }) =>
        decideWorktreeProvision({ ...state, desiredPath: worktreePath, featureBranch });
      const decision = decide(yield* readWorktreeState(session, repository, featureBranch));

      if (decision.kind === "conflict") return yield* new WorktreeSetupError({ message: decision.message });

      if (decision.kind !== "ready") {
        const pathCheck = yield* runGit(session, `test -e ${shellQuote(worktreePath)}`, { allowFailure: true });
        if (pathCheck.exitCode === 0) {
          return yield* new WorktreeSetupError({
            message: `The thread worktree path already exists but is not registered with Git: ${worktreePath}`,
          });
        }

        yield* runGit(session, `mkdir -p ${shellQuote(worktreePath.slice(0, worktreePath.lastIndexOf("/")))}`);
        const quotedRepository = shellQuote(repository);
        const creationPoint = thread.githubPullRequestHeadSha ?? baseBranch;
        if (decision.kind === "create-branch-and-worktree" && thread.githubPullRequestHeadSha) {
          const objectCheck = yield* runGit(
            session,
            `git -C ${quotedRepository} cat-file -e ${shellQuote(`${thread.githubPullRequestHeadSha}^{commit}`)}`,
            { allowFailure: true },
          );
          if (objectCheck.exitCode !== 0) {
            return yield* new WorktreeSetupError({
              message: "The pull request commit is no longer available locally. Re-open the PR from GitHub to fetch it again.",
            });
          }
        }
        const addCommand = decision.kind === "create-from-existing-branch"
          ? `git -C ${quotedRepository} worktree add ${shellQuote(worktreePath)} ${shellQuote(featureBranch)}`
          : `git -C ${quotedRepository} worktree add -b ${shellQuote(featureBranch)} ${shellQuote(worktreePath)} ${shellQuote(creationPoint)}`;

        yield* runGit(session, addCommand).pipe(
          Effect.catch((error) => readWorktreeState(session, repository, featureBranch).pipe(
            Effect.flatMap((state) => decide(state).kind === "ready" ? Effect.void : Effect.fail(error)),
          )),
        );
      }

      const quotedWorktreePath = shellQuote(worktreePath);
      const headSha = sandboxCommandText(yield* runGit(session, `git -C ${quotedWorktreePath} rev-parse HEAD`));
      const upstreamBranch = yield* readUpstreamBranch(session, quotedWorktreePath);
      return { headSha, upstreamBranch };
    });

    const requestSetupSnapshot = Effect.fnUntraced(function* (key: ThreadKey, project: Doc<"projects">, delayMs: number) {
      const now = yield* Clock.currentTimeMillis;
      const due = !project.setupSnapshotCheckedAt || now - project.setupSnapshotCheckedAt > SETUP_SNAPSHOT_CHECK_INTERVAL_MS;
      if (due && !setupSnapshotBuilding(project, now)) {
        yield* runAfter(delayMs, internal.threadMachineActions.buildSetupSnapshot, { authorId: key.authorId, projectId: key.projectId });
      }
    });

    const bootMachine = Effect.fnUntraced(function* (key: ThreadKey, project: Doc<"projects">) {
      const provider = resolvedSandboxProvider(project.sandboxProvider);
      const baseSandboxId = readySandboxId(project);
      const options = {
        provider,
        labels: autoprSandboxLabels(project.projectId),
        autoDeleteMinutes: THREAD_MACHINE_IDLE_DELETE_MINUTES,
        inheritEnvFrom: baseSandboxId,
      };
      const snapshot = usableSetupSnapshot(project);
      const unavailable = (source: ThreadSandboxSource) => (error: SandboxError) =>
        Effect.logWarning(`Could not create a thread machine from the project ${source}`, error);
      if (snapshot) {
        const booted = yield* sandboxes.create({ ...options, snapshot: snapshot.snapshotId }).pipe(
          Effect.catch((error) => Effect.as(unavailable("snapshot")(error), undefined)),
        );
        if (booted) return { handle: booted, source: "snapshot" as const };
      }
      if (provider === "e2b") return undefined;
      const forked = yield* withBaseMachine(key, Effect.suspend(() => sandboxes.fork({ provider, sandboxId: baseSandboxId }, options)).pipe(
        Effect.catch((error) => Effect.as(unavailable("fork")(error), Option.none())),
      ));
      return Option.isSome(forked) ? { handle: forked.value, source: "fork" as const } : undefined;
    });

    const bootAndRecordMachine = Effect.fnUntraced(function* (options: {
      key: ThreadKey;
      project: Doc<"projects">;
      thread: Doc<"threads">;
      attemptId: string;
      repository: string;
    }) {
      const { key, project, thread, attemptId, repository } = options;
      if (thread.sandboxId && thread.sandboxSource && thread.sandboxSync) {
        return {
          sandboxId: thread.sandboxId,
          sandboxProvider: resolvedSandboxProvider(thread.sandboxProvider ?? project.sandboxProvider),
          sandboxSource: thread.sandboxSource,
          sandboxSync: thread.sandboxSync,
        } satisfies ThreadMachineBinding;
      }

      const recreating = threadOwnsMachine(thread);
      const booted = yield* bootMachine(key, project);
      if (!booted) {
        if (!recreating) return undefined;
        return yield* new WorktreeSetupError({ message: "Could not create a new machine for this thread." });
      }
      const machine = {
        sandboxId: booted.handle.id,
        sandboxProvider: booted.handle.provider,
        sandboxSource: booted.source,
        sandboxSync: recreating ? "restore" : "base",
      } satisfies ThreadMachineBinding;

      const record = runMutation(internal.threads.recordWorktreeMachineInternal, {
        authorId: key.authorId, threadId: key.threadId, attemptId, worktreePath: repository, machine,
      }).pipe(Effect.flatMap((recorded) => recorded
        ? Effect.void
        : Effect.fail(new WorktreeSetupError({ message: "A newer worktree provisioning attempt replaced this one." }))));
      yield* record.pipe(Effect.tapError(() => deleteThreadMachine({
        ...key, ...machine, repoFullName: project.repoFullName,
      }).pipe(Effect.provideService(Sandboxes, sandboxes), Effect.ignore)));

      yield* runMutation(internal.sandboxCosts.upsertWhenSandboxReadyInternal, {
        ...key,
        sandboxId: machine.sandboxId,
        sandboxProvider: machine.sandboxProvider,
        sandboxName: booted.handle.name,
        repoFullName: project.repoFullName,
        sandboxCreatedAt: yield* Clock.currentTimeMillis,
      }).pipe(Effect.catch((error) => Effect.logWarning("Could not start cost tracking for the thread machine", error)));

      return machine;
    });

    const prepareMachine = Effect.fnUntraced(function* (options: {
      machine: ThreadMachineBinding;
      project: Doc<"projects">;
      repository: string;
      baseBranch: string;
      featureBranch: string;
    }) {
      const { machine, project, repository, baseBranch, featureBranch } = options;
      const session = yield* connect(machine);
      if (machine.sandboxProvider === "e2b") {
        const manifest = Object.fromEntries((project.sandboxSecrets ?? []).map((secret) => [secret.envName, secret.secretName]));
        yield* session.sandbox.nativeShell.writeFile(E2B_ENV_MANIFEST, JSON.stringify(manifest));
      }
      const path = shellQuote(repository);
      yield* runGit(session, freshCheckoutCommand(repository, featureBranch, baseBranch));
      return {
        worktreePath: repository,
        headSha: sandboxCommandText(yield* runGit(session, `git -C ${path} rev-parse HEAD`)),
        upstreamBranch: undefined,
      };
    });

    const provision = Effect.fnUntraced(function* (
      key: ThreadKey,
    ): Effect.fn.Return<ThreadWorktreeResult | ThreadWorktreeProvisioningResult, WorkspaceError, ActionContext> {
      const { project, thread } = yield* worktreeContext(key);
      yield* convexRule(() => requireThreadMachineAvailable(thread));
      if (!threadUsesWorktree(thread)) return yield* new ClientError({ code: "THREAD_WORKTREE_NOT_ENABLED" });

      yield* readySandbox(project);
      const ready = readyThreadWorktree(thread);
      if (ready) return ready;

      const repository = yield* repositoryPath(project);
      const baseBranch = resolveThreadBaseBranch(thread, project);
      if (!baseBranch) return yield* new ClientError({ code: "THREAD_BASE_BRANCH_UNKNOWN" });
      const featureBranch = thread.featureBranch ?? createThreadFeatureBranch(thread.title, thread.threadId);
      const sharedWorktreePath = createThreadWorktreePath(repository, project.repoName, thread.threadId);
      const expectedWorktreePath = threadOwnsMachine(thread) ? repository : sharedWorktreePath;
      const worktreePath = thread.worktreePath ?? expectedWorktreePath;
      if (worktreePath !== expectedWorktreePath) return yield* new ClientError({ code: "THREAD_WORKTREE_PATH_UNSAFE" });

      const attemptId = `worktree:${(yield* Clock.currentTimeMillis).toString(36)}:${crypto.randomUUID()}`;
      const reservation = yield* runMutation(internal.threads.reserveWorktreeInternal, {
        authorId: key.authorId,
        threadId: key.threadId,
        baseBranch,
        featureBranch,
        worktreePath,
        attemptId,
      });
      if (!reservation.acquired) return { status: "provisioning", baseBranch, featureBranch, worktreePath };

      return yield* Effect.gen(function* () {
        const canUseMachine = threadOwnsMachine(thread)
          || (thread.worktreeStatus !== undefined && !thread.headSha && !thread.githubPullRequestHeadSha);
        const machine = canUseMachine
          ? yield* bootAndRecordMachine({ key, project, thread, attemptId, repository })
          : undefined;
        const isolated = machine
          ? yield* prepareMachine({ machine, project, repository, baseBranch, featureBranch }).pipe(
            Effect.catch((error) => {
              if (machine.sandboxSync === "restore") return Effect.fail(error);
              return Effect.gen(function* () {
                yield* deleteThreadMachine({ ...key, ...machine, repoFullName: project.repoFullName }).pipe(
                  Effect.provideService(Sandboxes, sandboxes),
                );
                const cleared = yield* runMutation(internal.threads.clearFailedWorktreeMachineInternal, {
                  authorId: key.authorId, threadId: key.threadId, attemptId, worktreePath: sharedWorktreePath, sandboxId: machine.sandboxId,
                });
                if (!cleared) return yield* error;
                yield* Effect.logWarning("Could not prepare the thread machine; using a worktree on the project machine", error);
                return undefined;
              });
            }),
          )
          : undefined;
        const prepared = isolated ?? {
          worktreePath: sharedWorktreePath,
          ...yield* withBaseMachine(key, createWorktree({ project, thread, repository, baseBranch, featureBranch, worktreePath: sharedWorktreePath })),
        };
        const ready = yield* runMutation(internal.threads.markWorktreeReadyInternal, {
          authorId: key.authorId,
          threadId: key.threadId,
          attemptId,
          worktreePath: prepared.worktreePath,
          headSha: prepared.headSha,
          upstreamBranch: prepared.upstreamBranch,
        });
        if (!ready) return yield* new WorktreeSetupError({ message: "A newer worktree provisioning attempt replaced this one." });
        if (canUseMachine) {
          yield* requestSetupSnapshot(key, project, isolated ? 0 : BASE_MACHINE_LEASE_MS).pipe(
            Effect.catch((error) => Effect.logWarning("Could not schedule the project setup snapshot", error)),
          );
        }
        return { baseBranch, featureBranch, worktreePath: prepared.worktreePath, headSha: prepared.headSha, upstreamBranch: prepared.upstreamBranch };
      }).pipe(
        Effect.catch((error) => {
          const message = thrownMessage(error);
          return runMutation(internal.threads.markWorktreeFailedInternal, {
            authorId: key.authorId,
            threadId: key.threadId,
            attemptId,
            error: message,
          }).pipe(
            Effect.catch((markError) => Effect.logWarning("Failed to mark the thread worktree as failed", markError)),
            Effect.andThen(Effect.fail(new ClientError({ code: "THREAD_WORKTREE_PROVISION_FAILED", message }))),
          );
        }),
      );
    });

    const requireProvisioned = Effect.fnUntraced(function* (key: ThreadKey) {
      const provisioned = yield* provision(key);
      if ("status" in provisioned) {
        return yield* new ClientError({
          code: "THREAD_WORKTREE_PROVISIONING",
          message: "The thread workspace is still being prepared. Try again shortly.",
        });
      }
      return provisioned;
    });

    const resolve = Effect.fn("ThreadWorkspaces.resolve")(function* (key: ThreadKey) {
      const { project, thread } = yield* worktreeContext(key);
      const workspaceMode = resolveThreadWorkspaceMode(thread);
      if (workspaceMode === "worktree") {
        return { workspaceMode, ...yield* requireProvisioned(key) } satisfies ThreadWorkspaceResult;
      }

      return yield* withBaseMachine(key, Effect.gen(function* () {
        const target = yield* readySandbox(project);
        const repository = yield* repositoryPath(project);
        const session = yield* connect(target);
        const quotedRepository = shellQuote(repository);
        const featureBranch = sandboxCommandText(yield* runGit(session, `git -C ${quotedRepository} branch --show-current`));
        if (!featureBranch) {
          return yield* new ClientError({
            code: "PROJECT_CHECKOUT_DETACHED",
            message: "The project checkout is detached. Check out a branch before running this thread.",
          });
        }
        const headSha = sandboxCommandText(yield* runGit(session, `git -C ${quotedRepository} rev-parse HEAD`));
        const upstreamBranch = yield* readUpstreamBranch(session, quotedRepository);

        return {
          workspaceMode,
          baseBranch: project.defaultBranch ?? thread.baseBranch ?? featureBranch,
          featureBranch,
          worktreePath: repository,
          headSha,
          upstreamBranch,
        } satisfies ThreadWorkspaceResult;
      }));
    });

    const terminalDirectory = Effect.fn("ThreadWorkspaces.terminalDirectory")(function* (key: ThreadKey) {
      const { project, thread } = yield* worktreeContext(key);
      if (!threadUsesWorktree(thread)) return yield* repositoryPath(project);
      return (yield* requireProvisioned(key)).worktreePath;
    });

    const cleanup = Effect.fn("ThreadWorkspaces.cleanup")(function* (key: ThreadKey) {
      const { project, thread } = yield* worktreeContext(key);
      const markCleaned = runMutation(internal.threads.markWorktreeCleanedInternal, {
        authorId: key.authorId,
        threadId: key.threadId,
      });
      const kept = { removed: false, branchPreserved: true };

      if (!threadUsesWorktree(thread)) return kept;
      if (threadOwnsMachine(thread)) {
        if (thread.sandboxId) {
          const target = {
            sandboxId: thread.sandboxId,
            sandboxProvider: resolvedSandboxProvider(thread.sandboxProvider ?? project.sandboxProvider),
          };
          const active = yield* runMutation(internal.threads.touchThreadMachineInternal, { threadId: key.threadId, sandboxId: target.sandboxId });
          if (!active) return yield* new ClientError({ code: "THREAD_MACHINE_UNAVAILABLE", message: "The thread machine changed. Try again." });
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
          yield* deleteThreadMachine({
            authorId: key.authorId,
            projectId: key.projectId,
            sandboxId: target.sandboxId,
            sandboxProvider: target.sandboxProvider,
            repoFullName: project.repoFullName,
          }).pipe(Effect.provideService(Sandboxes, sandboxes));
        }
        yield* markCleaned;
        return { removed: true, branchPreserved: false };
      }
      if (!thread.worktreePath || !project.sandboxId) {
        yield* markCleaned;
        return kept;
      }

      const session = yield* connect({
        sandboxId: project.sandboxId,
        sandboxProvider: resolvedSandboxProvider(project.sandboxProvider),
      });
      const repository = yield* repositoryPath(project);
      if (thread.worktreePath !== createThreadWorktreePath(repository, project.repoName, thread.threadId)) {
        return yield* new ClientError({ code: "THREAD_WORKTREE_PATH_UNSAFE" });
      }
      const state = yield* readWorktreeState(session, repository, thread.featureBranch ?? "");
      if (!state.entries.some((entry) => entry.path === thread.worktreePath)) {
        yield* markCleaned;
        return kept;
      }

      const status = sandboxCommandText(
        yield* runGit(session, `git -C ${shellQuote(thread.worktreePath)} status --porcelain`),
      );
      const assessment = assessWorktreeCleanup(status);
      if (!assessment.canRemoveWorktree) {
        return yield* new ClientError({ code: "THREAD_WORKTREE_DIRTY", message: assessment.reason });
      }

      yield* runGit(session, `git -C ${shellQuote(repository)} worktree remove ${shellQuote(thread.worktreePath)}`);
      yield* markCleaned;
      return { removed: true, branchPreserved: true };
    });

    return ThreadWorkspaces.of({ resolve, terminalDirectory, cleanup });
  }));
}
