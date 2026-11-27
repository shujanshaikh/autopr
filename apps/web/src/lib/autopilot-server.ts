import "@tanstack/react-start/server-only";

import { shellQuote } from "@autopr/agent/sandbox";
import { api } from "@autopr/backend/convex/_generated/api";
import type { Doc } from "@autopr/backend/convex/_generated/dataModel";
import { type AutopilotWakeMetadata, parsePullRequestKey } from "@autopr/backend/convex/lib/autopilot";
import { Cause, Effect, Layer } from "effect";
import { HttpServerRequest } from "effect/http";
import { nanoid } from "nanoid";

import { startThreadAgentTurn } from "#/lib/agent-turn-start-server";
import { ApiError, readySandbox, resolveThreadWorkspace } from "#/lib/api-route-server";
import { autopilotWakeText, observePullRequest, type PullRequestSnapshot } from "#/lib/autopilot-wake";
import { ConvexServer } from "#/lib/convex-server";
import { GithubApi } from "#/lib/github-api";
import { GithubApp } from "#/lib/github-oauth-server";
import { summarizePullRequestChecks } from "#/lib/pull-request-ci";
import { openSandboxRepo } from "#/lib/sandbox-git-server";
import { runThreadGitWorkflow } from "#/lib/thread-git-workflow-server";
import { WorkOSSession } from "#/lib/workos-session";

export interface AutopilotPullRequest {
  readonly repository: string;
  readonly number: number;
}

export interface AutopilotRunFinished {
  readonly threadId: string;
  readonly authorId: string;
  readonly pullRequestKey: string;
  readonly runId: string;
  readonly automatic: boolean;
}

const autopilotRequest = () => new Request("https://autopr.invalid/autopilot");

const actingAs = <RS>(session: Layer.Layer<WorkOSSession, never, RS>) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(
    Effect.provide(ConvexServer.layer.pipe(Layer.provideMerge(session))),
    Effect.provideService(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(autopilotRequest())),
  );

const repositoryCoordinates = (repository: string) => {
  const [owner = "", repo = ""] = repository.split("/");
  return { owner, repo };
};

const loadSnapshot = Effect.fn("autopilot.loadSnapshot")(function* (target: AutopilotPullRequest) {
  const github = yield* GithubApi;
  const token = yield* GithubApp.use((app) => app.pullRequestReadToken(target.repository));
  const { owner, repo } = repositoryCoordinates(target.repository);
  const detail = yield* github.pullRequestDetail(token, owner, repo, target.number);
  const [checks, timeline, unresolvedReviewThreads] = yield* Effect.all([
    github.pullRequestChecks(token, owner, repo, detail.headSha),
    github.pullRequestTimeline(token, owner, repo, target.number),
    github.unresolvedReviewThreads(token, owner, repo, target.number),
  ], { concurrency: "unbounded" });
  return { detail, checks: summarizePullRequestChecks(checks), timeline, unresolvedReviewThreads } satisfies PullRequestSnapshot;
});

const fetchBaseBranch = Effect.fn("autopilot.fetchBaseBranch")(function* (project: Doc<"projects">, thread: Doc<"threads">, base: string) {
  const sandbox = yield* readySandbox(project);
  const workspace = yield* resolveThreadWorkspace(project.projectId, thread);
  const repo = yield* openSandboxRepo({ ...sandbox, path: workspace.worktreePath });
  const token = yield* GithubApp.use((app) => app.repositoryTokenForFullName(project.repoFullName));
  yield* repo.withGitAuth(token, (env) => repo.git(
    `fetch origin ${shellQuote(`+refs/heads/${base}:refs/remotes/origin/${base}`)}`,
    { env, failureMessage: `Could not fetch ${base}.` },
  ));
});

