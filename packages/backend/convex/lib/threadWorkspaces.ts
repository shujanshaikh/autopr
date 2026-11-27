"use node";

import { projectRepositoryPath, Sandboxes, shellQuote, type SandboxError, type SandboxSession } from "@autopr/agent/sandbox";
import { resolvedSandboxProvider } from "@autopr/config/sandbox-providers";
import { Clock, Context, Effect, Layer, Schema } from "effect";

import { internal } from "../_generated/api";
import type { Doc } from "../_generated/dataModel";
import { readySandboxId } from "../projects";
import { type ActionContext, runMutation, runQuery } from "./action";
import { ClientError, convexRule, type ConvexFailure, errorMessage, thrownMessage } from "./errors";
import { connectProjectSandbox, runGit, type ProjectSandbox, type SandboxCommandFailed } from "./projectSandbox";
import { sandboxCommandText } from "./sandboxCommandOutput";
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

/** The thread's worktree could not be set up as Git reports it. */
export class WorktreeSetupError extends Schema.TaggedError<WorktreeSetupError>()("WorktreeSetupError", {
  message: Schema.String,
}) {}

type ThreadKey = { authorId: string; projectId: string; threadId: string };

export type WorkspaceError = ClientError | ConvexFailure | SandboxError | SandboxCommandFailed | WorktreeSetupError;

/**
 * A thread's place in its project sandbox: its own Git worktree, or the
 * project's shared checkout. Every method resumes the sandbox.
 */
export class ThreadWorkspaces extends Context.Service<ThreadWorkspaces, {
  /** The thread's branch and checkout, provisioning its worktree first when it has one. */
  resolve(thread: ThreadKey): Effect.Effect<ThreadWorkspaceResult, WorkspaceError, ActionContext>;
  /** The directory a thread's terminal opens in. */
  terminalDirectory(thread: ThreadKey): Effect.Effect<string, WorkspaceError, ActionContext>;
  /** Removes a clean thread worktree. The feature branch stays: it can hold commits never pushed. */
  cleanup(thread: ThreadKey): Effect.Effect<{ removed: boolean; branchPreserved: true }, WorkspaceError, ActionContext>;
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

    /** Creates the worktree a reservation holds, or adopts one Git already has. */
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

        // Concurrent retries can race after both inspect the same state. Re-read
        // Git's authoritative worktree registry before deciding the retry failed.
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

    const provision = Effect.fnUntraced(function* (
      key: ThreadKey,
    ): Effect.fn.Return<ThreadWorktreeResult | ThreadWorktreeProvisioningResult, WorkspaceError, ActionContext> {
      const { project, thread } = yield* worktreeContext(key);
      if (!threadUsesWorktree(thread)) return yield* new ClientError({ code: "THREAD_WORKTREE_NOT_ENABLED" });

      yield* readySandbox(project);
      const ready = readyThreadWorktree(thread);
      if (ready) return ready;

      const repository = yield* repositoryPath(project);
      const baseBranch = resolveThreadBaseBranch(thread, project);
      if (!baseBranch) return yield* new ClientError({ code: "THREAD_BASE_BRANCH_UNKNOWN" });
      const featureBranch = thread.featureBranch ?? createThreadFeatureBranch(thread.title, thread.threadId);
      const expectedWorktreePath = createThreadWorktreePath(repository, project.repoName, thread.threadId);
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
        const { headSha, upstreamBranch } = yield* createWorktree({
          project, thread, repository, baseBranch, featureBranch, worktreePath,
        });
        const markedReady = yield* runMutation(internal.threads.markWorktreeReadyInternal, {
          authorId: key.authorId,
          threadId: key.threadId,
          attemptId,
          worktreePath,
          headSha,
          upstreamBranch,
        });
        if (!markedReady) {
          return yield* new WorktreeSetupError({ message: "A newer worktree provisioning attempt replaced this one." });
        }
        return { baseBranch, featureBranch, worktreePath, headSha, upstreamBranch };
      }).pipe(
        Effect.catch((error) => {
          const message = thrownMessage(error);
          return runMutation(internal.threads.markWorktreeFailedInternal, {
            authorId: key.authorId,
            threadId: key.threadId,
            attemptId,
            error: message,
          }).pipe(
            // The reservation expires on its own; report the provisioning failure instead.
            Effect.catch((markError) => Effect.logWarning("Failed to mark the thread worktree as failed", markError)),
            Effect.andThen(Effect.fail(new ClientError({ code: "THREAD_WORKTREE_PROVISION_FAILED", message }))),
          );
        }),
      );
    });

    /** Provisions the thread's worktree, or fails while another attempt is still provisioning it. */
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
        // A checkout thread works on whatever branch the shared checkout is on, so
        // it targets the repository default rather than the branch it started from.
        baseBranch: project.defaultBranch ?? thread.baseBranch ?? featureBranch,
        featureBranch,
        worktreePath: repository,
        headSha,
        upstreamBranch,
      } satisfies ThreadWorkspaceResult;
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
      const kept = { removed: false, branchPreserved: true } as const;

      if (!threadUsesWorktree(thread)) return kept;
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
      return { removed: true, branchPreserved: true } as const;
    });

    return ThreadWorkspaces.of({ resolve, terminalDirectory, cleanup });
  }));
}
