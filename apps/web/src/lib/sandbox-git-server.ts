import "@tanstack/react-start/server-only";

import { api } from "@autopr/backend/convex/_generated/api";
import type { Doc } from "@autopr/backend/convex/_generated/dataModel";
import {
  createSandbox,
  deleteSandbox,
  getSandboxWithoutStarting,
  sandboxDefaultWorkDir,
  sandboxRepositoryDirectoryName,
  sandboxRepositoryPath,
  SandboxRuntimeNotStartedError,
  shellQuote,
  type SandboxAdapter,
  type SandboxProvider,
  type SandboxRuntime,
} from "@autopr/agent/sandbox";
import {
  autoprSandboxLabels,
  autoprSandboxName,
} from "@autopr/backend/convex/lib/sandboxIdentity";
import {
  sandboxCommandOutput,
  sandboxCommandStdout,
} from "@autopr/backend/convex/lib/sandboxCommandOutput";
import {
  decideWorktreeProvision,
  parseGitRemoteHeadNames,
  parseGitWorktreeList,
  resolveAvailableThreadFeatureBranch,
} from "@autopr/backend/convex/lib/threadWorktree";

import { convexMutation } from "#/lib/convex-server";
import { redactGitDiagnostic } from "#/lib/git-diagnostics";

export class SandboxGitConflictError extends Error {
  constructor(message = "Could not switch branches because the sandbox has uncommitted changes.") {
    super(message);
    this.name = "SandboxGitConflictError";
  }
}

export class SandboxGitCommandError extends Error {
  readonly diagnostics?: string;

  constructor(message: string, diagnostics?: string) {
    super(message);
    this.name = "SandboxGitCommandError";
    this.diagnostics = diagnostics;
  }
}

export class SandboxNoChangesError extends Error {
  constructor(message = "There are no sandbox changes to push.") {
    super(message);
    this.name = "SandboxNoChangesError";
  }
}

const COMMAND_TIMEOUT_MS = 120_000;
const CONFLICT_OUTPUT = /local changes|would be overwritten|Please commit your changes|Your local changes|not possible to fast-forward|non-fast-forward/i;

type RunCommand = (
  command: string,
  options: { cwd: string; env?: Record<string, string>; timeoutMs: number },
) => Promise<{ exitCode: number; stdout?: string; stderr?: string }>;

export type GitResult = {
  exitCode: number;
  /** The authoritative stdout alias, for machine-readable values. */
  stdout: string;
  /** stdout and stderr together, for diagnostics and human-readable values. */
  output: string;
};

export type GitOptions = {
  cwd?: string;
  env?: Record<string, string>;
  /** Return a non-zero exit instead of throwing. */
  allowFailure?: boolean;
  /** Throw SandboxGitCommandError with this message and redacted diagnostics on failure. */
  failureMessage?: string;
};

/**
 * One Git checkout inside a sandbox. Open it once per request and pass it to
 * the operations below.
 */
export type SandboxRepo = ReturnType<typeof sandboxRepo>;

function sandboxRepo(path: string, runtime: SandboxRuntime, runCommand: RunCommand) {
  const secrets: string[] = [];
  const redact = (output: string) => redactGitDiagnostic(output, secrets);

  const run = async (command: string, options: Omit<GitOptions, "allowFailure" | "failureMessage"> = {}) => {
    const result = await runCommand(command, {
      cwd: options.cwd ?? path,
      env: options.env,
      timeoutMs: COMMAND_TIMEOUT_MS,
    });
    return {
      exitCode: result.exitCode,
      stdout: sandboxCommandStdout(result) ?? "",
      output: sandboxCommandOutput(result),
    } satisfies GitResult;
  };

  return {
    path,
    run,
    /** Runs `git <args>`; a failure throws a conflict, command, or plain error. */
    async git(args: string, options: GitOptions = {}): Promise<GitResult> {
      const result = await run(`git ${args}`, options);
      if (result.exitCode === 0 || options.allowFailure) return result;
      if (options.failureMessage) {
        throw new SandboxGitCommandError(options.failureMessage, redact(result.output));
      }
      if (CONFLICT_OUTPUT.test(result.output)) {
        throw new SandboxGitConflictError(
          /fast-forward/i.test(result.output)
            ? "The pull request branch has diverged. Resolve the merge conflicts or rebase manually before retrying."
            : undefined,
        );
      }
      throw new Error(redact(result.output) || "Sandbox Git command failed.");
    },
    /** Lends `operation` a Git environment that can authenticate to GitHub with `githubToken`. */
    withGitAuth<T>(githubToken: string | undefined, operation: (env: Record<string, string>) => Promise<T>) {
      if (githubToken) secrets.push(githubToken);
      return withEphemeralGitAuth(runtime, githubToken, operation);
    },
    redact,
  };
}

