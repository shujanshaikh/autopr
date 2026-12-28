import "@tanstack/react-start/server-only";

import {
  COMMAND_TIMEOUT_EXIT_CODE,
  runSandboxCommand,
  SandboxError,
  Sandboxes,
  SandboxProviderFailure,
  shellQuote,
  type SandboxConnection,
  type SandboxHandle,
} from "@autopr/agent/sandbox";
import { sandboxCommandOutput, sandboxCommandStdout } from "@autopr/backend/convex/lib/sandboxCommandOutput";
import { parseGitRemoteHeadNames, resolveAvailableThreadFeatureBranch } from "@autopr/backend/convex/lib/threadWorktree";
import { WORKSPACE_ARTIFACTS_DIR } from "@autopr/shared/workspace-artifacts";
import { Effect, Exit, Redacted, Schema } from "effect";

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

export const COMMAND_TIMEOUT_SECONDS = 120;
const SCRIPT_TIMEOUT_SECONDS = 300;
const HELPER_TIMEOUT_SECONDS = 30;
const COMMIT_TIMEOUT_SECONDS = 8 * COMMAND_TIMEOUT_SECONDS + HELPER_TIMEOUT_SECONDS;
const PUSH_TIMEOUT_SECONDS = 5 * COMMAND_TIMEOUT_SECONDS + HELPER_TIMEOUT_SECONDS;
const CONFLICT_OUTPUT = /local changes|would be overwritten|Please commit your changes|Your local changes|not possible to fast-forward|non-fast-forward/i;
const GIT_ENV = { GIT_TERMINAL_PROMPT: "0" };
const NO_CREDENTIAL_HELPERS = "'credential.helper'=''";

type CommandResult = Parameters<typeof sandboxCommandOutput>[0] & { exitCode: number };

interface SandboxShell {
  exec(command: string, options: { cwd: string; env?: Record<string, string>; stdin?: string; timeoutSeconds: number }): Effect.Effect<CommandResult, SandboxError>;
  writeFile(path: string, contents: string): Effect.Effect<void, SandboxError>;
  removeDirectory(path: string): Effect.Effect<void, SandboxError>;
}

const providerCall = <A>(sandbox: SandboxHandle, operation: () => PromiseLike<A>) =>
  Effect.tryPromise({
    try: operation,
    catch: (cause) => new SandboxError({
      sandboxId: sandbox.id,
      reason: new SandboxProviderFailure({ message: cause instanceof Error ? cause.message : String(cause), cause }),
    }),
  });

function connectedShell({ sandbox, sdk }: SandboxConnection): SandboxShell {
  const session = { sandbox, sdk, workDir: "/" };
  return {
    exec: (command, options) =>
      runSandboxCommand(session, command, options).pipe(
        Effect.map((result) => ({ ...result, exitCode: result.exitCode ?? COMMAND_TIMEOUT_EXIT_CODE })),
      ),
    writeFile: (path, contents) => providerCall(sandbox, () => sdk.files.write(path, contents)),
    removeDirectory: (path) => providerCall(sandbox, () => sdk.files.remove(path, { recursive: true })),
  };
}

const helperCommand = Effect.fnUntraced(function* (shell: SandboxShell, command: string, failureMessage: string) {
  const result = yield* shell.exec(command, { cwd: "/tmp", timeoutSeconds: HELPER_TIMEOUT_SECONDS });
  if (result.exitCode !== 0) return yield* new SandboxGitError({ message: failureMessage });
});

const credentialDirectory = Effect.sync(() => `/tmp/autopr-git-auth-${crypto.randomUUID()}`);

const askPassScript = (credentialPath: string) => [
  "#!/bin/sh",
  "case \"$1\" in",
  "  \"Username for 'https://github.com': \") printf '%s\\n' 'x-access-token' ;;",
  `  "Password for 'https://x-access-token@github.com': ") exec head -n 1 ${shellQuote(credentialPath)} ;;`,
  "  *) exit 1 ;;",
  "esac",
  "",
].join("\n");

