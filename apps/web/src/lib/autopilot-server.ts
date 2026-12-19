import "@tanstack/react-start/server-only";

import { shellQuote } from "@autopr/agent/sandbox";
import { api } from "@autopr/backend/convex/_generated/api";
import type { Doc } from "@autopr/backend/convex/_generated/dataModel";
import type { ProjectRecord } from "@autopr/backend/convex/lib/projectListRow";
import {
  autopilotPublishOperationId,
  type AutopilotWakeMetadata,
  parsePullRequestKey,
  shouldRequestReview,
} from "@autopr/backend/convex/lib/autopilot";
import { isGitLeaseActive } from "@autopr/backend/convex/lib/gitWorkflow";
import { Cause, Effect, Exit, Layer } from "effect";
import { HttpServerRequest } from "effect/http";
import { nanoid } from "nanoid";

import { startThreadAgentTurn } from "#/lib/agent-turn-start-server";
import { ApiError, resolveThreadWorkspace, threadSandbox } from "#/lib/api-route-server";
import { authorizeAutopilotPullRequest } from "#/lib/autopilot-pull-request";
import {
  triggerAutopilotAfterGitOperation,
  triggerAutopilotForPullRequest,
  triggerAutopilotForThread,
  triggerAutopilotRecheck,
  triggerPullRequestReview,
} from "#/lib/autopilot-trigger";
import { autopilotWakeText, observePullRequest, type PullRequestSnapshot } from "#/lib/autopilot-wake";
import { withSessionBoat } from "#/lib/boat-credentials";
import { ConvexServer } from "#/lib/convex-server";
import { GithubApi } from "#/lib/github-api";
import { GithubApp } from "#/lib/github-oauth-server";
import type { MergedPullRequest } from "#/lib/github-webhook";
import type { PullRequestReviewPayload } from "#/trigger/pr-review";
import { summarizePullRequestChecks } from "#/lib/pull-request-ci";
import { openSandboxRepo } from "#/lib/sandbox-git-server";
import { runThreadGitWorkflow } from "#/lib/thread-git-workflow-server";
import { prepareThreadMachine } from "#/lib/thread-machine-server";
import { WorkOSSession } from "#/lib/workos-session";

export interface AutopilotPullRequest {
  readonly repository: string;
  readonly number: number;
  readonly mergeabilityRecheck?: number;
}

export interface AutopilotCommit {
  readonly repository: string;
  readonly sha: string;
  readonly deliveryId: string;
}

export interface AutopilotBaseBranch {
  readonly repository: string;
  readonly branch: string;
  readonly deliveryId: string;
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
    withSessionBoat,
    Effect.provide(Layer.fresh(ConvexServer.layer).pipe(Layer.provideMerge(session))),
    Effect.provideService(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(autopilotRequest())),
  );

export const asServer = actingAs(WorkOSSession.layerServer);

export const asOwner = (thread: Pick<AutopilotThread, "authorId" | "organizationId">) => actingAs(WorkOSSession.layerOwner(thread.authorId, thread.organizationId));

const logFailure = (message: string) => <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(
  Effect.catchCause((cause) => Cause.hasInterruptsOnly(cause)
    ? Effect.failCause(cause)
    : Effect.logError(message, Cause.squash(cause))),
);

const repositoryCoordinates = (repository: string) => {
  const [owner = "", repo = ""] = repository.split("/");
  return { owner, repo };
};

const loadSnapshot = Effect.fn("autopilot.loadSnapshot")(function* (project: ProjectRecord, thread: Doc<"threads">, key: string) {
  const github = yield* GithubApi;
  const { detail, owner, repo, token } = yield* authorizeAutopilotPullRequest(project, thread, key);
  const [checks, timeline, unresolvedReviewThreads] = yield* Effect.all([
    github.pullRequestChecks(token, owner, repo, detail.headSha),
    github.pullRequestTimeline(token, owner, repo, detail.number),
    github.unresolvedReviewThreads(token, owner, repo, detail.number),
  ], { concurrency: "unbounded" });
  return { detail, checks: summarizePullRequestChecks(checks), timeline, unresolvedReviewThreads } satisfies PullRequestSnapshot;
});

const fetchBaseBranch = Effect.fn("autopilot.fetchBaseBranch")(function* (project: ProjectRecord, thread: Doc<"threads">, base: string) {
  const { sandbox, workspace } = yield* prepareThreadMachine(project, thread);
  const repo = yield* openSandboxRepo({ ...sandbox, path: workspace.worktreePath });
  const token = yield* GithubApp.use((app) => app.repositoryTokenForFullName(project.repoFullName));
  yield* repo.withGitAuth(token, (env) => repo.git(
    `fetch origin ${shellQuote(`+refs/heads/${base}:refs/remotes/origin/${base}`)}`,
    { env, failureMessage: `Could not fetch ${base}.` },
  ));
});

const MAX_MERGEABILITY_RECHECKS = 3;