function adapterRepo(sandbox: SandboxAdapter, path: string) {
  return sandboxRepo(path, sandbox.runtime, async (command, options) => {
    const result = await sandbox.run(command, options);
    return { ...result, exitCode: result.exitCode ?? 124 };
  });
}

/** Opens a repository for changes, starting its sandbox when needed. */
export async function openSandboxRepo(options: {
  sandboxId: string;
  sandboxProvider: SandboxProvider;
  path: string;
}) {
  return adapterRepo(
    await createSandbox({ provider: options.sandboxProvider, sandboxId: options.sandboxId }),
    options.path,
  );
}

/**
 * Opens a repository for passive reads. These must not start a stopped
 * sandbox, so a stopped one throws SandboxRuntimeNotStartedError.
 */
export async function openStartedSandboxRepo(options: {
  sandboxId: string;
  sandboxProvider: SandboxProvider;
  path: string;
}) {
  const runtime = await getSandboxWithoutStarting(options.sandboxId, options.sandboxProvider);
  if (runtime.state && runtime.state !== "started" && runtime.state !== "running") {
    throw new SandboxRuntimeNotStartedError(runtime.state);
  }
  return sandboxRepo(options.path, runtime, async (command, { cwd, env, timeoutMs }) => {
    const result = await runtime.process.executeCommand(command, cwd, env, timeoutMs / 1_000);
    return { ...result, exitCode: typeof result.exitCode === "number" ? result.exitCode : 0 };
  });
}

/** The project's main checkout: its recorded path, or where createProjectSandbox cloned it. */
export function projectRepoPath(project: {
  sandboxWorkDir?: string;
  repoName: string;
  sandboxProvider: SandboxProvider;
}) {
  return project.sandboxWorkDir?.trim()
    || sandboxRepositoryPath(
      sandboxDefaultWorkDir(project.sandboxProvider),
      sandboxRepositoryDirectoryName({ repoName: project.repoName }),
    );
}

/**
 * Runs `operation` with a short-lived askpass helper for `githubToken`. The
 * token is never written to Git config or the Git process environment.
 */
export async function withEphemeralGitAuth<T>(
  sandbox: SandboxRuntime,
  githubToken: string | undefined,
  operation: (env: Record<string, string>) => Promise<T>,
): Promise<T> {
  const baseEnv = { GIT_TERMINAL_PROMPT: "0" };
  if (!githubToken) return operation(baseEnv);

  const authDirectory = `/tmp/autopr-git-auth-${crypto.randomUUID()}`;
  const credentialPath = `${authDirectory}/credential`;
  const askPassPath = `${authDirectory}/askpass`;
  const askPass = [
    "#!/bin/sh",
    "case \"$1\" in",
    "  *Username*) printf '%s\\n' 'x-access-token' ;;",
    `  *Password*) exec head -n 1 ${shellQuote(credentialPath)} ;;`,
    "  *) exit 1 ;;",
    "esac",
    "",
  ].join("\n");

  const created = await sandbox.process.executeCommand(
    `mkdir -m 700 ${shellQuote(authDirectory)}`,
    "/tmp",
    undefined,
    30,
  );
  if (typeof created.exitCode === "number" && created.exitCode !== 0) {
    throw new Error("Could not create temporary Git credentials.");
  }

  let operationError: unknown;
  let result: T | undefined;
  try {
    await Promise.all([
      sandbox.fs.uploadFile(Buffer.from(githubToken), credentialPath),
      sandbox.fs.uploadFile(Buffer.from(askPass), askPassPath),
    ]);
    const secured = await sandbox.process.executeCommand(
      `chmod 600 ${shellQuote(credentialPath)} && chmod 700 ${shellQuote(askPassPath)}`,
      "/tmp",
      undefined,
      30,
    );
    if (typeof secured.exitCode === "number" && secured.exitCode !== 0) {
      throw new Error("Could not secure temporary Git credentials.");
    }

    result = await operation({
      ...baseEnv,
      GIT_ASKPASS: askPassPath,
    });
  } catch (error) {
    operationError = error;
  }

  try {
    await sandbox.fs.deleteFile(authDirectory, true);
  } catch (cleanupError) {
    if (operationError !== undefined) {
      throw new AggregateError(
        [operationError, cleanupError],
        "Git operation and temporary credential cleanup both failed.",
      );
    }
    throw new Error("Could not remove temporary Git credentials.", { cause: cleanupError });
  }

  if (operationError !== undefined) throw operationError;
  return result as T;
}

