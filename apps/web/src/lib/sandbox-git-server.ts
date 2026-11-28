import "@tanstack/react-start/server-only";

import { api } from "@autopr/backend/convex/_generated/api";
import type { Doc } from "@autopr/backend/convex/_generated/dataModel";
import {
  projectRepositoryPath,
  runSandboxCommand,
  sandboxDefaultWorkDir,
  SandboxError,
  Sandboxes,
  SandboxProviderFailure,
  shellQuote,
  type SandboxConnection,
  type SandboxHandle,
  type SandboxProvider,
} from "@autopr/agent/sandbox";
import { autoprSandboxLabels, autoprSandboxName } from "@autopr/backend/convex/lib/sandboxIdentity";
import { sandboxCommandOutput, sandboxCommandStdout } from "@autopr/backend/convex/lib/sandboxCommandOutput";
import {
  decideWorktreeProvision,
  parseGitRemoteHeadNames,
  parseGitWorktreeList,
  projectCheckedOutBranch,
  resolveAvailableThreadFeatureBranch,
} from "@autopr/backend/convex/lib/threadWorktree";
import { WORKSPACE_ARTIFACTS_DIR } from "@autopr/shared/workspace-artifacts";
import { Effect, Redacted, Schema } from "effect";

import { ConvexServer } from "#/lib/convex-server";
import { redactGitDiagnostic } from "#/lib/git-diagnostics";

export class SandboxGitConflictError extends Schema.TaggedError<SandboxGitConflictError>()("SandboxGitConflictError", {
  message: Schema.String,
}) {}

export class SandboxGitCommandError extends Schema.TaggedError<SandboxGitCommandError>()("SandboxGitCommandError", {
  message: Schema.String,
  diagnostics: Schema.optional(Schema.String),
}) {}

export class SandboxNoChangesError extends Schema.TaggedError<SandboxNoChangesError>()("SandboxNoChangesError", {
  message: Schema.String,
}) {}

export class SandboxGitError extends Schema.TaggedError<SandboxGitError>()("SandboxGitError", {
  message: Schema.String,
}) {}

export type GitCommandFailure = SandboxGitConflictError | SandboxGitCommandError | SandboxGitError | SandboxError;

const COMMAND_TIMEOUT_SECONDS = 120;
const HELPER_TIMEOUT_SECONDS = 30;
const CONFLICT_OUTPUT = /local changes|would be overwritten|Please commit your changes|Your local changes|not possible to fast-forward|non-fast-forward/i;
const GIT_ENV = { GIT_TERMINAL_PROMPT: "0" };

type CommandResult = Parameters<typeof sandboxCommandOutput>[0] & { exitCode: number };

interface SandboxShell {
  exec(command: string, options: { cwd: string; env?: Record<string, string>; timeoutSeconds: number }): Effect.Effect<CommandResult, SandboxError>;
  writeFile(path: string, contents: string): Effect.Effect<void, SandboxError>;
  removeDirectory(path: string): Effect.Effect<void, SandboxError>;
}

const providerCall = <A>(sandbox: SandboxHandle, operation: () => PromiseLike<A>) =>
  Effect.tryPromise({
    try: operation,
    catch: (cause) => new SandboxError({
      provider: sandbox.provider,
      sandboxId: sandbox.id,
      reason: new SandboxProviderFailure({ message: cause instanceof Error ? cause.message : String(cause), cause }),
    }),
  });

function connectedShell({ sandbox, sdk }: SandboxConnection): SandboxShell {
  const session = { provider: sandbox.provider, sandbox, sdk, workDir: "/" };
  return {
    exec: (command, { cwd, env, timeoutSeconds }) =>
      runSandboxCommand(session, command, { cwd, env, timeoutSeconds }).pipe(
        Effect.map((result) => ({ ...result, exitCode: result.exitCode ?? 124 })),
      ),
    writeFile: (path, contents) => providerCall(sandbox, () => sdk.files.write(path, contents)),
    removeDirectory: (path) => providerCall(sandbox, () => sdk.files.remove(path, { recursive: true })),
  };
}