export const dispatchClaimedReview = Effect.fn("autopilot.dispatchClaimedReview")(function* (request: PullRequestReviewPayload) {
  const dispatch = yield* Effect.result(Effect.tryPromise(() => triggerPullRequestReview(request)));
  if (dispatch._tag === "Success") return;
  yield* Effect.logError("Autopilot could not start the review agent", dispatch.failure);
  const recorded = yield* ConvexServer.use((convex) => convex.mutation(api.autopilot.recordReview, {
    threadId: request.threadId,
    headSha: request.headSha,
    claimedAt: request.claimedAt,
    status: "failed",
    findings: [],
  }));
  if (recorded) yield* Effect.tryPromise(() => triggerAutopilotForThread(request, "completed"));
});

const attemptWake = Effect.fn("autopilot.attemptWake")(function* (threadId: string, mergeabilityRecheck: number) {
  const convex = yield* ConvexServer;
  const thread = yield* convex.query(api.threads.get, { threadId });
  if (!thread?.autopilot?.enabled) return;
  const project = yield* convex.query(api.projects.get, { projectId: thread.projectId });
  if (!project) return;
  const target = parsePullRequestKey(thread.autopilot.pullRequestKey);
  const snapshot = yield* loadSnapshot(project, thread, thread.autopilot.pullRequestKey);
  const observed = observePullRequest(snapshot, thread.autopilot);
  const decision = yield* convex.mutation(api.autopilot.observe, {
    threadId,
    feedbackCursor: thread.autopilot.feedbackCursor,
    headSha: observed.headSha,
    reviewUpdatedAt: thread.autopilot.review?.updatedAt,
    readiness: observed.readiness,
    candidates: observed.candidates,
  });
  const { autopilot } = thread;
  if (snapshot.detail.state === "open" && !snapshot.detail.mergedAt && shouldRequestReview(autopilot.review, observed.headSha, Date.now())) {
    const claimedAt = yield* convex.mutation(api.autopilot.claimReview, { threadId, headSha: observed.headSha });
    if (claimedAt !== null) {
      yield* dispatchClaimedReview({
        threadId,
        authorId: thread.authorId,
        organizationId: autopilot.organizationId,
        pullRequestKey: autopilot.pullRequestKey,
        headSha: observed.headSha,
        claimedAt,
      }).pipe(logFailure("Autopilot could not recover the review dispatch"));
    }
  }
  if (
    observed.readiness.status === "waiting"
    && observed.readiness.reason === "mergeability"
    && mergeabilityRecheck < MAX_MERGEABILITY_RECHECKS
  ) {
    yield* Effect.tryPromise(() => triggerAutopilotRecheck(target, observed.headSha, mergeabilityRecheck + 1)).pipe(
      Effect.catch((error) => Effect.logWarning("Autopilot could not schedule a mergeability recheck", error)),
    );
  }
  if (decision.action !== "start") return;

  const { wake, wakeGeneration } = decision;
  const settle = (outcome: "busy" | "failed") =>
    convex.mutation(api.autopilot.settleWake, { threadId, key: wake.key, wakeGeneration, outcome });
  if (wake.kind === "conflict") {
    yield* fetchBaseBranch(project, thread, snapshot.detail.baseRef).pipe(
      Effect.catchCause((cause) => Effect.logWarning("Autopilot could not fetch the base branch", Cause.squash(cause))),
    );
  }

  const metadata: AutopilotWakeMetadata = { autopilot: { kind: wake.kind, headSha: observed.headSha } };
  const started = yield* startThreadAgentTurn({ projectId: thread.projectId, threadId }, {
    message: {
      id: nanoid(),
      role: "user",
      parts: [{ type: "text", text: autopilotWakeText(wake.kind, snapshot, observed.feedback, observed.reviewFindings) }],
      metadata,
    },
    automatic: { wakeKey: wake.key, wakeGeneration, feedbackCursor: wake.feedbackCursor },
  }).pipe(Effect.result);
  if (started._tag === "Success") return;

  const failure = started.failure;
  if (failure instanceof ApiError && failure.code === "AUTOPILOT_WAKE_STALE") return;
  if (failure instanceof ApiError && (failure.code === "AGENT_RUN_ACTIVE" || failure.code === "GIT_OPERATION_ACTIVE")) {
    const { idle, gitBusy } = yield* settle("busy");
    if (gitBusy) yield* Effect.tryPromise(() => triggerAutopilotAfterGitOperation(target));
    return idle ? "retry" as const : undefined;
  }
  yield* Effect.logWarning("Autopilot could not start a turn", failure);
  yield* settle("failed");
});

const wakeThread = (threadId: string, mergeabilityRecheck: number) =>
  Effect.flatMap(
    attemptWake(threadId, mergeabilityRecheck),
    (result) => result === "retry" ? Effect.asVoid(attemptWake(threadId, mergeabilityRecheck)) : Effect.void,
  );