export async function createProjectSandbox(options: {
  projectId: string;
  cloneUrl: string;
  githubToken: string;
  branch: string;
  repoName: string;
  sandboxProvider: SandboxProvider;
}) {
  const sandbox = await createSandbox({
    provider: options.sandboxProvider,
    cacheKey: options.projectId,
    name: autoprSandboxName(options.projectId),
    labels: autoprSandboxLabels(options.projectId),
  });
  const workDir = sandboxDefaultWorkDir(options.sandboxProvider);
  const repoPath = sandboxRepositoryPath(
    workDir,
    sandboxRepositoryDirectoryName({ repoName: options.repoName, repoUrl: options.cloneUrl }),
  );
  const repo = adapterRepo(sandbox, repoPath);

  try {
    await repo.withGitAuth(options.githubToken, (env) => repo.git(
      `clone --branch ${shellQuote(options.branch)} --single-branch -- ${shellQuote(options.cloneUrl)} ${shellQuote(repoPath)}`,
      { cwd: workDir, env, failureMessage: "Could not clone the selected repository." },
    ));
  } catch (error) {
    try {
      await deleteSandbox(sandbox.id, options.sandboxProvider);
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        `Sandbox ${sandbox.id} initialization failed and cleanup did not complete.`,
      );
    }
    throw error;
  }

  return {
    sandboxId: sandbox.id,
    sandboxName: sandbox.runtime.name,
    sandboxSnapshot: sandbox.runtime.snapshot,
    sandboxWorkDir: repoPath,
    sandboxProvider: options.sandboxProvider,
  };
}

async function currentBranch(repo: SandboxRepo) {
  return (await repo.git("branch --show-current")).output.trim();
}

async function headSha(repo: SandboxRepo) {
  return (await repo.git("rev-parse HEAD")).output.trim();
}

/** Picks `preferred`, or a suffixed variant when a local or remote branch already uses it. */
async function availableBranchName(
  repo: SandboxRepo,
  preferred: string,
  githubToken: string,
  failureMessage: string,
) {
  const local = (await repo.git("for-each-ref --format='%(refname:short)' refs/heads")).output
    .split(/\r?\n/)
    .map((branch) => branch.trim())
    .filter(Boolean);
  const remote = await repo.withGitAuth(githubToken, (env) => repo.git(
    `ls-remote --heads origin ${shellQuote(`refs/heads/${preferred}*`)}`,
    { env, failureMessage },
  ));
  return resolveAvailableThreadFeatureBranch(preferred, [...local, ...parseGitRemoteHeadNames(remote.stdout)]);
}

/**
 * Checks out `branch` in the project's main checkout, recording the switch on
 * the project. A failure restores the previous branch on the record and rethrows.
 */
export async function switchProjectBranch(options: {
  project: Doc<"projects"> & { sandboxId: string; sandboxProvider: SandboxProvider };
  branch: string;
  githubToken: string;
}) {
  const { project, branch } = options;
  const previousBranch = project.currentBranch ?? project.repoBranch ?? project.defaultBranch;
  await convexMutation(api.projects.markBranchSwitching, { projectId: project.projectId, repoBranch: branch });
  try {
    const repo = await openSandboxRepo({ ...project, path: projectRepoPath(project) });
    await repo.withGitAuth(options.githubToken, (env) => repo.git("fetch origin --prune", { env }));
    await repo.git(`checkout ${shellQuote(branch)}`);
    await repo.git(`merge --ff-only ${shellQuote(`origin/${branch}`)}`);
    await convexMutation(api.projects.markBranchSwitchReady, { projectId: project.projectId, repoBranch: branch });
  } catch (error) {
    await convexMutation(api.projects.markBranchSwitchFailed, {
      projectId: project.projectId,
      branchSwitchError: error instanceof Error ? error.message : "Could not switch branches.",
      previousBranch,
    });
    throw error;
  }
}

/**
 * Checks out a GitHub pull request's head into a thread worktree. `repo` is
 * the project's main checkout.
 */
