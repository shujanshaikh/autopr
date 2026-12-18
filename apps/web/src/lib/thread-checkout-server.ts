import "@tanstack/react-start/server-only";

import { shellQuote } from "@autopr/agent/sandbox";
import type { Doc } from "@autopr/backend/convex/_generated/dataModel";
import type { ProjectRecord } from "@autopr/backend/convex/lib/projectListRow";
import { awaitsForkedMachine } from "@autopr/backend/convex/lib/threadWorktree";
import { TURN_SNAPSHOT_REFS } from "@autopr/shared/thread-diff";
import { Effect, Option, type Redacted } from "effect";

import { GithubApi } from "#/lib/github-api";
import { currentUserGithubToken } from "#/lib/github-oauth-server";
import { SandboxGitError, type SandboxRepo } from "#/lib/sandbox-git-server";

const SETUP_SCRIPT = ".autopr/setup.sh";
const PREPARED_BRANCH = "autopr.threadBranch";

export const setupScriptHash = (repo: SandboxRepo, baseBranch: string) =>
  repo.git(`rev-parse --verify --quiet ${shellQuote(`refs/remotes/origin/${baseBranch}:${SETUP_SCRIPT}`)}`, { allowFailure: true })
    .pipe(Effect.map((result) => result.exitCode === 0 ? result.output.trim() : "none"));

const SYNC_BASE = `
if [ -d "$path/.git" ]; then
  cd "$path"
  git remote set-branches origin '*'
  git fetch -q --no-tags --force origin "+refs/heads/$base:refs/remotes/origin/$base"
else
  git clone -q --branch "$base" --single-branch -- "$url" "$path"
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
    *) exit "$found" ;;
  esac
fi`;

const FIND_FORKED_BRANCH = `
if [ "$from" = base ] && [ -n "$source" ] && [ -z "$(git config --get ${PREPARED_BRANCH})" ]; then
  found=0
  git ls-remote --exit-code --heads origin "refs/heads/$source" >/dev/null || found=$?
  case "$found" in
    0)
      git fetch -q --no-tags --force origin "+refs/heads/$source:refs/remotes/origin/$source"
      start="refs/remotes/origin/$source" from=source-branch ;;
    2) ;;
    *) exit "$found" ;;
  esac
fi`;

const KEEP_FORKED_FILES = `
if [ "$from" = base ] && [ -n "$(git config --get ${PREPARED_BRANCH})" ]; then
  from=copied
  for ref in $(git for-each-ref --format='%(refname)' ${TURN_SNAPSHOT_REFS}); do
    taken="\${ref##*/}"
    case "$taken" in *[!0-9]*) continue ;; esac
    if [ "$taken" -gt "$replied" ] && { [ "$from" = copied ] || [ "$taken" -lt "\${snapshot##*/}" ]; }; then
      snapshot="$ref" from=rewound
    fi
  done
  if [ "$from" = rewound ]; then
    git checkout -q -f --no-track --ignore-other-worktrees -B "$feature" "$snapshot"
    git clean -fdq
    git reset -q "$snapshot^"
  else
    git branch -q -f --no-track "$feature" HEAD
    git symbolic-ref HEAD "refs/heads/$feature"
  fi
  git config ${PREPARED_BRANCH} "$feature"
fi`;

const FETCH_PULL_REQUEST = `
cd "$path"
if git remote get-url "$remote" >/dev/null 2>&1; then git remote set-url "$remote" "$head_url"; else git remote add "$remote" "$head_url"; fi
git fetch -q --no-tags --force "$remote" "+refs/heads/$head_branch:refs/remotes/$remote/$head_branch"
start="refs/remotes/$remote/$head_branch" upstream="refs/remotes/$remote/$head_branch" from=pull-request`;

const RESUME = `
if [ "$from" = resumed ]; then git checkout -q "$feature"; fi`;

const START_BRANCH = `
case "$from" in resumed|copied|rewound) ;; *)
  if [ -n "$(git status --porcelain)" ]; then rm -f "$(git rev-parse --absolute-git-dir)/autopr-setup.done"; fi
  git reset -q --hard
  git clean -fdq
  git checkout -q --no-track --ignore-other-worktrees -B "$feature" "$start"
  if [ -n "$upstream" ]; then git branch -q --set-upstream-to="$upstream"; else git branch -q --unset-upstream 2>/dev/null || true; fi
  git config ${PREPARED_BRANCH} "$feature" ;;
esac`;

const REPORT = `
head=$(git rev-parse HEAD)
setup=$(git rev-parse --verify --quiet "refs/remotes/origin/$base:${SETUP_SCRIPT}") || setup=none
tracking=$(git rev-parse --abbrev-ref --symbolic-full-name '@{upstream}' 2>/dev/null) || tracking=
printf '\\nautopr-checkout %s %s %s %s\\n' "$from" "$head" "$setup" "$tracking"`;

