import "@tanstack/react-start/server-only";

import { keepSandboxAwake, Sandboxes, shellQuote } from "@autopr/agent/sandbox";
import { api } from "@autopr/backend/convex/_generated/api";
import { activeRun } from "@autopr/shared/thread-run";
import { Effect, Predicate } from "effect";
import { nanoid } from "nanoid";

import { stopAgentRun } from "#/lib/agent-run-stop-server";
import type { ThreadParams } from "#/lib/agent-turn-start-server";
import { ApiError, loadThread, resolveThreadWorkspace, threadSandbox } from "#/lib/api-route-server";
import { ConvexServer } from "#/lib/convex-server";
import { openSandboxRepo } from "#/lib/sandbox-git-server";
import { runThreadGitWorkflow } from "#/lib/thread-git-workflow-server";

const openThreadRepo = Effect.fn("openThreadRepo")(function* (params: ThreadParams) {
  const { project, thread } = yield* loadThread(params);
  const sandbox = yield* threadSandbox(thread);
  yield* ConvexServer.use((convex) =>
    convex.mutation(api.threads.reserveThreadSandbox, { threadId: thread.threadId, sandboxId: sandbox.sandboxId }));
  const workspace = yield* resolveThreadWorkspace(thread);
  const machine = yield* Sandboxes.use((sandboxes) => sandboxes.connect(sandbox));
  yield* keepSandboxAwake(machine.sandbox);
  const repo = yield* openSandboxRepo({ ...sandbox, path: workspace.worktreePath });
  return { project, thread, sandbox, workspace, repo };
});

const LOCK_FILES = ["package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock", "Cargo.lock", "go.sum", "poetry.lock", "uv.lock", "Gemfile.lock", "composer.lock"];
const WITHOUT_LOCK_FILES = [".", ...LOCK_FILES.map((name) => `:(exclude,glob)**/${name}`)].map(shellQuote).join(" ");

export function diffScript(baseBranch: string, path?: string) {
  const git = path ? "git --literal-pathspecs" : "git";
  const listed = path ? shellQuote(path) : ".";
  const shown = path ? shellQuote(path) : WITHOUT_LOCK_FILES;
  return [
    `base=$(git merge-base HEAD ${shellQuote(`refs/remotes/origin/${baseBranch}`)} 2>/dev/null || git rev-parse HEAD)`,
    `untracked=$(${git} ls-files --others --exclude-standard -- ${listed})`,
    `if [ -n "$untracked" ]; then echo "Untracked files:"; echo "$untracked"; echo; fi`,
    `${git} diff --stat "$base" -- ${listed}`,
    "echo",
    `${git} diff "$base" -- ${shown}`,
    `${git} ls-files --others --exclude-standard -z -- ${shown} | xargs -0 -r -n1 git diff --no-index -- /dev/null || true`,
  ].join("\n");
}

export const readThreadDiff = Effect.fn("readThreadDiff")(function* (params: ThreadParams, path?: string) {
  const { repo, workspace } = yield* openThreadRepo(params);
  return (yield* repo.run(diffScript(workspace.baseBranch, path))).output;
}, Effect.scoped);

export const stopThreadTurn = Effect.fn("stopThreadTurn")(function* (params: ThreadParams) {
  const { thread } = yield* loadThread(params);
  const running = activeRun(thread);
  if (!running) return false;
  yield* stopAgentRun({ ...params, runId: running.runId }).pipe(
    Effect.catchIf((error) => error instanceof ApiError && error.code === "AGENT_RUN_NOT_FOUND", () => Effect.void),
  );
  return true;
});

export const shipThreadPullRequest = Effect.fn("shipThreadPullRequest")(function* (
  params: ThreadParams,
  draft: boolean,
) {
  const convex = yield* ConvexServer;
  const { project, thread, sandbox, repo } = yield* openThreadRepo(params);
  const dirty = Boolean((yield* repo.git("status --porcelain")).output.trim());
  const hasPullRequest = thread.pullRequest !== undefined;
  const response = yield* runThreadGitWorkflow({
    request: new Request("https://autopr.invalid/pilot"),
    project,
    thread,
    sandbox,
    input: {
      operationId: nanoid(),
      action: hasPullRequest
        ? dirty ? "commit_push" : "push"
        : dirty ? "commit_push_create_pr" : "push_create_pr",
      pullRequestDraft: draft,
      requireIdle: true,
    },
  });
  const body: unknown = yield* Effect.promise(() => response.json().catch(() => null));
  const field = (name: string) => Predicate.hasProperty(body, name) ? body[name] : undefined;
  if (!response.ok || field("status") === "failed") {
    const error = field("error");
    const message = Predicate.hasProperty(error, "message") && Predicate.isString(error.message)
      ? error.message
      : Predicate.isString(error) ? error : "The Git operation failed.";
    return yield* new ApiError({ status: 409, code: "GIT_OPERATION_FAILED", message });
  }
  const latest = yield* convex.query(api.threads.get, { threadId: thread.threadId });
  const status = field("status");
  return latest?.pullRequest
    ? `Pull request #${latest.pullRequest.number} for "${thread.title}" is ${hasPullRequest ? "updated" : "open"}: ${latest.pullRequest.url}`
    : `Pushed "${thread.title}". The Git operation status is ${Predicate.isString(status) ? status : "unknown"}.`;
}, Effect.scoped);