const wakeThread = Effect.fn("autopilot.wakeThread")(function* (threadId: string, snapshot: PullRequestSnapshot) {
  const convex = yield* ConvexServer;
  const thread = yield* convex.query(api.threads.get, { threadId });
  if (!thread?.autopilot?.enabled) return;
  const observed = observePullRequest(snapshot, thread.autopilot.feedbackCursor);
  const decision = yield* convex.mutation(api.autopilot.observe, {
    threadId,
    headSha: observed.headSha,
    readiness: observed.readiness,
    candidates: observed.candidates,
  });
  if (decision.action !== "start") return;

  const { wake } = decision;
  const settle = (outcome: { status: "started"; runId: string } | { status: "busy" } | { status: "failed" }) =>
    convex.mutation(api.autopilot.settleWake, { threadId, key: wake.key, outcome });
  const project = yield* convex.query(api.projects.get, { projectId: thread.projectId });
  if (!project) return yield* settle({ status: "failed" });
  if (wake.kind === "conflict") {
    yield* fetchBaseBranch(project, thread, snapshot.detail.baseRef).pipe(
      Effect.catchCause((cause) => Effect.logWarning("Autopilot could not fetch the base branch", Cause.squash(cause))),
    );
  }

  const metadata: AutopilotWakeMetadata = { autopilot: { kind: wake.kind, headSha: observed.headSha } };
  const started = yield* startThreadAgentTurn(autopilotRequest(), { projectId: thread.projectId, threadId }, {
    message: {
      id: nanoid(),
      role: "user",
      parts: [{ type: "text", text: autopilotWakeText(wake.kind, snapshot, observed.feedback) }],
      metadata,
    },
  }).pipe(Effect.result);
  if (started._tag === "Success") return yield* settle({ status: "started", runId: started.success.runId });

  const failure = started.failure;
  if (failure instanceof ApiError && failure.code === "AGENT_RUN_ACTIVE") return yield* settle({ status: "busy" });
  yield* Effect.logWarning("Autopilot could not start a turn", failure);
  yield* settle({ status: "failed" });
});

const wakeThreadAs = (authorId: string, threadId: string, snapshot: PullRequestSnapshot) =>
  wakeThread(threadId, snapshot).pipe(
    actingAs(WorkOSSession.layerOwner(authorId)),
    Effect.catchCause((cause) => Cause.hasInterruptsOnly(cause)
      ? Effect.failCause(cause)
      : Effect.logError("Autopilot could not wake the thread", Cause.squash(cause))),
  );

export const runAutopilotForPullRequest = Effect.fn("runAutopilotForPullRequest")(function* (target: AutopilotPullRequest) {
  const threads = yield* ConvexServer.use((convex) => convex.query(api.autopilot.threadsForPullRequest, target)).pipe(
    actingAs(WorkOSSession.layerServer),
  );
  if (threads.length === 0) return;
  const snapshot = yield* loadSnapshot(target);
  yield* Effect.forEach(threads, (thread) => wakeThreadAs(thread.authorId, thread.threadId, snapshot), { discard: true });
});

const publishAutomaticTurn = Effect.fn("autopilot.publishAutomaticTurn")(function* (finished: AutopilotRunFinished) {
  const convex = yield* ConvexServer;
  const thread = yield* convex.query(api.threads.get, { threadId: finished.threadId });
  const project = thread && (yield* convex.query(api.projects.get, { projectId: thread.projectId }));
  if (!thread || !project) return;
  const response = yield* runThreadGitWorkflow({
    request: autopilotRequest(),
    project,
    thread,
    sandbox: yield* readySandbox(project),
    input: { operationId: `autopilot-${finished.runId}`, action: "commit_push" },
  });
  if (!response.ok) yield* Effect.logWarning("Autopilot did not publish the turn", response.status, yield* Effect.promise(() => response.text()));
});

export const runAutopilotAfterRun = Effect.fn("runAutopilotAfterRun")(function* (finished: AutopilotRunFinished) {
  if (finished.automatic) {
    yield* publishAutomaticTurn(finished).pipe(
      actingAs(WorkOSSession.layerOwner(finished.authorId)),
      Effect.catchCause((cause) => Cause.hasInterruptsOnly(cause)
        ? Effect.failCause(cause)
        : Effect.logError("Autopilot could not publish the turn", Cause.squash(cause))),
    );
  }
  const snapshot = yield* loadSnapshot(parsePullRequestKey(finished.pullRequestKey));
  yield* wakeThreadAs(finished.authorId, finished.threadId, snapshot);
});