export async function checkoutPullRequestWorktree(repo: SandboxRepo, options: {
  worktreePath: string;
  localBranch: string;
  pullRequestNumber: number;
  headCloneUrl: string;
  headBranch: string;
  expectedHeadSha: string;
  githubToken: string;
}): Promise<{ headSha: string; upstreamBranch: string }> {
  return repo.withGitAuth(options.githubToken, async (env) => {
    const git = (args: string, extra: { allowFailure?: boolean; cwd?: string } = {}) => repo.git(args, {
      ...extra,
      env,
      failureMessage: "Could not check out the pull request.",
    });

    await git("worktree prune");
    const [list, branchCheck] = await Promise.all([
      git("worktree list --porcelain"),
      git(`show-ref --verify --quiet ${shellQuote(`refs/heads/${options.localBranch}`)}`, { allowFailure: true }),
    ]);
    let decision = decideWorktreeProvision({
      entries: parseGitWorktreeList(list.output.trim()),
      desiredPath: options.worktreePath,
      featureBranch: options.localBranch,
      branchExists: branchCheck.exitCode === 0,
    });
    if (decision.kind === "conflict") {
      throw new SandboxGitConflictError(decision.message);
    }

    const remoteName = `autopr-pr-${options.pullRequestNumber}`;
    const remoteCheck = await git(`remote get-url ${shellQuote(remoteName)}`, { allowFailure: true });
    await git(
      remoteCheck.exitCode === 0
        ? `remote set-url ${shellQuote(remoteName)} ${shellQuote(options.headCloneUrl)}`
        : `remote add ${shellQuote(remoteName)} ${shellQuote(options.headCloneUrl)}`,
    );
    const remoteTrackingRef = `refs/remotes/${remoteName}/${options.headBranch}`;
    const fetchHead = `fetch --force ${shellQuote(remoteName)} ${shellQuote(`refs/heads/${options.headBranch}:${remoteTrackingRef}`)}`;

    if (decision.kind === "create-branch-and-worktree") {
      await git(fetchHead);
      const fetched = await git(`rev-parse ${shellQuote(remoteTrackingRef)}`);
      if (fetched.output.trim() !== options.expectedHeadSha) {
        throw new SandboxGitCommandError(
          "The pull request branch moved while it was being opened. Resolve the PR again and retry.",
        );
      }
      await git(`branch ${shellQuote(options.localBranch)} ${shellQuote(options.expectedHeadSha)}`);
      decision = { kind: "create-from-existing-branch", path: options.worktreePath };
    }

    if (decision.kind === "create-from-existing-branch") {
      const parent = options.worktreePath.slice(0, options.worktreePath.lastIndexOf("/"));
      const pathCheck = await repo.run(`test -e ${shellQuote(options.worktreePath)}`);
      if (pathCheck.exitCode === 0) {
        throw new SandboxGitConflictError(
          `The thread worktree path already exists outside Git: ${options.worktreePath}`,
        );
      }
      const mkdir = await repo.run(`mkdir -p ${shellQuote(parent)}`);
      if (mkdir.exitCode !== 0) {
        throw new SandboxGitCommandError("Could not create the thread worktree directory.");
      }
      await git(`worktree add ${shellQuote(options.worktreePath)} ${shellQuote(options.localBranch)}`);
    }

    // A retry may reuse a branch whose tracking ref was pruned. Refresh it before
    // restoring the upstream relationship, without resetting local work.
    await git(fetchHead);
    await git(
      `branch --set-upstream-to=${shellQuote(`${remoteName}/${options.headBranch}`)} ${shellQuote(options.localBranch)}`,
    );
    const head = (await git("rev-parse HEAD", { cwd: options.worktreePath })).output.trim();
    return { headSha: head, upstreamBranch: `${remoteName}/${options.headBranch}` };
  });
}

async function stageChanges(repo: SandboxRepo) {
  // Keep linked-worktree index and object writes inside the same Git CLI
  // process used for validation and commit. Daytona's high-level Git API can
  // stage a linked worktree into an index whose blob objects are not visible
  // to the later CLI commit, which surfaces as `invalid object 100644`.
  await repo.git("add --all -- .");
}

/** Stages every change and returns what a commit-message prompt needs. */
export async function prepareCommit(repo: SandboxRepo) {
  const status = (await repo.git("status --porcelain")).output.trim();
  if (!status) {
    throw new SandboxNoChangesError("There are no sandbox changes to commit.");
  }

  await stageChanges(repo);

  const branch = await currentBranch(repo);
  if (!branch) {
    throw new Error("The sandbox repository is not on a named branch.");
  }

  const stat = (await repo.git("diff --cached --stat")).output.trim();
  const patch = (await repo.git("diff --cached --no-ext-diff --unified=80")).output.trim();
  return { branch, status, diff: [stat, patch].filter(Boolean).join("\n") };
}