function withEphemeralGitAuth<A, E, R>(
  shell: SandboxShell,
  token: Redacted.Redacted<string> | undefined,
  use: (env: Record<string, string>) => Effect.Effect<A, E, R>,
) {
  if (!token) return use(GIT_ENV);

  const createDirectory = Effect.gen(function* () {
    const directory = yield* credentialDirectory;
    yield* helperCommand(shell, `mkdir -m 700 ${shellQuote(directory)}`, "Could not create temporary Git credentials.");
    return directory;
  });

  return Effect.acquireUseRelease(
    createDirectory,
    Effect.fnUntraced(function* (directory) {
      const credentialPath = `${directory}/credential`;
      const askPassPath = `${directory}/askpass`;
      yield* Effect.all([
        shell.writeFile(credentialPath, Redacted.value(token)),
        shell.writeFile(askPassPath, askPassScript(credentialPath)),
      ], { concurrency: "unbounded" });
      yield* helperCommand(
        shell,
        `chmod 600 ${shellQuote(credentialPath)} && chmod 700 ${shellQuote(askPassPath)}`,
        "Could not secure temporary Git credentials.",
      );
      return yield* use({ ...GIT_ENV, GIT_ASKPASS: askPassPath, GIT_CONFIG_PARAMETERS: NO_CREDENTIAL_HELPERS });
    }),
    (directory) => shell.removeDirectory(directory).pipe(
      Effect.mapError(() => new SandboxGitError({ message: "Could not remove temporary Git credentials." })),
    ),
  );
}

function authenticatedScript(directory: string, remote: string, local: string) {
  const credentialPath = `${directory}/credential`;
  const askPassPath = `${directory}/askpass`;
  return [
    `trap ${shellQuote(`rm -rf -- ${shellQuote(directory)}`)} EXIT`,
    `mkdir -m 700 ${shellQuote(directory)}`,
    `(umask 077 && cat > ${shellQuote(credentialPath)})`,
    "{ true > /proc/self/fd/0; } 2>/dev/null || true",
    "exec < /dev/null",
    `printf '%s' ${shellQuote(askPassScript(credentialPath))} > ${shellQuote(askPassPath)}`,
    `chmod 700 ${shellQuote(askPassPath)}`,
    `export GIT_ASKPASS=${shellQuote(askPassPath)} GIT_CONFIG_PARAMETERS=${shellQuote(NO_CREDENTIAL_HELPERS)}`,
    remote,
    `rm -rf -- ${shellQuote(directory)}`,
    "unset GIT_ASKPASS GIT_CONFIG_PARAMETERS",
    local,
  ].join("\n");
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
  script(
    remote: string,
    local: string,
    token: Redacted.Redacted<string> | undefined,
    timeoutSeconds?: number,
  ): Effect.Effect<string, GitCommandFailure>;
  redact(output: string): string;
}

export function gitFailure(output: string, redact: (output: string) => string) {
  if (CONFLICT_OUTPUT.test(output)) {
    return new SandboxGitConflictError({
      message: /fast-forward/i.test(output)
        ? "The pull request branch has diverged. Resolve the merge conflicts or rebase manually before retrying."
        : "Could not switch branches because the sandbox has uncommitted changes.",
    });
  }
  return new SandboxGitError({ message: redact(output) || "Sandbox Git command failed." });
}

