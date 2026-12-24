import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";

import { shellQuote } from "@autopr/agent/sandbox";
import { phasesForGitWorkflowAction, type GitWorkflowAction, type GitWorkflowPhase } from "@autopr/backend/convex/lib/gitWorkflow";
import {
  createThreadFeatureBranch,
  DEFAULT_THREAD_TITLE,
  isTemporaryThreadFeatureBranch,
  resolveAvailableThreadFeatureBranch,
} from "@autopr/backend/convex/lib/threadWorktree";
import { emptyThreadGitStatus, readThreadDiff, readThreadGitStatus } from "@autopr/runner/git-status";
import { generateCommitMessage, generatePullRequestContent } from "@autopr/runner/git-text";
import {
  commitStagedChanges,
  openInspectedSandboxRepo,
  prepareCommit,
  pullBranch,
  pushBranchIfNeeded,
  readPullRequestContext,
  type SandboxRepo,
} from "@autopr/runner/repo";
import { turnSnapshotRefPrefix, type ThreadDiffScope } from "@autopr/shared/thread-diff";
import { WORKSPACE_ARTIFACTS_DIR } from "@autopr/shared/workspace-artifacts";
import { Clock, Context, Effect, Layer, Schema, Semaphore } from "effect";

import { Accounts } from "./accounts";
import { Computer } from "./computer";
import { sameFolder } from "./folders";
import { Models } from "./models";
import type { Operation, Project, PullRequest, Thread } from "./records";
import { Store } from "./store";

export class GitProblem extends Schema.TaggedError<GitProblem>()("GitProblem", { message: Schema.String }) {}

export type GitRequest = {
  readonly operationId: string;
  readonly action: GitWorkflowAction | "pull";
  readonly commitMessage?: string | undefined;
};