function inspectedShell({ nativeShell }: SandboxHandle): SandboxShell {
  return {
    exec: (command, options) =>
      nativeShell.exec(command, options).pipe(Effect.map((result) => ({ ...result, exitCode: result.exitCode ?? 0 }))),
    writeFile: (path, contents) => nativeShell.writeFile(path, contents),
    removeDirectory: (path) => nativeShell.removeDirectory(path),
  };
}

const helperCommand = Effect.fnUntraced(function* (shell: SandboxShell, command: string, failureMessage: string) {
  const result = yield* shell.exec(command, { cwd: "/tmp", timeoutSeconds: HELPER_TIMEOUT_SECONDS });
  if (result.exitCode !== 0) return yield* new SandboxGitError({ message: failureMessage });
});

function withEphemeralGitAuth<A, E, R>(
  shell: SandboxShell,
  token: Redacted.Redacted<string> | undefined,
  use: (env: Record<string, string>) => Effect.Effect<A, E, R>,
) {
  if (!token) return use(GIT_ENV);

  const createDirectory = Effect.gen(function* () {
    const directory = `/tmp/autopr-git-auth-${yield* Effect.sync(() => crypto.randomUUID())}`;
    yield* helperCommand(shell, `mkdir -m 700 ${shellQuote(directory)}`, "Could not create temporary Git credentials.");
    return directory;
  });

  return Effect.acquireUseRelease(
    createDirectory,
    Effect.fnUntraced(function* (directory) {
      const credentialPath = `${directory}/credential`;
      const askPassPath = `${directory}/askpass`;
      const askPass = [
        "#!/bin/sh",
        "case \"$1\" in",
        "  *Username*) printf '%s\\n' 'x-access-token' ;;",
        `  *Password*) exec head -n 1 ${shellQuote(credentialPath)} ;;`,
        "  *) exit 1 ;;",
        "esac",
        "",
      ].join("\n");
      yield* Effect.all([
        shell.writeFile(credentialPath, Redacted.value(token)),
        shell.writeFile(askPassPath, askPass),
      ], { concurrency: "unbounded" });
      yield* helperCommand(
        shell,
        `chmod 600 ${shellQuote(credentialPath)} && chmod 700 ${shellQuote(askPassPath)}`,
        "Could not secure temporary Git credentials.",
      );
      return yield* use({ ...GIT_ENV, GIT_ASKPASS: askPassPath });
    }),
    (directory) => shell.removeDirectory(directory).pipe(
      Effect.mapError(() => new SandboxGitError({ message: "Could not remove temporary Git credentials." })),
    ),
  );
}

export interface GitResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly output: string;
}

export interface GitOptions {
  readonly cwd?: string;
  readonly env?: Record<string, string>;
  readonly allowFailure?: boolean;
  readonly failureMessage?: string;
}

