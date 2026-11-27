import "@tanstack/react-start/server-only";

import { shellQuote } from "@autopr/agent/sandbox";
import { api } from "@autopr/backend/convex/_generated/api";
import type { Doc } from "@autopr/backend/convex/_generated/dataModel";
import { autopilotPublishOperationId, type AutopilotWakeMetadata, parsePullRequestKey } from "@autopr/backend/convex/lib/autopilot";
import { isGitLeaseActive } from "@autopr/backend/convex/lib/gitWorkflow";
import { Cause, Effect, Layer } from "effect";
import { HttpServerRequest } from "effect/http";
import { nanoid } from "nanoid";

import { startThreadAgentTurn } from "#/lib/agent-turn-start-server";
import { ApiError, readySandbox, resolveThreadWorkspace } from "#/lib/api-route-server";
import { triggerAutopilotRecheck } from "#/lib/autopilot-trigger";
import { autopilotWakeText, observePullRequest, type PullRequestSnapshot } from "#/lib/autopilot-wake";
import { ConvexServer } from "#/lib/convex-server";
import { GithubApi } from "#/lib/github-api";
import { currentUserGithubToken, GithubApp } from "#/lib/github-oauth-server";
import { summarizePullRequestChecks } from "#/lib/pull-request-ci";
import { openSandboxRepo } from "#/lib/sandbox-git-server";
import { runThreadGitWorkflow } from "#/lib/thread-git-workflow-server";
import { WorkOSSession } from "#/lib/workos-session";

export interface AutopilotPullRequest {
  readonly repository: string;
  readonly number: number;
}

export interface AutopilotCommit {
  readonly repository: string;
  readonly sha: string;
}

export interface AutopilotThread {
  readonly threadId: string;
  readonly authorId: string;
  readonly organizationId?: string;
}

export interface AutopilotRunFinished extends AutopilotThread {
  readonly pullRequestKey: string;
  readonly runId: string;
  readonly assistantMessageId?: string;
  readonly automatic: boolean;
}

const autopilotRequest = () => new Request("https://autopr.invalid/autopilot");

const actingAs = <RS>(session: Layer.Layer<WorkOSSession, never, RS>) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(
    Effect.provide(ConvexServer.layer.pipe(Layer.provideMerge(session))),
    Effect.provideService(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(autopilotRequest())),
  );

const asOwner = (thread: AutopilotThread) => actingAs(WorkOSSession.layerOwner(thread.authorId, thread.organizationId));

const logFailure = (message: string) => <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(
  Effect.catchCause((cause) => Cause.hasInterruptsOnly(cause)
    ? Effect.failCause(cause)
    : Effect.logError(message, Cause.squash(cause))),
);

const repositoryCoordinates = (repository: string) => {
  const [owner = "", repo = ""] = repository.split("/");
  return { owner, repo };
};