const REPORT_LINE = /^autopr-checkout (\S+) ([0-9a-f]+) (\S+) (.*)$/m;

const assignments = (values: Record<string, string>) =>
  Object.entries(values).map(([name, value]) => `${name}=${shellQuote(value)}`).join("\n");

const pullRequestStart = Effect.fnUntraced(function* (
  project: ProjectRecord,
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
      remote: 'cd "$path"',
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

function forkNote(
  from: string,
  fork: NonNullable<Doc<"threads">["forkedFrom"]>,
  { baseBranch, featureBranch }: { baseBranch: string; featureBranch: string },
) {
  const copied = `The user forked this thread from another one, which keeps its own machine and branch. This machine is a copy of that machine, on the new branch ${featureBranch}; programs that were running there are not running here.`;
  switch (from) {
    case "copied": return fork.laterTurns
      ? `${copied} The files could not be rewound to the last reply above, so they may include later changes. Tell the user.`
      : `${copied} Its uncommitted changes are here too.`;
    case "rewound": return `${copied} The files are as they were after the last reply above, with that work's uncommitted changes.`;
    case "source-branch": return `The user forked this thread from another one whose machine no longer exists, so this machine starts from that thread's pushed branch ${fork.branch}. Changes that were never pushed are missing, and the branch may include work from after the last reply above. Tell the user if that matters for this task.`;
    case "base": return `The user forked this thread from another one whose machine no longer exists and whose branch is not on origin, so this machine starts from ${baseBranch} without that work. Tell the user.`;
    default: return undefined;
  }
}

export const renameCheckedOutBranch = (repo: SandboxRepo, from: string, to: string) =>
  repo.git(`branch -M -- ${shellQuote(from)} ${shellQuote(to)} && git config ${PREPARED_BRANCH} ${shellQuote(to)}`);

export const checkoutThreadBranch = Effect.fn("checkoutThreadBranch")(function* (
  repo: SandboxRepo,
  project: ProjectRecord,
  thread: Doc<"threads">,
  { baseBranch, featureBranch }: { baseBranch: string; featureBranch: string },
  token: Redacted.Redacted<string> | undefined,
) {
  const variables = `${assignments({ path: repo.path, url: project.cloneUrl, base: baseBranch, feature: featureBranch })}
start="refs/remotes/origin/$base" upstream= from=base`;
  const run = Effect.fnUntraced(function* (remote: string, local: string, scriptToken: Redacted.Redacted<string> | undefined) {
    const report = REPORT_LINE.exec(yield* repo.script(`${variables}\n${remote}`, `${local}\n${REPORT}`, scriptToken));
    if (!report) return yield* new SandboxGitError({ message: "The thread machine did not report its checkout." });
    const [, from = "", headSha = "", setupHash = "", upstreamBranch] = report;
    return { from, headSha, setupHash, upstreamBranch: upstreamBranch || undefined };
  });

  const fork = awaitsForkedMachine(thread);
  if (fork) {
    const source = assignments({ source: fork.branch ?? "", replied: String(Math.trunc(fork.repliedAt)) });
    const checkedOut = yield* run(`${source}${SYNC_BASE}${FIND_FORKED_BRANCH}`, `${RESUME}${KEEP_FORKED_FILES}${START_BRANCH}`, token);
    return { ...checkedOut, note: forkNote(checkedOut.from, fork, { baseBranch, featureBranch }) };
  }

  if (thread.pullRequest?.imported) {
    const checkedOut = yield* run(SYNC_BASE, RESUME, token);
    if (checkedOut.from === "resumed") return { ...checkedOut, note: undefined };
    const start = yield* pullRequestStart(project, thread, thread.pullRequest.number, baseBranch);
    return { ...yield* run(start.remote, START_BRANCH, start.token), note: start.note };
  }

  const mayBePushed = thread.headSha || thread.upstreamBranch || thread.pullRequest?.branch === featureBranch;
  const checkedOut = yield* run(mayBePushed ? `${SYNC_BASE}${FIND_PUSHED_BRANCH}` : SYNC_BASE, `${RESUME}${START_BRANCH}`, token);
  const notes: Record<string, string | undefined> = {
    unpushed: thread.pullRequest || thread.upstreamBranch
      ? `The branch ${featureBranch} no longer exists on origin, usually because its pull request was merged, so this machine starts it again from ${baseBranch}. Tell the user if that matters for this task.`
      : `The branch ${featureBranch} was never pushed, so this machine starts it again from ${baseBranch} without that work. Tell the user.`,
    restored: thread.headSha
      ? `The branch ${featureBranch} was restored from origin; changes that were never pushed are not on this machine. Tell the user if that matters for this task.`
      : undefined,
  };
  return { ...checkedOut, note: notes[checkedOut.from] };
});