const requireSuccess = Effect.fnUntraced(function* (result: GitResult, redact: (output: string) => string, failureMessage?: string) {
  if (result.exitCode === 0) return result;
  if (failureMessage) {
    return yield* new SandboxGitCommandError({ message: failureMessage, diagnostics: redact(result.output) });
  }
  return yield* gitFailure(result.output, redact);
});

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
    return options.allowFailure ? result : yield* requireSuccess(result, redact, options.failureMessage);
  });

  const script: SandboxRepo["script"] = Effect.fnUntraced(function* (remote, local, token, timeoutSeconds = SCRIPT_TIMEOUT_SECONDS) {
    const options = { cwd: "/tmp", env: GIT_ENV, timeoutSeconds };
    const guarded = (source: string) => `(\nset -e\n${source}\n)`;
    const authenticated = Effect.fnUntraced(function* (secret: string) {
      secrets.push(secret);
      const directory = yield* credentialDirectory;
      return yield* shell.exec(guarded(authenticatedScript(directory, remote, local)), { ...options, stdin: secret }).pipe(
        Effect.onExit((exit) => Exit.isSuccess(exit) && exit.value.exitCode === 0
          ? Effect.void
          : Effect.ignore(shell.removeDirectory(directory))),
      );
    });
    const result = yield* token ? authenticated(Redacted.value(token)) : shell.exec(guarded(`${remote}\n${local}`), options);
    if (result.exitCode === 0) return sandboxCommandStdout(result) ?? "";
    return yield* new SandboxGitError({ message: redact(sandboxCommandOutput(result)) || "Sandbox Git command failed." });
  });

  return {
    path,
    run,
    git,
    script,
    withGitAuth: (token, use) => {
      if (token) secrets.push(Redacted.value(token));
      return withEphemeralGitAuth(shell, token, use);
    },
    redact,
  };
}

export interface SandboxRepoLocation {
  readonly sandboxId: string;
  readonly path: string;
}

export const openSandboxRepo = Effect.fn("openSandboxRepo")(function* (location: SandboxRepoLocation) {
  const connection = yield* Sandboxes.use((sandboxes) => sandboxes.connect({ sandboxId: location.sandboxId }));
  return sandboxRepo(location.path, connectedShell(connection));
});

export const openInspectedSandboxRepo = Effect.fn("openInspectedSandboxRepo")(function* (sandbox: SandboxHandle, path: string) {
  return sandboxRepo(path, connectedShell({ sandbox, sdk: yield* sandbox.attach }));
});

const currentBranch = (repo: SandboxRepo) =>
  Effect.map(repo.git("branch --show-current"), (result) => result.output.trim());

const headSha = (repo: SandboxRepo) =>
  Effect.map(repo.git("rev-parse HEAD"), (result) => result.output.trim());

const availableBranchName = Effect.fnUntraced(function* (
  repo: SandboxRepo,
  preferred: string,
  githubToken: Redacted.Redacted<string>,
  failureMessage: string,
  taken: readonly string[],
) {
  const local = (yield* repo.git("for-each-ref --format='%(refname:short)' refs/heads")).output
    .split(/\r?\n/)
    .map((branch) => branch.trim())
    .filter(Boolean);
  const remote = yield* repo.withGitAuth(githubToken, (env) => repo.git(
    `ls-remote --heads origin ${shellQuote(`refs/heads/${preferred}*`)}`,
    { env, failureMessage },
  ));
  return resolveAvailableThreadFeatureBranch(preferred, [...taken, ...local, ...parseGitRemoteHeadNames(remote.stdout)]);
});

const STAGE_ALL = `add --all -- . ${shellQuote(`:(exclude)${WORKSPACE_ARTIFACTS_DIR}`)}`;
const UNSTAGE_ARTIFACTS = `reset -q -- ${shellQuote(WORKSPACE_ARTIFACTS_DIR)}`;

const RECENT_SUBJECTS = "log -n 15 --no-merges --format=%s";
const subjectsFrom = (result: GitResult) => result.exitCode === 0 ? result.stdout.trim() : "";

export const MAX_STEP_OUTPUT_BYTES = 200_000;
const RECORD_STEPS = `
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
step() {
  name=$1 code=1
  shift
  { git "$@" 2> "$dir/err"; echo "$?" > "$dir/code"; } | { head -c ${MAX_STEP_OUTPUT_BYTES}; cat > /dev/null; } | tr -d '\\000' > "$dir/out" &&
    read -r code < "$dir/code"
  {
    printf '%s\\0%s\\0' "$name" "$code"
    cat "$dir/out"
    printf '\\0'
    head -c ${MAX_STEP_OUTPUT_BYTES} "$dir/err" | tr -d '\\000'
    printf '\\0'
  } >> "$dir/steps"
  return "$code"
}`;