export interface SandboxRepo {
  readonly path: string;
  run(command: string, options?: Pick<GitOptions, "cwd" | "env">): Effect.Effect<GitResult, SandboxError>;
  git(args: string, options?: GitOptions): Effect.Effect<GitResult, GitCommandFailure>;
  withGitAuth<A, E, R>(
    token: Redacted.Redacted<string> | undefined,
    use: (env: Record<string, string>) => Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E | SandboxError | SandboxGitError, R>;
  redact(output: string): string;
}

function sandboxRepo(path: string, shell: SandboxShell): SandboxRepo {
  const secrets: string[] = [];
  const redact = (output: string) => redactGitDiagnostic(output, secrets);

  const run = (command: string, options: Pick<GitOptions, "cwd" | "env"> = {}) =>
    shell.exec(command, { cwd: options.cwd ?? path, env: options.env, timeoutSeconds: COMMAND_TIMEOUT_SECONDS }).pipe(
      Effect.map((result): GitResult => ({
        exitCode: result.exitCode,
        stdout: sandboxCommandStdout(result) ?? "",
        output: sandboxCommandOutput(result),
      })),
    );

  const git = Effect.fnUntraced(function* (args: string, options: GitOptions = {}) {
    const result = yield* run(`git ${args}`, options);
    if (result.exitCode === 0 || options.allowFailure) return result;
    if (options.failureMessage) {
      return yield* new SandboxGitCommandError({ message: options.failureMessage, diagnostics: redact(result.output) });
    }
    if (CONFLICT_OUTPUT.test(result.output)) {
      return yield* new SandboxGitConflictError({
        message: /fast-forward/i.test(result.output)
          ? "The pull request branch has diverged. Resolve the merge conflicts or rebase manually before retrying."
          : "Could not switch branches because the sandbox has uncommitted changes.",
      });
    }
    return yield* new SandboxGitError({ message: redact(result.output) || "Sandbox Git command failed." });
  });

  return {
    path,
    run,
    git,
    withGitAuth: (token, use) => {
      if (token) secrets.push(Redacted.value(token));
      return withEphemeralGitAuth(shell, token, use);
    },
    redact,
  };
}

export interface SandboxRepoLocation {
  readonly sandboxId: string;
  readonly sandboxProvider: SandboxProvider;
  readonly path: string;
}

export const openSandboxRepo = Effect.fn("openSandboxRepo")(function* (location: SandboxRepoLocation) {
  const connection = yield* Sandboxes.use((sandboxes) =>
    sandboxes.connect({ provider: location.sandboxProvider, sandboxId: location.sandboxId }));
  return sandboxRepo(location.path, connectedShell(connection));
});

export const openStartedSandboxRepo = Effect.fn("openStartedSandboxRepo")(function* (location: SandboxRepoLocation) {
  const sandbox = yield* Sandboxes.use((sandboxes) =>
    sandboxes.inspect({ provider: location.sandboxProvider, sandboxId: location.sandboxId }));
  return sandboxRepo(location.path, inspectedShell(sandbox));
});

export const projectRepoPath = (project: Parameters<typeof projectRepositoryPath>[0]) =>
  Effect.try({
    try: () => projectRepositoryPath(project),
    catch: (cause) => new SandboxGitError({ message: cause instanceof Error ? cause.message : "Invalid repository name." }),
  });

export const createProjectSandbox = Effect.fn("createProjectSandbox")(function* (options: {
  projectId: string;
  cloneUrl: string;
  githubToken: Redacted.Redacted<string>;
  branch: string;
  repoName: string;
  sandboxProvider: SandboxProvider;
}) {
  const provider = options.sandboxProvider;
  const repoPath = yield* projectRepoPath(options);
  const sandboxes = yield* Sandboxes;
  const connection = yield* sandboxes.connect({
    provider,
    name: autoprSandboxName(options.projectId),
    labels: autoprSandboxLabels(options.projectId),
  });
  const sandboxId = connection.sandbox.id;
  const repo = sandboxRepo(repoPath, connectedShell(connection));

  yield* repo.withGitAuth(options.githubToken, (env) => repo.git(
    `clone --branch ${shellQuote(options.branch)} --single-branch -- ${shellQuote(options.cloneUrl)} ${shellQuote(repoPath)}`,
    { cwd: sandboxDefaultWorkDir(provider), env, failureMessage: "Could not clone the selected repository." },
  )).pipe(Effect.catch((error) => sandboxes.delete({ provider, sandboxId }).pipe(Effect.matchEffect({
    onSuccess: () => Effect.fail(error),
    onFailure: () => Effect.fail(new SandboxGitError({
      message: `Sandbox ${sandboxId} initialization failed and cleanup did not complete.`,
    })),
  }))));

  return { sandboxId };
});

const currentBranch = (repo: SandboxRepo) =>
  Effect.map(repo.git("branch --show-current"), (result) => result.output.trim());

const headSha = (repo: SandboxRepo) =>
  Effect.map(repo.git("rev-parse HEAD"), (result) => result.output.trim());

const namedBranch = Effect.fnUntraced(function* (repo: SandboxRepo) {
  const branch = yield* currentBranch(repo);
  if (!branch) return yield* new SandboxGitError({ message: "The sandbox repository is not on a named branch." });
  return branch;
});

const availableBranchName = Effect.fnUntraced(function* (
  repo: SandboxRepo,
  preferred: string,
  githubToken: Redacted.Redacted<string>,
  failureMessage: string,
) {
  const local = (yield* repo.git("for-each-ref --format='%(refname:short)' refs/heads")).output
    .split(/\r?\n/)
    .map((branch) => branch.trim())
    .filter(Boolean);
  const remote = yield* repo.withGitAuth(githubToken, (env) => repo.git(
    `ls-remote --heads origin ${shellQuote(`refs/heads/${preferred}*`)}`,
    { env, failureMessage },
  ));
  return resolveAvailableThreadFeatureBranch(preferred, [...local, ...parseGitRemoteHeadNames(remote.stdout)]);
});

export const switchProjectBranch = Effect.fn("switchProjectBranch")(function* (options: {
  project: Doc<"projects"> & { sandboxId: string; sandboxProvider: SandboxProvider };
  branch: string;
  githubToken: Redacted.Redacted<string>;
}) {
  const { project, branch } = options;
  const { projectId } = project;
  const convex = yield* ConvexServer;
  const previousBranch = projectCheckedOutBranch(project);
  yield* convex.mutation(api.projects.markBranchSwitching, { projectId, repoBranch: branch });
  yield* Effect.gen(function* () {
    const repo = yield* openSandboxRepo({ ...project, path: yield* projectRepoPath(project) });
    yield* repo.withGitAuth(options.githubToken, (env) => repo.git("fetch origin --prune", { env }));
    yield* repo.git(`checkout ${shellQuote(branch)}`);
    yield* repo.git(`merge --ff-only ${shellQuote(`origin/${branch}`)}`);
    yield* convex.mutation(api.projects.markBranchSwitchReady, { projectId, repoBranch: branch });
  }).pipe(Effect.tapError((error) => convex.mutation(api.projects.markBranchSwitchFailed, {
    projectId,
    branchSwitchError: error.message,
    previousBranch,
  })));
});

export const checkoutPullRequestWorktree = Effect.fn("checkoutPullRequestWorktree")(function* (repo: SandboxRepo, options: {
  worktreePath: string;
  localBranch: string;
  pullRequestNumber: number;
  headCloneUrl: string;
  headBranch: string;
  expectedHeadSha: string;
  githubToken: Redacted.Redacted<string>;
}) {
  return yield* repo.withGitAuth(options.githubToken, Effect.fnUntraced(function* (env) {
    const git = (args: string, extra: { allowFailure?: boolean; cwd?: string } = {}) =>
      repo.git(args, { ...extra, env, failureMessage: "Could not check out the pull request." });

    yield* git("worktree prune");
    const [list, branchCheck] = yield* Effect.all([
      git("worktree list --porcelain"),
      git(`show-ref --verify --quiet ${shellQuote(`refs/heads/${options.localBranch}`)}`, { allowFailure: true }),
    ], { concurrency: "unbounded" });
    let decision = decideWorktreeProvision({
      entries: parseGitWorktreeList(list.output.trim()),
      desiredPath: options.worktreePath,
      featureBranch: options.localBranch,
      branchExists: branchCheck.exitCode === 0,
    });
    if (decision.kind === "conflict") return yield* new SandboxGitConflictError({ message: decision.message });

    const remoteName = `autopr-pr-${options.pullRequestNumber}`;
    const remoteCheck = yield* git(`remote get-url ${shellQuote(remoteName)}`, { allowFailure: true });
    yield* git(
      remoteCheck.exitCode === 0
        ? `remote set-url ${shellQuote(remoteName)} ${shellQuote(options.headCloneUrl)}`
        : `remote add ${shellQuote(remoteName)} ${shellQuote(options.headCloneUrl)}`,
    );
    const remoteTrackingRef = `refs/remotes/${remoteName}/${options.headBranch}`;
    const fetchHead = `fetch --force ${shellQuote(remoteName)} ${shellQuote(`refs/heads/${options.headBranch}:${remoteTrackingRef}`)}`;

    if (decision.kind === "create-branch-and-worktree") {
      yield* git(fetchHead);
      const fetched = yield* git(`rev-parse ${shellQuote(remoteTrackingRef)}`);
      if (fetched.output.trim() !== options.expectedHeadSha) {
        return yield* new SandboxGitCommandError({
          message: "The pull request branch moved while it was being opened. Resolve the PR again and retry.",
        });
      }
      yield* git(`branch ${shellQuote(options.localBranch)} ${shellQuote(options.expectedHeadSha)}`);
      decision = { kind: "create-from-existing-branch", path: options.worktreePath };
    }

    if (decision.kind === "create-from-existing-branch") {
      const parent = options.worktreePath.slice(0, options.worktreePath.lastIndexOf("/"));
      const pathCheck = yield* repo.run(`test -e ${shellQuote(options.worktreePath)}`);
      if (pathCheck.exitCode === 0) {
        return yield* new SandboxGitConflictError({
          message: `The thread worktree path already exists outside Git: ${options.worktreePath}`,
        });
      }
      const mkdir = yield* repo.run(`mkdir -p ${shellQuote(parent)}`);
      if (mkdir.exitCode !== 0) {
        return yield* new SandboxGitCommandError({ message: "Could not create the thread worktree directory." });
      }
      yield* git(`worktree add ${shellQuote(options.worktreePath)} ${shellQuote(options.localBranch)}`);
    }

    yield* git(fetchHead);
    yield* git(`branch --set-upstream-to=${shellQuote(`${remoteName}/${options.headBranch}`)} ${shellQuote(options.localBranch)}`);
    const head = (yield* git("rev-parse HEAD", { cwd: options.worktreePath })).output.trim();
    return { headSha: head, upstreamBranch: `${remoteName}/${options.headBranch}` };
  }));
});

const stageChanges = (repo: SandboxRepo) => Effect.andThen(
  repo.git(`add --all -- . ${shellQuote(`:(exclude)${WORKSPACE_ARTIFACTS_DIR}`)}`),
  repo.git(`reset -q -- ${shellQuote(WORKSPACE_ARTIFACTS_DIR)}`),
);

export const prepareCommit = Effect.fn("prepareCommit")(function* (repo: SandboxRepo) {
  const status = (yield* repo.git("status --porcelain")).output.trim();
  if (!status) return yield* new SandboxNoChangesError({ message: "There are no sandbox changes to commit." });

  yield* stageChanges(repo);
  const branch = yield* namedBranch(repo);
  const stat = (yield* repo.git("diff --cached --stat")).output.trim();
  const patch = (yield* repo.git("diff --cached --no-ext-diff --unified=80")).output.trim();
  return { branch, status, diff: [stat, patch].filter(Boolean).join("\n") };
});

export const renameBranch = Effect.fn("renameBranch")(function* (repo: SandboxRepo, options: {
  expectedBranch: string;
  preferredBranch: string;
  githubToken: Redacted.Redacted<string>;
  resolveCollisions?: boolean;
}) {
  const current = yield* currentBranch(repo);
  if (current !== options.expectedBranch) {
    return yield* new SandboxGitConflictError({
      message: `Expected thread branch ${options.expectedBranch}, found ${current || "detached HEAD"}.`,
    });
  }

  const branch = options.resolveCollisions === false
    ? options.preferredBranch
    : yield* availableBranchName(
        repo,
        options.preferredBranch,
        options.githubToken,
        "Could not inspect remote branches before naming the thread branch.",
      );
  yield* repo.git(`check-ref-format --branch ${shellQuote(branch)}`);
  yield* repo.git(`branch -m -- ${shellQuote(options.expectedBranch)} ${shellQuote(branch)}`);
  return { branch };
});

export const commitStagedChanges = Effect.fn("commitStagedChanges")(function* (repo: SandboxRepo, options: {
  commitMessage: string;
  authorName: string;
  authorEmail: string;
}) {
  const branch = yield* namedBranch(repo);

  yield* stageChanges(repo);

  const stagedFiles = (yield* repo.git("diff --cached --name-only")).output.trim();
  if (!stagedFiles) return yield* new SandboxNoChangesError({ message: "There are no staged sandbox changes to commit." });

  const commit = yield* repo.git(
    [
      "-c", `user.name=${shellQuote(options.authorName)}`,
      "-c", `user.email=${shellQuote(options.authorEmail)}`,
      "commit", "-m", shellQuote(options.commitMessage),
    ].join(" "),
    { allowFailure: true },
  );
  const diagnostics = repo.redact(commit.output);
  if (commit.exitCode !== 0) {
    return yield* new SandboxGitCommandError({ message: "Git validation or commit hooks rejected the commit.", diagnostics });
  }
  return { branch, commitSha: yield* headSha(repo), diagnostics: diagnostics || undefined };
});

export const inspectRepo = Effect.fn("inspectRepo")(function* (repo: SandboxRepo) {
  const [branch, commitSha, status] = yield* Effect.all([
    currentBranch(repo),
    headSha(repo),
    repo.git("status --porcelain"),
  ], { concurrency: "unbounded" });
  return { branch, commitSha, hasChanges: Boolean(status.output.trim()) };
});

export const createFeatureBranch = Effect.fn("createFeatureBranch")(function* (repo: SandboxRepo, options: {
  baseBranch: string;
  preferredBranch: string;
  githubToken: Redacted.Redacted<string>;
}) {
  const current = yield* currentBranch(repo);
  if (current !== options.baseBranch) {
    return yield* new SandboxGitConflictError({
      message: `The checkout moved from ${options.baseBranch} to ${current || "detached HEAD"} before the feature branch could be created.`,
    });
  }

  const branch = yield* availableBranchName(
    repo,
    options.preferredBranch,
    options.githubToken,
    "Could not inspect remote branches before creating the feature branch.",
  );
  yield* repo.git(`check-ref-format --branch ${shellQuote(branch)}`);
  yield* repo.git(`switch -c ${shellQuote(branch)}`);
  return { branch };
});

export const validateStagedChanges = Effect.fn("validateStagedChanges")(function* (repo: SandboxRepo) {
  const result = yield* repo.git("diff --cached --check", { allowFailure: true });
  const diagnostics = repo.redact(result.output);
  if (result.exitCode !== 0) {
    return yield* new SandboxGitCommandError({ message: "Git validation found whitespace or conflict-marker errors.", diagnostics });
  }
  return { diagnostics: diagnostics || undefined };
});

export interface PushTarget {
  readonly remoteUrl: string;
  readonly remoteBranch: string;
}

const inspectRemoteBranch = Effect.fnUntraced(function* (
  repo: SandboxRepo,
  githubToken: Redacted.Redacted<string>,
  target?: PushTarget,
) {
  const branch = yield* currentBranch(repo);
  const commitSha = yield* headSha(repo);
  if (!branch) return yield* new SandboxGitError({ message: "The sandbox repository is not on a named branch." });
  const remote = yield* repo.withGitAuth(githubToken, (env) => repo.git(
    `ls-remote --heads ${shellQuote(target?.remoteUrl ?? "origin")} ${shellQuote(`refs/heads/${target?.remoteBranch ?? branch}`)}`,
    { env, failureMessage: "Could not inspect the remote branch." },
  ));
  return { branch, commitSha, remoteSha: remote.stdout.trim().split(/\s+/)[0] || undefined };
});

export const pushBranchIfNeeded = Effect.fn("pushBranchIfNeeded")(function* (repo: SandboxRepo, options: {
  githubToken: Redacted.Redacted<string>;
  target?: PushTarget & { canPush: boolean; isFork: boolean };
}) {
  if (options.target && !options.target.canPush) {
    return yield* new SandboxGitCommandError({
      message: options.target.isFork
        ? "Your GitHub account cannot push to this fork's pull request branch. Ask the PR author for access or work locally without pushing."
        : "Your GitHub account cannot push to this pull request branch.",
    });
  }
  const { branch, commitSha, remoteSha } = yield* inspectRemoteBranch(repo, options.githubToken, options.target);
  if (remoteSha === commitSha) return { commitSha, remoteSha, pushed: false, alreadyPushed: true };

  const remote = options.target?.remoteUrl ?? "origin";
  const remoteBranch = options.target?.remoteBranch ?? branch;
  const setUpstream = options.target ? "" : "--set-upstream ";
  yield* repo.withGitAuth(options.githubToken, (env) => repo.git(
    `push ${setUpstream}${shellQuote(remote)} ${shellQuote(`HEAD:refs/heads/${remoteBranch}`)}`,
    { env, failureMessage: "Could not push the thread branch." },
  ));

  const pushed = yield* inspectRemoteBranch(repo, options.githubToken, options.target);
  if (pushed.remoteSha !== commitSha) {
    return yield* new SandboxGitCommandError({
      message: "Git did not publish the expected thread commit.",
      diagnostics: `Expected ${commitSha}, found ${pushed.remoteSha ?? "no remote branch"}.`,
    });
  }
  return { commitSha, remoteSha: pushed.remoteSha, pushed: true, alreadyPushed: false };
});

export const readPullRequestContext = Effect.fn("readPullRequestContext")(function* (repo: SandboxRepo, options: {
  baseBranch: string;
  githubToken: Redacted.Redacted<string>;
}) {
  const remoteBase = `refs/remotes/origin/${options.baseBranch}`;
  yield* repo.withGitAuth(options.githubToken, (env) => repo.git(
    `fetch --no-tags origin ${shellQuote(`refs/heads/${options.baseBranch}:${remoteBase}`)}`,
    { env, failureMessage: `Could not refresh the base branch ${options.baseBranch}.` },
  ));
  const range = shellQuote(`${remoteBase}..HEAD`);
  const mergeRange = shellQuote(`${remoteBase}...HEAD`);
  const [count, commits, stat, patch, template] = yield* Effect.all([
    repo.git(`rev-list --count ${range}`),
    repo.git(`log --format='%h %s' ${range}`),
    repo.git(`diff --stat ${mergeRange}`),
    repo.git(`diff --no-ext-diff --unified=40 ${mergeRange}`),
    repo.run([
      "for path in .github/pull_request_template.md .github/PULL_REQUEST_TEMPLATE.md pull_request_template.md PULL_REQUEST_TEMPLATE.md docs/pull_request_template.md; do",
      "  if [ -f \"$path\" ]; then head -c 40000 \"$path\"; break; fi",
      "done",
    ].join("\n")),
  ], { concurrency: "unbounded" });
  const commitsAhead = Number(count.output.trim());
  if (!Number.isFinite(commitsAhead)) {
    return yield* new SandboxGitError({ message: "Could not compare the thread branch with its base branch." });
  }
  return {
    commitsAhead,
    commitSummary: commits.output.trim(),
    diffSummary: stat.output.trim(),
    diffPatch: patch.output.trim(),
    template: template.output.trim() || undefined,
  };
});

export const pullBranch = Effect.fn("pullBranch")(function* (repo: SandboxRepo, options: {
  branch: string;
  githubToken: Redacted.Redacted<string>;
  target?: PushTarget;
}) {
  const current = yield* currentBranch(repo);
  if (current !== options.branch) {
    return yield* new SandboxGitError({
      message: `Thread worktree branch mismatch: expected ${options.branch}, found ${current || "detached HEAD"}.`,
    });
  }

  yield* repo.withGitAuth(options.githubToken, (env) => repo.git(
    options.target
      ? `fetch ${shellQuote(options.target.remoteUrl)} ${shellQuote(`refs/heads/${options.target.remoteBranch}`)}`
      : "fetch origin --prune",
    { env },
  ));
  yield* repo.git(`merge --ff-only ${shellQuote(options.target ? "FETCH_HEAD" : "@{upstream}")}`);
  return { branch: current, commitSha: yield* headSha(repo) };
});