const wakeThreadAs = (thread: AutopilotThread, mergeabilityRecheck = 0) =>
  wakeThread(thread.threadId, mergeabilityRecheck).pipe(asOwner(thread), logFailure("Autopilot could not wake the thread"));

export const runAutopilotForThread = wakeThreadAs;

export const runAutopilotForPullRequest = Effect.fn("runAutopilotForPullRequest")(function* (target: AutopilotPullRequest) {
  const threads = yield* ConvexServer.use((convex) => convex.query(api.autopilot.threadsForPullRequest, {
    repository: target.repository,
    number: target.number,
  })).pipe(actingAs(WorkOSSession.layerServer));
  yield* Effect.forEach(threads, (thread) => wakeThreadAs(thread, target.mergeabilityRecheck), { discard: true });
});

export const runMergedSandboxCleanup = Effect.fn("runMergedSandboxCleanup")(function* (merged: MergedPullRequest) {
  const { repository, number, headSha, mergedAt } = merged;
  yield* ConvexServer.use((convex) =>
    convex.mutation(api.threads.deleteMergedPullRequestMachines, { repository, number, headSha, mergedAt })).pipe(asServer);
});

export const runAutopilotForCommit = Effect.fn("runAutopilotForCommit")(function* (commit: AutopilotCommit) {
  const token = yield* GithubApp.use((app) => app.pullRequestReadToken(commit.repository));
  const { owner, repo } = repositoryCoordinates(commit.repository);
  const numbers = yield* GithubApi.use((github) => github.commitPullRequests(token, owner, repo, commit.sha));
  yield* Effect.forEach(
    numbers,
    (number) => Effect.tryPromise(() => triggerAutopilotForPullRequest({ repository: commit.repository, number }, commit.deliveryId)),
    { discard: true },
  );
});

export const runAutopilotForBaseBranch = Effect.fn("runAutopilotForBaseBranch")(function* (base: AutopilotBaseBranch) {
  const token = yield* GithubApp.use((app) => app.pullRequestReadToken(base.repository));
  const { owner, repo } = repositoryCoordinates(base.repository);
  const numbers = yield* GithubApi.use((github) => github.openPullRequestsIntoBranch(token, owner, repo, base.branch));
  yield* Effect.forEach(
    numbers,
    (number) => Effect.tryPromise(() => triggerAutopilotForPullRequest({ repository: base.repository, number }, base.deliveryId)),
    { discard: true },
  );
});

const releaseAutopilotPublish = (finished: AutopilotRunFinished) =>
  ConvexServer.use((convex) => convex.mutation(api.threads.endGitMutation, {
    threadId: finished.threadId,
    mutationId: autopilotPublishOperationId(finished.runId),
  })).pipe(Effect.catch((error) => Effect.logError("Autopilot could not release the publish lease", error)));

export const releaseAutopilotPublishAs = (finished: AutopilotRunFinished) => releaseAutopilotPublish(finished).pipe(asOwner(finished));

export const publishAutomaticTurn = Effect.fn("autopilot.publishAutomaticTurn")(function* (finished: AutopilotRunFinished) {
  const convex = yield* ConvexServer;
  const operationId = autopilotPublishOperationId(finished.runId);
  const thread = yield* convex.query(api.threads.get, { threadId: finished.threadId });
  const project = thread && (yield* convex.query(api.projects.get, { projectId: thread.projectId }));
  if (!thread || thread.gitLease?.operationId !== operationId || !isGitLeaseActive(thread, Date.now())) return;
  if (!project || !thread.autopilot?.enabled || thread.autopilot.automaticAssistantMessageId !== finished.assistantMessageId) {
    return yield* convex.mutation(api.threads.endGitMutation, { threadId: finished.threadId, mutationId: operationId });
  }
  const sandbox = yield* threadSandbox(thread);
  yield* convex.mutation(api.threads.reserveThreadSandbox, { threadId: thread.threadId, sandboxId: sandbox.sandboxId });
  const workspace = yield* resolveThreadWorkspace(thread);
  const repo = yield* openSandboxRepo({ ...sandbox, path: workspace.worktreePath });
  const status = yield* repo.git("status --porcelain");
  const response = yield* runThreadGitWorkflow({
    request: autopilotRequest(),
    project,
    thread,
    sandbox,
    input: { operationId, action: status.output.trim() ? "commit_push" : "push" },
  });
  if (!response.ok) {
    yield* releaseAutopilotPublish(finished);
    yield* Effect.logWarning("Autopilot did not publish the turn", response.status, yield* Effect.promise(() => response.text()));
  }
}, (effect, finished) => effect.pipe(
  Effect.onExit((exit) => Exit.isFailure(exit) ? releaseAutopilotPublish(finished) : Effect.void),
));

export const runAutopilotAfterRun = Effect.fn("runAutopilotAfterRun")(function* (finished: AutopilotRunFinished) {
  if (finished.automatic) {
    yield* publishAutomaticTurn(finished).pipe(asOwner(finished), logFailure("Autopilot could not publish the turn"));
  }
  yield* wakeThreadAs(finished);
});