const TIME_LIMITED_GIT = `git() {
  timeout -k 5 ${COMMAND_TIMEOUT_SECONDS} git "$@" > "$dir/raw"
  code=$?
  cat "$dir/raw"
  return "$code"
}`;

type CommitStep = "branch" | "status" | "stage" | "unstage" | "stat" | "patch" | "subjects" | "check";

const prepareCommitScript = (expectedBranch: string) => {
  const step = (name: CommitStep, args: string) => `step ${name} ${args}`;
  return `{
  ${step("branch", "branch --show-current")} &&
  [ "$(cat "$dir/out")" = ${shellQuote(expectedBranch)} ] &&
  ${step("status", "status --porcelain")} &&
  [ -s "$dir/out" ] &&
  ${step("stage", STAGE_ALL)} &&
  ${step("unstage", UNSTAGE_ARTIFACTS)} &&
  ${step("stat", "diff --cached --stat")} &&
  ${step("patch", "diff --cached --no-ext-diff --unified=3")} &&
  { ${step("subjects", RECENT_SUBJECTS)} || true; } &&
  ${step("check", "diff --cached --check")}
} || true
cat "$dir/steps"`;
};

function parseSteps<Step extends string>(stdout: string) {
  const fields = stdout.split("\0");
  const steps = new Map<string, GitResult>();
  for (let index = 0; index + 4 < fields.length; index += 4) {
    const [name = "", exitCode, stepStdout = "", stderr] = fields.slice(index, index + 4);
    steps.set(name, {
      exitCode: Number(exitCode),
      stdout: stepStdout,
      output: sandboxCommandOutput({ stdout: stepStdout, stderr }),
    });
  }
  return (name: Step) => steps.get(name);
}

export const prepareCommit = Effect.fn("prepareCommit")(function* (repo: SandboxRepo, expectedBranch: string) {
  const local = `${RECORD_STEPS}\n${prepareCommitScript(expectedBranch)}`;
  const step = parseSteps<CommitStep>(yield* repo.script(`cd ${shellQuote(repo.path)}`, local, undefined));
  for (const name of ["branch", "status", "stage", "unstage", "stat", "patch"] as const) {
    const result = step(name);
    if (result && result.exitCode !== 0) return yield* gitFailure(result.output, repo.redact);
  }
  const text = (name: CommitStep) => step(name)?.stdout.trim() ?? "";
  const check = step("check");
  if (text("branch") === expectedBranch && text("status") && !check) return yield* gitFailure("", repo.redact);
  const diagnostics = repo.redact(check?.output ?? "");
  if (check && check.exitCode !== 0) {
    return yield* new SandboxGitCommandError({ message: "Git validation found whitespace or conflict-marker errors.", diagnostics });
  }
  const subjects = step("subjects");
  return {
    branch: text("branch"),
    hasChanges: Boolean(text("status")),
    status: text("status"),
    diff: [text("stat"), text("patch")].filter(Boolean).join("\n"),
    recentSubjects: subjects ? subjectsFrom(subjects) : "",
    diagnostics: diagnostics || undefined,
  };
});

export const renameBranch = Effect.fn("renameBranch")(function* (repo: SandboxRepo, options: {
  expectedBranch: string;
  preferredBranch: string;
  githubToken: Redacted.Redacted<string>;
  resolveCollisions?: boolean;
  takenBranches?: readonly string[];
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
        options.takenBranches ?? [],
      );
  yield* repo.git(`check-ref-format --branch ${shellQuote(branch)}`);
  yield* repo.git(`branch -m -- ${shellQuote(options.expectedBranch)} ${shellQuote(branch)}`);
  return { branch };
});

type CommitChangesStep = "branch" | "head" | "status" | "stage" | "unstage" | "staged" | "commit" | "after";

interface CommitOptions {
  readonly commitMessage: string;
  readonly authorName: string;
  readonly authorEmail: string;
}