export async function renameBranch(repo: SandboxRepo, options: {
  expectedBranch: string;
  preferredBranch: string;
  githubToken: string;
  resolveCollisions?: boolean;
}) {
  const current = await currentBranch(repo);
  if (current !== options.expectedBranch) {
    throw new SandboxGitConflictError(
      `Expected thread branch ${options.expectedBranch}, found ${current || "detached HEAD"}.`,
    );
  }

  const branch = options.resolveCollisions === false
    ? options.preferredBranch
    : await availableBranchName(
        repo,
        options.preferredBranch,
        options.githubToken,
        "Could not inspect remote branches before naming the thread branch.",
      );

  await repo.git(`check-ref-format --branch ${shellQuote(branch)}`);
  await repo.git(`branch -m -- ${shellQuote(options.expectedBranch)} ${shellQuote(branch)}`);
  return { branch };
}

export async function commitStagedChanges(repo: SandboxRepo, options: {
  commitMessage: string;
  authorName: string;
  authorEmail: string;
}): Promise<{ branch: string; commitSha: string; diagnostics?: string }> {
  const branch = await currentBranch(repo);
  if (!branch) {
    throw new Error("The sandbox repository is not on a named branch.");
  }

  // A resumed operation can enter directly at the commit phase with an index
  // written by an older deployment. Restaging repairs those missing objects.
  await stageChanges(repo);

  const stagedFiles = (await repo.git("diff --cached --name-only")).output.trim();
  if (!stagedFiles) {
    throw new SandboxNoChangesError("There are no staged sandbox changes to commit.");
  }

  const commit = await repo.git(
    [
      "-c", `user.name=${shellQuote(options.authorName)}`,
      "-c", `user.email=${shellQuote(options.authorEmail)}`,
      "commit", "-m", shellQuote(options.commitMessage),
    ].join(" "),
    { allowFailure: true },
  );
  const diagnostics = repo.redact(commit.output);
  if (commit.exitCode !== 0) {
    throw new SandboxGitCommandError("Git validation or commit hooks rejected the commit.", diagnostics);
  }

  return { branch, commitSha: await headSha(repo), diagnostics: diagnostics || undefined };
}

export async function inspectRepo(repo: SandboxRepo) {
  const [branch, commitSha, status] = await Promise.all([
    currentBranch(repo),
    headSha(repo),
    repo.git("status --porcelain"),
  ]);
  return { branch, commitSha, hasChanges: Boolean(status.output.trim()) };
}

export async function createFeatureBranch(repo: SandboxRepo, options: {
  baseBranch: string;
  preferredBranch: string;
  githubToken: string;
}) {
  const current = await currentBranch(repo);
  if (current !== options.baseBranch) {
    throw new SandboxGitConflictError(
      `The checkout moved from ${options.baseBranch} to ${current || "detached HEAD"} before the feature branch could be created.`,
    );
  }

  const branch = await availableBranchName(
    repo,
    options.preferredBranch,
    options.githubToken,
    "Could not inspect remote branches before creating the feature branch.",
  );
  await repo.git(`check-ref-format --branch ${shellQuote(branch)}`);
  await repo.git(`switch -c ${shellQuote(branch)}`);
  return { branch };
}

export async function validateStagedChanges(repo: SandboxRepo) {
  const result = await repo.git("diff --cached --check", { allowFailure: true });
  const diagnostics = repo.redact(result.output);
  if (result.exitCode !== 0) {
    throw new SandboxGitCommandError("Git validation found whitespace or conflict-marker errors.", diagnostics);
  }
  return { diagnostics: diagnostics || undefined };
}

/** Where a thread pushes when it works on someone else's pull request branch. */
export type PushTarget = { remoteUrl: string; remoteBranch: string };

async function inspectRemoteBranch(repo: SandboxRepo, githubToken: string, target?: PushTarget) {
  const branch = await currentBranch(repo);
  const commitSha = await headSha(repo);
  if (!branch) throw new Error("The sandbox repository is not on a named branch.");
  const remote = await repo.withGitAuth(githubToken, (env) => repo.git(
    `ls-remote --heads ${shellQuote(target?.remoteUrl ?? "origin")} ${shellQuote(`refs/heads/${target?.remoteBranch ?? branch}`)}`,
    { env, failureMessage: "Could not inspect the remote branch." },
  ));
  return {
    branch,
    commitSha,
    remoteSha: remote.stdout.trim().split(/\s+/)[0] || undefined,
  };
}