const loadSnapshot = Effect.fn("autopilot.loadSnapshot")(function* (target: AutopilotPullRequest) {
  const github = yield* GithubApi;
  const token = yield* currentUserGithubToken;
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

const attemptWake = Effect.fn("autopilot.attemptWake")(function* (threadId: string) {
  const convex = yield* ConvexServer;
  const thread = yield* convex.query(api.threads.get, { threadId });
  if (!thread?.autopilot?.enabled) return;
  const target = parsePullRequestKey(thread.autopilot.pullRequestKey);
  const snapshot = yield* loadSnapshot(target);
  const observed = observePullRequest(snapshot, thread.autopilot.feedbackCursor);
  const decision = yield* convex.mutation(api.autopilot.observe, {
    threadId,
    feedbackCursor: thread.autopilot.feedbackCursor,
    headSha: observed.headSha,
    readiness: observed.readiness,
    candidates: observed.candidates,
  });
  if (observed.readiness.status === "waiting" && observed.readiness.reason === "mergeability") {
    yield* Effect.tryPromise(() => triggerAutopilotRecheck(target, observed.headSha)).pipe(
      Effect.catch((error) => Effect.logWarning("Autopilot could not schedule a mergeability recheck", error)),
    );
  }
  if (decision.action !== "start") return;

  const { wake } = decision;
  const settle = (outcome: "busy" | "failed") => convex.mutation(api.autopilot.settleWake, { threadId, key: wake.key, outcome });
  const project = yield* convex.query(api.projects.get, { projectId: thread.projectId });
  if (!project) return yield* settle("failed");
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
    automatic: { wakeKey: wake.key, feedbackCursor: wake.feedbackCursor },
  }).pipe(Effect.result);
  if (started._tag === "Success") return;

  const failure = started.failure;
  if (failure instanceof ApiError && failure.code === "AUTOPILOT_WAKE_STALE") return;
  if (failure instanceof ApiError && (failure.code === "AGENT_RUN_ACTIVE" || failure.code === "GIT_OPERATION_ACTIVE")) {
    const { idle } = yield* settle("busy");
    return idle ? "retry" as const : undefined;
  }
  yield* Effect.logWarning("Autopilot could not start a turn", failure);
  yield* settle("failed");
});

const wakeThread = (threadId: string) =>
  Effect.flatMap(attemptWake(threadId), (result) => result === "retry" ? Effect.asVoid(attemptWake(threadId)) : Effect.void);

const wakeThreadAs = (thread: AutopilotThread) =>
  wakeThread(thread.threadId).pipe(asOwner(thread), logFailure("Autopilot could not wake the thread"));

export const runAutopilotForPullRequest = Effect.fn("runAutopilotForPullRequest")(function* (target: AutopilotPullRequest) {
  const threads = yield* ConvexServer.use((convex) => convex.query(api.autopilot.threadsForPullRequest, target)).pipe(
    actingAs(WorkOSSession.layerServer),
  );
  yield* Effect.forEach(threads, wakeThreadAs, { discard: true });
});

export const runAutopilotForCommit = Effect.fn("runAutopilotForCommit")(function* (commit: AutopilotCommit) {
  const token = yield* GithubApp.use((app) => app.pullRequestReadToken(commit.repository));
  const { owner, repo } = repositoryCoordinates(commit.repository);
  const numbers = yield* GithubApi.use((github) => github.commitPullRequests(token, owner, repo, commit.sha));
  yield* Effect.forEach(numbers, (number) => runAutopilotForPullRequest({ repository: commit.repository, number }), { discard: true });
});

const publishAutomaticTurn = Effect.fn("autopilot.publishAutomaticTurn")(function* (finished: AutopilotRunFinished) {
  const convex = yield* ConvexServer;
  const operationId = autopilotPublishOperationId(finished.runId);
  const thread = yield* convex.query(api.threads.get, { threadId: finished.threadId });
  const project = thread && (yield* convex.query(api.projects.get, { projectId: thread.projectId }));
  if (!thread || thread.gitMutationId !== operationId || !isGitLeaseActive(thread, Date.now())) return;
  if (!project || !thread.autopilot?.enabled || thread.autopilot.automaticAssistantMessageId !== finished.assistantMessageId) {
    return yield* convex.mutation(api.threads.endGitMutation, { threadId: finished.threadId, mutationId: operationId });
  }
  const response = yield* runThreadGitWorkflow({
    request: autopilotRequest(),
    project,
    thread,
    sandbox: yield* readySandbox(project),
    input: { operationId, action: "commit_push" },
  });
  if (!response.ok) yield* Effect.logWarning("Autopilot did not publish the turn", response.status, yield* Effect.promise(() => response.text()));
});

export const runAutopilotAfterRun = Effect.fn("runAutopilotAfterRun")(function* (finished: AutopilotRunFinished) {
  if (finished.automatic) {
    yield* publishAutomaticTurn(finished).pipe(asOwner(finished), logFailure("Autopilot could not publish the turn"));
  }
  yield* wakeThreadAs(finished);
});