const commitScript = ({ commitMessage, authorName, authorEmail }: CommitOptions) => {
  const step = (name: CommitChangesStep, args: string) => `step ${name} ${args}`;
  const author = `-c user.name=${shellQuote(authorName)} -c user.email=${shellQuote(authorEmail)}`;
  return `${RECORD_STEPS}
${TIME_LIMITED_GIT}
{
  ${step("branch", "branch --show-current")} &&
  branch=$(cat "$dir/out") &&
  ${step("head", "rev-parse HEAD")} &&
  ${step("status", "status --porcelain")} &&
  [ -s "$dir/out" ] &&
  [ -n "$branch" ] &&
  ${step("stage", STAGE_ALL)} &&
  ${step("unstage", UNSTAGE_ARTIFACTS)} &&
  ${step("staged", "diff --cached --name-only")} &&
  [ -s "$dir/out" ] &&
  ${step("commit", `${author} commit -m ${shellQuote(commitMessage)}`)} &&
  ${step("after", "rev-parse HEAD")}
} || true
cat "$dir/steps"`;
};

export const commitChanges = Effect.fn("commitChanges")(function* (repo: SandboxRepo, options: CommitOptions) {
  const step = parseSteps<CommitChangesStep>(
    yield* repo.script(`cd ${shellQuote(repo.path)}`, commitScript(options), undefined, COMMIT_TIMEOUT_SECONDS),
  );
  const completed = Effect.fnUntraced(function* (name: CommitChangesStep) {
    const result = step(name);
    if (!result) return yield* gitFailure("", repo.redact);
    return (yield* requireSuccess(result, repo.redact)).stdout.trim();
  });
  const branch = yield* completed("branch");
  const head = yield* completed("head");
  if (!(yield* completed("status"))) return { committed: false, commitSha: head, diagnostics: undefined };
  if (!branch) return yield* new SandboxGitError({ message: "The sandbox repository is not on a named branch." });
  for (const name of ["stage", "unstage", "staged"] as const) yield* completed(name);

  const commit = step("commit");
  if (!commit) return yield* new SandboxNoChangesError({ message: "There are no staged sandbox changes to commit." });
  const diagnostics = repo.redact(commit.output);
  if (commit.exitCode !== 0) {
    return yield* new SandboxGitCommandError({ message: "Git validation or commit hooks rejected the commit.", diagnostics });
  }
  return { committed: true, commitSha: yield* completed("after"), diagnostics: diagnostics || undefined };
});

export const inspectRepo = Effect.fn("inspectRepo")(function* (repo: SandboxRepo) {
  const [branch, commitSha, status] = yield* Effect.all([
    currentBranch(repo),
    headSha(repo),
    repo.git("status --porcelain"),
  ], { concurrency: "unbounded" });
  return { branch, commitSha, hasChanges: Boolean(status.output.trim()) };
});

export interface PushTarget {
  readonly remoteUrl: string;
  readonly remoteBranch: string;
}

type PushStep = "branch" | "commit" | "before" | "push" | "after";

const pushScript = (path: string, target?: PushTarget) => {
  const step = (name: PushStep, args: string) => `step ${name} ${args}`;
  const remote = shellQuote(target?.remoteUrl ?? "origin");
  const inspectRemote = `ls-remote --heads ${remote} "$destination"`;
  const setUpstream = `{
    git config --replace-all "branch.$branch.remote" origin &&
    git config --replace-all "branch.$branch.merge" "$destination" ||
    true
  } &&`;
  return `(
cd ${shellQuote(path)}
${RECORD_STEPS}
${TIME_LIMITED_GIT}
{
  ${step("branch", "branch --show-current")} &&
  branch=$(cat "$dir/out") &&
  [ -n "$branch" ] &&
  ${step("commit", 'rev-parse "refs/heads/$branch"')} &&
  commit=$(cat "$dir/out") &&
  destination=${target ? shellQuote(`refs/heads/${target.remoteBranch}`) : '"refs/heads/$branch"'} &&
  ${step("before", inspectRemote)} &&
  { read -r published _ < "$dir/out" || true; } &&
  [ "$published" != "$commit" ] &&
  ${step("push", `push ${remote} "$commit:$destination"`)} &&
  ${target ? "" : setUpstream}
  ${step("after", inspectRemote)}
} || true
cat "$dir/steps"
)`;
};