export async function pushBranchIfNeeded(repo: SandboxRepo, options: {
  githubToken: string;
  target?: PushTarget & { canPush: boolean; isFork: boolean };
}) {
  if (options.target && !options.target.canPush) {
    throw new SandboxGitCommandError(
      options.target.isFork
        ? "Your GitHub account cannot push to this fork's pull request branch. Ask the PR author for access or work locally without pushing."
        : "Your GitHub account cannot push to this pull request branch.",
    );
  }
  const { branch, commitSha, remoteSha } = await inspectRemoteBranch(repo, options.githubToken, options.target);
  if (remoteSha === commitSha) {
    return { commitSha, remoteSha, pushed: false, alreadyPushed: true };
  }

  const remote = options.target?.remoteUrl ?? "origin";
  const remoteBranch = options.target?.remoteBranch ?? branch;
  const setUpstream = options.target ? "" : "--set-upstream ";
  await repo.withGitAuth(options.githubToken, (env) => repo.git(
    `push ${setUpstream}${shellQuote(remote)} ${shellQuote(`HEAD:refs/heads/${remoteBranch}`)}`,
    { env, failureMessage: "Could not push the thread branch." },
  ));

  const pushed = await inspectRemoteBranch(repo, options.githubToken, options.target);
  if (pushed.remoteSha !== commitSha) {
    throw new SandboxGitCommandError(
      "Git did not publish the expected thread commit.",
      `Expected ${commitSha}, found ${pushed.remoteSha ?? "no remote branch"}.`,
    );
  }
  return { commitSha, remoteSha: pushed.remoteSha, pushed: true, alreadyPushed: false };
}

export async function readPullRequestContext(repo: SandboxRepo, options: {
  baseBranch: string;
  githubToken: string;
}) {
  const remoteBase = `refs/remotes/origin/${options.baseBranch}`;
  await repo.withGitAuth(options.githubToken, (env) => repo.git(
    `fetch --no-tags origin ${shellQuote(`refs/heads/${options.baseBranch}:${remoteBase}`)}`,
    { env, failureMessage: `Could not refresh the base branch ${options.baseBranch}.` },
  ));
  const range = shellQuote(`${remoteBase}..HEAD`);
  const mergeRange = shellQuote(`${remoteBase}...HEAD`);
  const [count, commits, stat, patch, template] = await Promise.all([
    repo.git(`rev-list --count ${range}`),
    repo.git(`log --format='%h %s' ${range}`),
    repo.git(`diff --stat ${mergeRange}`),
    repo.git(`diff --no-ext-diff --unified=40 ${mergeRange}`),
    repo.run([
      "for path in .github/pull_request_template.md .github/PULL_REQUEST_TEMPLATE.md pull_request_template.md PULL_REQUEST_TEMPLATE.md docs/pull_request_template.md; do",
      "  if [ -f \"$path\" ]; then head -c 40000 \"$path\"; break; fi",
      "done",
    ].join("\n")),
  ]);
  const commitsAhead = Number(count.output.trim());
  if (!Number.isFinite(commitsAhead)) {
    throw new Error("Could not compare the thread branch with its base branch.");
  }
  return {
    commitsAhead,
    commitSummary: commits.output.trim(),
    diffSummary: stat.output.trim(),
    diffPatch: patch.output.trim(),
    template: template.output.trim() || undefined,
  };
}

export async function pullBranch(repo: SandboxRepo, options: {
  branch: string;
  githubToken: string;
  target?: PushTarget;
}) {
  const current = await currentBranch(repo);
  if (current !== options.branch) {
    throw new Error(
      `Thread worktree branch mismatch: expected ${options.branch}, found ${current || "detached HEAD"}.`,
    );
  }

  await repo.withGitAuth(options.githubToken, (env) => repo.git(
    options.target
      ? `fetch ${shellQuote(options.target.remoteUrl)} ${shellQuote(`refs/heads/${options.target.remoteBranch}`)}`
      : "fetch origin --prune",
    { env },
  ));
  await repo.git(`merge --ff-only ${shellQuote(options.target ? "FETCH_HEAD" : "@{upstream}")}`);
  return { branch: current, commitSha: await headSha(repo) };
}
