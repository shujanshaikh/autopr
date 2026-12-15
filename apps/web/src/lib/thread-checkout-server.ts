import "@tanstack/react-start/server-only";

import { SANDBOX_HOME, shellQuote } from "@autopr/agent/sandbox";
import type { Doc } from "@autopr/backend/convex/_generated/dataModel";
import { Effect, Option, type Redacted } from "effect";

import { GithubApi } from "#/lib/github-api";
import { currentUserGithubToken } from "#/lib/github-oauth-server";
import { SandboxGitError, type GitScript, type SandboxRepo } from "#/lib/sandbox-git-server";

const SETUP_SCRIPT = ".autopr/setup.sh";
const PREPARED_BRANCH = "autopr.threadBranch";

const CLONE_FAILED = 81;
const ORIGIN_CHECK_FAILED = 82;
const FAILURES = {
  [CLONE_FAILED]: "Could not clone the repository onto the thread machine.",
  [ORIGIN_CHECK_FAILED]: "Could not check origin for the thread's branch.",
};

export const setupScriptHash = (repo: SandboxRepo, baseBranch: string) =>
  repo.git(`rev-parse --verify --quiet ${shellQuote(`refs/remotes/origin/${baseBranch}:${SETUP_SCRIPT}`)}`, { allowFailure: true })
    .pipe(Effect.map((result) => result.exitCode === 0 ? result.output.trim() : "none"));

const SYNC_BASE = `
start="refs/remotes/origin/$base" upstream= from=base
if [ -d "$path/.git" ]; then
  cd "$path"
  git remote set-branches origin '*'
  git fetch -q --no-tags --force origin "+refs/heads/$base:refs/remotes/origin/$base"
else
  git clone -q --branch "$base" --single-branch -- "$url" "$path" || exit ${CLONE_FAILED}
  cd "$path"
  git remote set-branches origin '*'
fi
if [ "$(git config --get ${PREPARED_BRANCH})" = "$feature" ]; then from=resumed; fi`;

const FIND_PUSHED_BRANCH = `
if [ "$from" = base ]; then
  found=0
  git ls-remote --exit-code --heads origin "refs/heads/$feature" >/dev/null || found=$?
  case "$found" in
    0)
      git fetch -q --no-tags --force origin "+refs/heads/$feature:refs/remotes/origin/$feature"
      start="refs/remotes/origin/$feature" upstream="refs/remotes/origin/$feature" from=restored ;;
    2) from=unpushed ;;
    *) exit ${ORIGIN_CHECK_FAILED} ;;
  esac
fi`;

const FETCH_PULL_REQUEST = `
cd "$path"
if git remote get-url "$remote" >/dev/null 2>&1; then git remote set-url "$remote" "$head_url"; else git remote add "$remote" "$head_url"; fi
git fetch -q --no-tags --force "$remote" "+refs/heads/$head_branch:refs/remotes/$remote/$head_branch"
start="refs/remotes/$remote/$head_branch" upstream="refs/remotes/$remote/$head_branch" from=pull-request`;

const START_FROM_BASE = `
cd "$path"
start="refs/remotes/origin/$base" upstream= from=base`;

const RESUME = `
if [ "$from" = resumed ]; then git checkout -q "$feature"; fi`;

const START_BRANCH = `
if [ "$from" != resumed ]; then
  if [ -n "$(git status --porcelain)" ]; then rm -f "$(git rev-parse --absolute-git-dir)/autopr-setup.done"; fi
  git reset -q --hard
  git clean -fdq
  git checkout -q --no-track --ignore-other-worktrees -B "$feature" "$start"
  if [ -n "$upstream" ]; then git branch -q --set-upstream-to="$upstream"; else git branch -q --unset-upstream 2>/dev/null || true; fi
  git config ${PREPARED_BRANCH} "$feature"
fi`;

const REPORT = `
head=$(git rev-parse HEAD)
setup=$(git rev-parse --verify --quiet "refs/remotes/origin/$base:${SETUP_SCRIPT}") || setup=none
tracking=$(git rev-parse --abbrev-ref --symbolic-full-name '@{upstream}' 2>/dev/null) || tracking=
printf '\\nautopr-checkout %s %s %s %s\\n' "$from" "$head" "$setup" "$tracking"`;