const MAX_KNOWN_BRANCHES = 100;
export const FETCH_KNOWN_BRANCHES = `fetch_known_branches() {
  tracking="refs/remotes/$1"
  known=$(git for-each-ref --count=${MAX_KNOWN_BRANCHES + 1} --format='%(refname)' "$tracking")
  if [ "$(git config --get-all "remote.$1.fetch")" = "+refs/heads/*:$tracking/*" ] && [ "$(printf '%s\\n' "$known" | wc -l)" -le ${MAX_KNOWN_BRANCHES} ]; then
    printf '%s\\n' "$tracking/$2" "$known"
    git for-each-ref --format='%(upstream)' "$(git symbolic-ref -q HEAD || echo HEAD)"
  fi | while read -r ref; do
    case "$ref" in "$tracking"/?*) printf '+refs/heads/%s*:%s*\\n' "\${ref#"$tracking"/}" "$ref" ;; esac
  done | git fetch --prune --stdin "$1"
}`;

const recordRemoteHead = (repo: SandboxRepo, target: PushTarget, revision: string) =>
  repo.git(`update-ref ${shellQuote(`refs/remotes/autopr-pushed/${target.remoteBranch}`)} ${shellQuote(revision)}`);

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
  const step = parseSteps<PushStep>(
    yield* repo.script(pushScript(repo.path, options.target), "", options.githubToken, PUSH_TIMEOUT_SECONDS),
  );
  const completed = Effect.fnUntraced(function* (name: PushStep, failureMessage?: string) {
    const result = step(name);
    if (!result) return yield* gitFailure("", repo.redact);
    return (yield* requireSuccess(result, repo.redact, failureMessage)).stdout.trim();
  });
  const remoteHead = (name: "before" | "after") =>
    Effect.map(completed(name, "Could not inspect the remote branch."), (heads) => heads.split(/\s+/)[0] || undefined);

  const branch = yield* completed("branch");
  if (!branch) return yield* new SandboxGitError({ message: "The sandbox repository is not on a named branch." });
  const commitSha = yield* completed("commit");
  const recordPushed = options.target ? recordRemoteHead(repo, options.target, commitSha) : Effect.void;
  const remoteSha = yield* remoteHead("before");
  if (remoteSha === commitSha) {
    yield* recordPushed;
    return { commitSha, remoteSha, pushed: false, alreadyPushed: true };
  }

  yield* completed("push", "Could not push the thread branch.");
  const pushedSha = yield* remoteHead("after");
  if (pushedSha !== commitSha) {
    return yield* new SandboxGitCommandError({
      message: "Git did not publish the expected thread commit.",
      diagnostics: `Expected ${commitSha}, found ${pushedSha ?? "no remote branch"}.`,
    });
  }
  yield* recordPushed;
  return { commitSha, remoteSha: pushedSha, pushed: true, alreadyPushed: false };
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
  const [count, commits, baseSubjects, stat, patch, template] = yield* Effect.all([
    repo.git(`rev-list --count ${range}`),
    repo.git(`log --format='%h %s' ${range}`),
    repo.git(`${RECENT_SUBJECTS} ${shellQuote(remoteBase)}`, { allowFailure: true }),
    repo.git(`diff --stat ${mergeRange}`),
    repo.git(`diff --no-ext-diff --unified=3 ${mergeRange}`),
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
    baseSubjects: subjectsFrom(baseSubjects),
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

  const fetched = yield* repo.withGitAuth(options.githubToken, (env) => repo.run(
    options.target
      ? `git fetch ${shellQuote(options.target.remoteUrl)} ${shellQuote(`refs/heads/${options.target.remoteBranch}`)}`
      : `${FETCH_KNOWN_BRANCHES}\nfetch_known_branches origin`,
    { env },
  ));
  yield* requireSuccess(fetched, repo.redact);
  if (options.target) yield* recordRemoteHead(repo, options.target, "FETCH_HEAD");
  yield* repo.git(`merge --ff-only ${shellQuote(options.target ? "FETCH_HEAD" : "@{upstream}")}`);
  return { branch: current, commitSha: yield* headSha(repo) };
});