const REMOTE_CHECK_EVERY_MS = 60_000;
const PULL_REQUEST_CHECK_EVERY_MS = 60_000;
const GITHUB_REMOTE = /github\.com[/:]([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/;

const GhPullRequest = Schema.fromJsonString(Schema.Struct({
  number: Schema.Finite,
  title: Schema.String,
  url: Schema.String,
  state: Schema.String,
  isDraft: Schema.Boolean,
}));

const STATES: Record<string, PullRequest["state"]> = { OPEN: "open", CLOSED: "closed", MERGED: "merged" };

const lines = (output: string) => output.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);

const firstLine = (output: string) => lines(output)[0];

const answer = (repo: SandboxRepo, args: string) =>
  Effect.map(repo.git(args, { allowFailure: true }), (result) => result.exitCode === 0 ? firstLine(result.stdout) : undefined);

const currentBranch = (repo: SandboxRepo) => answer(repo, "symbolic-ref --quiet --short HEAD");

const originUrl = (repo: SandboxRepo) => answer(repo, "remote get-url origin");

const githubRepository = (url: string | undefined) => url ? GITHUB_REMOTE.exec(url)?.[1] : undefined;

const branches = Effect.fnUntraced(function* (repo: SandboxRepo) {
  const listed = yield* repo.git("for-each-ref --sort=-committerdate --format='%(refname)' refs/heads refs/remotes/origin", { allowFailure: true });
  const refs = lines(listed.stdout);
  const local = refs.flatMap((ref) => ref.startsWith("refs/heads/") ? [ref.slice("refs/heads/".length)] : []);
  const remote = refs.flatMap((ref) => ref.startsWith("refs/remotes/origin/") ? [ref.slice("refs/remotes/origin/".length)] : [])
    .filter((name) => name !== "HEAD");
  return { local, remote, names: [...new Set([...local, ...remote])] };
});

const defaultBranch = Effect.fnUntraced(function* (repo: SandboxRepo) {
  const head = yield* answer(repo, "symbolic-ref --quiet --short refs/remotes/origin/HEAD");
  if (head) return head.replace(/^origin\//, "");
  const { names } = yield* branches(repo);
  const current = yield* currentBranch(repo);
  return ["main", "master"].find((name) => names.includes(name)) ?? current ?? "main";
});

const makeGit = Effect.fnUntraced(function* (worktreesDir: string) {
  const computer = yield* Computer;
  const store = yield* Store;
  const models = yield* Models;
  const accounts = yield* Accounts;
  const locks = new Map<string, Semaphore.Semaphore>();
  const checkedRemotes = new Map<string, number>();
  const pullRequests = new Map<string, { readonly at: number; readonly found: PullRequest | undefined }>();

  const locked = (path: string) => {
    const lock = locks.get(path) ?? Semaphore.makeUnsafe(1);
    locks.set(path, lock);
    return lock.withPermits(1);
  };

  const repoAt = Effect.fnUntraced(function* (id: string, path: string, background = false) {
    const { sandbox } = yield* computer.open(id, path, background);
    return yield* openInspectedSandboxRepo(sandbox, path);
  });

  const inspectFolder = Effect.fn("inspectFolder")(function* (picked: string) {
    const path = yield* Effect.tryPromise({
      try: async () => {
        const real = await realpath(resolve(picked));
        if (!(await stat(real)).isDirectory()) throw new Error("not a folder");
        return real;
      },
      catch: () => new GitProblem({ message: "Autopr could not open that folder." }),
    });
    const repo = yield* repoAt("folders", path);
    const inside = yield* answer(repo, "rev-parse --show-toplevel");
    const root = inside ? resolve(inside) : undefined;
    if (!root || (sameFolder(root, homedir()) && !sameFolder(path, root))) return { path, name: basename(path) || path, git: false as const };
    const top = yield* repoAt("folders", root);
    const repository = githubRepository(yield* originUrl(top));
    return {
      path: root,
      name: basename(root) || root,
      git: true as const,
      ...(repository ? { repository } : {}),
      defaultBranch: yield* defaultBranch(top),
    };
  });

  const listBranches = Effect.fn("listBranches")(function* (project: Project) {
    if (!project.git) return { branches: [], current: undefined };
    const repo = yield* repoAt("folders", project.path);
    const [{ names }, current] = yield* Effect.all([branches(repo), currentBranch(repo)], { concurrency: "unbounded" });
    return { branches: names.map((name) => ({ name })), current };
  });

  const startingPoint = Effect.fnUntraced(function* (repo: SandboxRepo, base: string) {
    for (const ref of [`refs/heads/${base}`, `refs/remotes/origin/${base}`]) {
      if (yield* answer(repo, `rev-parse --quiet --verify ${shellQuote(`${ref}^{commit}`)}`)) return ref;
    }
    return yield* new GitProblem({ message: `The branch ${base} has no commit to start from.` });
  });

  const addWorktree = Effect.fn("addWorktree")(function* (project: Project, threadId: string, from: string) {
    const repo = yield* repoAt("folders", project.path);
    const start = from.startsWith("refs/") || /^[0-9a-f]{40,64}$/.test(from) ? from : yield* startingPoint(repo, from);
    const { names } = yield* branches(repo);
    const branch = resolveAvailableThreadFeatureBranch(createThreadFeatureBranch(DEFAULT_THREAD_TITLE, threadId), names);
    const path = join(worktreesDir, basename(project.path), threadId.slice(-10));
    yield* repo.git(`worktree add --no-track -b ${shellQuote(branch)} ${shellQuote(path)} ${shellQuote(start)}`, {
      failureMessage: "Git could not create a worktree for this thread.",
    }).pipe(locked(project.path));
    return { path, branch };
  });

  const copyWork = Effect.fn("copyWork")(function* (source: string, target: string) {
    const from = yield* repoAt("folders", source);
    const saved = yield* from.run([
      "set -e",
      "dir=$(mktemp -d)",
      "trap 'rm -rf \"$dir\"' EXIT",
      "cp -p \"$(git rev-parse --git-path index)\" \"$dir/index\" 2>/dev/null || true",
      "GIT_INDEX_FILE=\"$dir/index\" git add -A",
      "GIT_INDEX_FILE=\"$dir/index\" git write-tree",
    ].join("\n"));
    const tree = firstLine(saved.stdout);
    if (saved.exitCode !== 0 || !tree) return yield* new GitProblem({ message: "Autopr could not copy this thread's changes." });
    yield* (yield* repoAt("folders", target)).git(`restore --source=${shellQuote(tree)} --worktree -- .`);
  });

  const removeWorktree = Effect.fn("removeWorktree")(function* (thread: Thread) {
    const project = yield* Effect.option(store.project(thread.projectId));
    if (project._tag === "None" || !project.value.git) return;
    const repo = yield* repoAt("folders", project.value.path);
    if (thread.worktree) {
      const there = yield* Effect.promise(() => stat(thread.worktree ?? "").then(() => true, () => false));
      if (there) {
        const inside = yield* repoAt("folders", thread.worktree);
        const { stdout } = yield* inside.git(`status --porcelain -- . ${shellQuote(`:(exclude)${WORKSPACE_ARTIFACTS_DIR}`)}`);
        if (stdout.trim()) {
          return yield* new GitProblem({ message: `This thread's worktree has uncommitted changes. Commit or discard them in ${thread.worktree}, then delete the thread.` });
        }
        yield* repo.git(`worktree remove --force ${shellQuote(thread.worktree)}`, { failureMessage: "Git could not remove this thread's worktree." });
      } else {
        yield* repo.git("worktree prune", { allowFailure: true });
      }
    }
    const snapshots = yield* repo.git(`for-each-ref --format='%(refname)' ${shellQuote(`${turnSnapshotRefPrefix(thread.threadId)}/`)}`, { allowFailure: true });
    for (const ref of lines(snapshots.stdout)) yield* repo.git(`update-ref -d ${shellQuote(ref)}`, { allowFailure: true });
  });

  const nameBranch = Effect.fn("nameBranch")(function* (threadId: string, wanted: string) {
    const { workDir, worktree } = yield* store.thread(threadId);
    if (!worktree) return;
    const repo = yield* repoAt("folders", workDir);
    yield* Effect.gen(function* () {
      const branch = yield* currentBranch(repo);
      if (!branch || !isTemporaryThreadFeatureBranch(branch, threadId)) return;
      if (yield* answer(repo, `config --get ${shellQuote(`branch.${branch}.remote`)}`)) return;
      const { names } = yield* branches(repo);
      const next = resolveAvailableThreadFeatureBranch(wanted, names.filter((name) => name !== branch));
      yield* repo.git(`branch -m -- ${shellQuote(branch)} ${shellQuote(next)}`);
      yield* store.changeThread(threadId, () => ({ featureBranch: next }));
    }).pipe(locked(workDir));
  });

  const findPullRequest = Effect.fnUntraced(function* (repo: SandboxRepo, thread: Thread, branch: string) {
    const known = pullRequests.get(`${thread.threadId}:${branch}`);
    const now = yield* Clock.currentTimeMillis;
    if (known && now - known.at < PULL_REQUEST_CHECK_EVERY_MS) return known.found;
    const viewed = yield* repo.run(`gh pr view ${shellQuote(branch)} --json number,title,url,state,isDraft`);
    const found = viewed.exitCode === 0
      ? yield* Schema.decodeUnknownEffect(GhPullRequest)(viewed.stdout).pipe(
          Effect.map(({ number, title, url, state, isDraft }): PullRequest => ({ number, title, url, state: STATES[state] ?? "unknown", draft: isDraft })),
          Effect.orElseSucceed(() => undefined),
        )
      : undefined;
    pullRequests.set(`${thread.threadId}:${branch}`, { at: now, found });
    return found;
  });

  const status = Effect.fn("localGitStatus")(function* (threadId: string) {
    const thread = yield* store.thread(threadId);
    const project = yield* store.project(thread.projectId);
    const now = yield* Clock.currentTimeMillis;
    const baseBranch = thread.baseBranch ?? project.defaultBranch ?? "main";
    if (!project.git) return emptyThreadGitStatus(baseBranch, now);
    const repo = yield* repoAt(threadId, thread.workDir, true);
    const branch = yield* currentBranch(repo);
    const refreshRemote = now - (checkedRemotes.get(project.path) ?? 0) > REMOTE_CHECK_EVERY_MS;
    if (refreshRemote) checkedRemotes.set(project.path, now);
    const onGithub = Boolean(githubRepository(yield* originUrl(repo)));
    const [found, pullRequest] = yield* Effect.all([
      readThreadGitStatus(repo, { baseBranch, refreshRemote }),
      onGithub && branch && branch !== baseBranch ? findPullRequest(repo, thread, branch) : Effect.succeed(undefined),
    ], { concurrency: "unbounded" });
    if (branch !== thread.featureBranch || pullRequest?.url !== thread.pullRequest?.url || pullRequest?.state !== thread.pullRequest?.state) {
      yield* store.changeThread(threadId, () => ({ featureBranch: branch, pullRequest }));
    }
    return { ...found, ...(pullRequest ? { pullRequest } : {}) };
  });

  const diff = Effect.fn("localDiff")(function* (threadId: string, scope: ThreadDiffScope, since: string | undefined) {
    const thread = yield* store.thread(threadId);
    const project = yield* store.project(thread.projectId);
    if (!project.git) return yield* new GitProblem({ message: "This folder is not a Git repository, so there are no changes to compare." });
    const repo = yield* repoAt(threadId, thread.workDir);
    const baseBranch = thread.baseBranch ?? project.defaultBranch ?? "main";
    return yield* readThreadDiff(repo, { baseBranch, threadId, scope, ...(since ? { since } : {}) });
  });

  const createPullRequest = Effect.fnUntraced(function* (repo: SandboxRepo, thread: Thread, baseBranch: string) {
    const branch = yield* currentBranch(repo);
    if (!branch || branch === baseBranch) {
      return yield* new GitProblem({ message: `Create a branch first. This thread works directly on ${baseBranch}.` });
    }
    const repository = githubRepository(yield* originUrl(repo));
    if (!repository) return yield* new GitProblem({ message: "Pull requests need a GitHub repository as origin." });
    const compare = `https://github.com/${repository}/compare/${encodeURIComponent(baseBranch)}...${encodeURIComponent(branch)}?expand=1`;
    if ((yield* repo.run("gh auth status --hostname github.com")).exitCode !== 0) {
      return yield* new GitProblem({ message: `Autopr opens pull requests with the GitHub CLI. Install gh and run "gh auth login", or open the pull request yourself: ${compare}` });
    }
    pullRequests.delete(`${thread.threadId}:${branch}`);
    const existing = yield* findPullRequest(repo, thread, branch);
    if (existing?.state === "open") return existing;
    const context = yield* readPullRequestContext(repo, { baseBranch });
    if (context.commitsAhead < 1) return yield* new GitProblem({ message: `This branch does not differ from ${baseBranch}.` });
    const { title, body } = yield* generatePullRequestContent({
      write: models.write,
      threadId: thread.threadId,
      conventions: accounts.conventions(),
      baseBranch,
      headBranch: branch,
      commitSummary: context.commitSummary,
      diffSummary: context.diffSummary,
      diffPatch: context.diffPatch,
      ...(context.template ? { template: context.template } : {}),
      baseSubjects: context.baseSubjects,
    });
    const args = `--head ${shellQuote(branch)} --base ${shellQuote(baseBranch)} --title ${shellQuote(title)} --body ${shellQuote(body)}`;
    const created = yield* repo.run(`gh pr create ${args}`);
    if (created.exitCode !== 0) return yield* new GitProblem({ message: repo.redact(created.output) || "GitHub did not create the pull request." });
    pullRequests.delete(`${thread.threadId}:${branch}`);
    const made = yield* findPullRequest(repo, thread, branch);
    return made ?? (yield* new GitProblem({ message: "The pull request was created, but GitHub did not return its details." }));
  });

  const perform = Effect.fnUntraced(function* (thread: Thread, project: Project, request: GitRequest, isCommitted: boolean) {
    const { threadId } = thread;
    const baseBranch = thread.baseBranch ?? project.defaultBranch ?? "main";
    const repo = yield* repoAt(threadId, thread.workDir);
    const note = (change: Partial<Operation>) => store.changeThread(threadId, ({ operation }) => ({
      operation: operation && { ...operation, ...change },
    }));
    if (request.action === "pull") {
      const branch = yield* currentBranch(repo);
      if (!branch) return yield* new GitProblem({ message: "Check out a branch before you update it." });
      const pulled = yield* pullBranch(repo, { branch });
      yield* note({ branch, commitSha: pulled.commitSha });
      return;
    }
    const phases: readonly GitWorkflowPhase[] = phasesForGitWorkflowAction(request.action);
    if (phases.includes("commit") && !isCommitted) {
      yield* note({ currentPhase: "validate" });
      const branch = yield* currentBranch(repo);
      if (!branch) return yield* new GitProblem({ message: "Check out a branch before you commit." });
      const prepared = yield* prepareCommit(repo, branch);
      if (prepared.branch !== branch) return yield* new GitProblem({ message: "The branch changed while Autopr was preparing the commit. Try again." });
      if (!prepared.hasChanges) return yield* new GitProblem({ message: "There are no changes to commit." });
      const commitMessage = request.commitMessage?.trim()
        || (yield* generateCommitMessage({ write: models.write, threadId, conventions: accounts.conventions(), ...prepared }));
      yield* note({ currentPhase: "commit", commitMessage });
      const committed = yield* commitStagedChanges(repo, { commitMessage });
      yield* note({ branch: committed.branch, commitSha: committed.commitSha });
    }
    if (phases.includes("push")) {
      yield* note({ currentPhase: "push" });
      const { commitSha } = yield* pushBranchIfNeeded(repo, {});
      yield* note({ commitSha });
    }
    if (phases.includes("pull_request")) {
      yield* note({ currentPhase: "pull_request" });
      const pullRequest = yield* createPullRequest(repo, thread, baseBranch);
      yield* note({ pullRequestNumber: pullRequest.number, pullRequestUrl: pullRequest.url });
      yield* store.changeThread(threadId, () => ({ pullRequest }));
    }
  });

  const act = Effect.fn("localGitAction")(function* (threadId: string, request: GitRequest) {
    const thread = yield* store.thread(threadId);
    const project = yield* store.project(thread.projectId);
    if (!project.git) return yield* new GitProblem({ message: "This folder is not a Git repository." });
    if (thread.run) return yield* new GitProblem({ message: "Wait for the agent to finish, then try again." });
    if (thread.operation?.status === "running") return yield* new GitProblem({ message: "Another Git operation is still running." });
    const failed = thread.operation?.operationId === request.operationId ? thread.operation : undefined;
    const operation: Operation = {
      ...(failed?.commitSha ? { commitSha: failed.commitSha } : {}),
      operationId: request.operationId,
      requestedAction: request.action,
      status: "running",
      commitMessage: request.commitMessage,
      branch: thread.featureBranch,
    };
    yield* store.changeThread(threadId, () => ({ operation }));
    const done = (change: Partial<Operation>) => Effect.flatMap(Clock.currentTimeMillis, (now) =>
      store.changeThread(threadId, (current) => ({
        operation: { ...(current.operation ?? operation), ...change },
        gitStatusInvalidatedAt: now,
      })));
    yield* perform(thread, project, request, failed?.commitSha !== undefined).pipe(
      locked(thread.workDir),
      Effect.tapError((error) => done({ status: "failed", failure: { message: error.message, retryable: true } })),
      Effect.onInterrupt(() => Effect.ignore(done({ status: "failed", failure: { message: "The operation was stopped.", retryable: true } }))),
    );
    const finished = (yield* done({ status: "succeeded" })).operation;
    return { status: "succeeded", url: finished?.pullRequestUrl, number: finished?.pullRequestNumber };
  });

  const currentBranchOf = (project: Project) =>
    project.git ? Effect.flatMap(repoAt("folders", project.path), currentBranch) : Effect.succeed(undefined);

  const headOf = Effect.fnUntraced(function* (workDir: string) {
    const head = yield* answer(yield* repoAt("folders", workDir), "rev-parse --verify --quiet HEAD");
    return head ?? (yield* new GitProblem({ message: "This repository has no commits yet." }));
  });

  return { inspectFolder, listBranches, addWorktree, copyWork, removeWorktree, nameBranch, status, diff, act, currentBranchOf, headOf };
});

export class Git extends Context.Service<Git, Effect.Success<ReturnType<typeof makeGit>>>()("@autopr/local/Git") {
  static readonly layer = (worktreesDir: string) => Layer.effect(Git, makeGit(worktreesDir));
}