const REPORT_LINE = /^autopr-checkout (\S+) ([0-9a-f]+) (\S+) (.*)$/m;

const assignments = (values: Record<string, string>) =>
  Object.entries(values).map(([name, value]) => `${name}=${shellQuote(value)}`).join("\n");

function startNote(from: string, { baseBranch, featureBranch }: CheckoutTarget) {
  if (from === "unpushed") {
    return `The branch ${featureBranch} was never pushed, so this machine starts it again from ${baseBranch} without that work. Tell the user.`;
  }
  if (from === "restored") {
    return `The branch ${featureBranch} was restored from origin; changes that were never pushed are not on this machine. Tell the user if that matters for this task.`;
  }
  return undefined;
}

const pullRequestStart = Effect.fnUntraced(function* (
  project: Doc<"projects">,
  thread: Doc<"threads">,
  pullRequestNumber: number,
  baseBranch: string,
) {
  const token = yield* currentUserGithubToken;
  const pullRequest = yield* GithubApi.use((github) => github.resolvePullRequest(token, project.repoOwner, project.repoName, pullRequestNumber)).pipe(
    Effect.map(Option.some),
    Effect.catchIf((error) => error._tag === "GithubApiError" && error.status === 410, () => Effect.succeedNone),
  );
  if (Option.isNone(pullRequest) || !pullRequest.value.head.branchAvailable) {
    return {
      remote: START_FROM_BASE,
      token: undefined,
      note: `The pull request's head branch no longer exists on GitHub, so this machine starts from ${baseBranch}. Tell the user.`,
    };
  }
  const { repositoryFullName, branch } = pullRequest.value.head;
  return {
    remote: `${assignments({
      remote: `autopr-pr-${pullRequestNumber}`,
      head_url: `https://github.com/${repositoryFullName}.git`,
      head_branch: branch,
    })}${FETCH_PULL_REQUEST}`,
    token,
    note: thread.headSha
      ? "This machine starts from the pull request's current head; changes that were never pushed are not on this machine. Tell the user if that matters for this task."
      : undefined,
  };
});

export interface CheckoutTarget {
  readonly worktreePath: string;
  readonly baseBranch: string;
  readonly featureBranch: string;
}

export const checkoutThreadBranch = Effect.fn("checkoutThreadBranch")(function* (
  repo: SandboxRepo,
  project: Doc<"projects">,
  thread: Doc<"threads">,
  target: CheckoutTarget,
  token: Redacted.Redacted<string> | undefined,
) {
  const { worktreePath, baseBranch, featureBranch } = target;
  const cwd = worktreePath.slice(0, worktreePath.lastIndexOf("/")) || SANDBOX_HOME;
  const variables = assignments({ path: worktreePath, url: project.cloneUrl, base: baseBranch, feature: featureBranch });
  const run = Effect.fnUntraced(function* (script: GitScript, scriptToken: Redacted.Redacted<string> | undefined) {
    const result = yield* repo.script(
      { remote: `${variables}\n${script.remote}`, local: `${script.local}\n${REPORT}` },
      { cwd, token: scriptToken, failures: FAILURES },
    );
    const report = REPORT_LINE.exec(result.stdout);
    if (!report) return yield* new SandboxGitError({ message: "The thread machine did not report its checkout." });
    const [, from = "", headSha = "", setupHash = "", upstreamBranch] = report;
    return { from, headSha, setupHash, upstreamBranch: upstreamBranch || undefined };
  });

  const imported = thread.pullRequest?.imported ? thread.pullRequest.number : undefined;
  const mayBePushed = thread.featureBranch && (thread.headSha || thread.upstreamBranch || thread.pullRequest?.branch === thread.featureBranch);
  const checkedOut = yield* run({
    remote: imported === undefined && mayBePushed ? `${SYNC_BASE}${FIND_PUSHED_BRANCH}` : SYNC_BASE,
    local: imported === undefined ? `${RESUME}${START_BRANCH}` : RESUME,
  }, token);
  if (imported === undefined || checkedOut.from === "resumed") return { ...checkedOut, note: startNote(checkedOut.from, target) };

  const start = yield* pullRequestStart(project, thread, imported, baseBranch);
  return { ...yield* run({ remote: start.remote, local: START_BRANCH }, start.token), note: start.note };
});
