import "@tanstack/react-start/server-only";

import { api } from "@autopr/backend/convex/_generated/api";
import { isCurrentReviewClaim, parsePullRequestKey } from "@autopr/backend/convex/lib/autopilot";
import { forkWorkspace, runHelper } from "@autopr/agent";
import { Sandboxes, shellQuote } from "@autopr/agent/sandbox";
import type { Doc } from "@autopr/backend/convex/_generated/dataModel";
import { catalogModel } from "@autopr/backend/convex/lib/agentModels";
import { storedAgentProvider } from "@autopr/backend/convex/lib/projectSettings";
import { threadMachineTarget } from "@autopr/backend/convex/lib/threadMachine";
import { Cause, Clock, Duration, Effect, Option, type Redacted, Schema } from "effect";

import { authorizeAutopilotPullRequest } from "#/lib/autopilot-pull-request";
import { triggerAutopilotForThread } from "#/lib/autopilot-trigger";
import { ConvexServer } from "#/lib/convex-server";
import { GithubApi } from "#/lib/github-api";
import { GithubApp } from "#/lib/github-oauth-server";
import { userModel } from "#/lib/agent-model-server";
import { chatGPTModels } from "#/lib/chatgpt-server";
import { modelCatalog } from "#/lib/harness-catalog-server";
import { activeChatGPT, providersWithKeys, readHarnessKeys } from "#/lib/harness-keys-server";
import {
  buildPullRequestDiff,
  parsePullRequestReview,
  PR_REVIEW_SYSTEM_PROMPT,
  pullRequestReviewOutcome,
  pullRequestReviewPrompt,
} from "#/lib/pr-review-agent";
import { openSandboxRepo } from "#/lib/sandbox-git-server";
import type { PullRequestReviewPayload } from "#/trigger/pr-review";

export class ReviewUnavailable extends Schema.TaggedError<ReviewUnavailable>()("ReviewUnavailable", {
  message: Schema.String,
}) {}

const REVIEW_TIMEOUT = Duration.minutes(15);

const reviewModel = Effect.fn("pullRequestReview.model")(function* (thread: Doc<"threads">) {
  const keys = yield* readHarnessKeys(thread.authorId);
  const withKeys = providersWithKeys(keys);
  const saved = storedAgentProvider(thread.agentProvider);
  const provider = saved && withKeys.includes(saved) ? saved : withKeys[0];
  if (!provider) return yield* new ReviewUnavailable({ message: "The thread's owner has no connected model provider." });
  const plan = provider === "openai" ? activeChatGPT(keys) : undefined;
  const catalog = plan
    ? { openai: yield* chatGPTModels(thread.authorId, plan.id) }
    : yield* modelCatalog([provider], keys.details);
  const model = catalogModel(catalog, provider, provider === saved ? thread.agentModel : undefined) ?? catalogModel(catalog, provider, undefined);
  if (!model) return yield* new ReviewUnavailable({ message: "The model list has no model for the thread's provider." });
  return yield* userModel(thread.authorId, { provider, model: model.id, chatGPTSessionId: plan?.id });
});

export const reviewOnFork = Effect.fn("pullRequestReview.onFork")(function* (
  thread: Doc<"threads">,
  token: Redacted.Redacted<string> | undefined,
  pullRequest: { number: number; headSha: string },
  prompt: string,
) {
  const target = threadMachineTarget(thread);
  if (!target || !thread.worktreePath) return yield* new ReviewUnavailable({ message: "The thread has no machine to review on." });
  const workDir = thread.worktreePath;
  const sandboxes = yield* Sandboxes;
  yield* sandboxes.start(target.sandboxId);
  const parent = yield* sandboxes.session({ sandboxId: target.sandboxId, workDir });
  const model = yield* reviewModel(thread);
  const { session } = yield* Effect.acquireRelease(forkWorkspace(parent), ({ session: fork }) =>
    sandboxes.delete(fork.sandbox.id).pipe(Effect.ignore));
  const repo = yield* openSandboxRepo({ sandboxId: session.sandbox.id, path: workDir });
  const ref = `refs/remotes/origin/autopr-review-${pullRequest.number}`;
  yield* repo.withGitAuth(token, (gitEnv) =>
    repo.git(`fetch --no-tags --force origin ${shellQuote(`+refs/pull/${pullRequest.number}/head:${ref}`)}`, { env: gitEnv }));
  yield* repo.git(`checkout -q --detach ${shellQuote(pullRequest.headSha)}`);
  return yield* runHelper(session, {
    model,
    access: "read",
    rules: PR_REVIEW_SYSTEM_PROMPT,
    prompt: `The reviewed commit is checked out here. Read files with your tools; do not change anything.\n\n${prompt}`,
    stopAt: (yield* Clock.currentTimeMillis) + Duration.toMillis(REVIEW_TIMEOUT),
  }).pipe(Effect.timeout(Duration.sum(REVIEW_TIMEOUT, Duration.minutes(10))));
}, Effect.scoped);

export interface PullRequestReviewRequest {
  readonly threadId: string;
  readonly pullRequestKey: string;
  readonly headSha: string;
  readonly claimedAt: number;
}

export const postPullRequestReview = Effect.fn("pullRequestReview.post")(function* (
  token: Redacted.Redacted<string>,
  owner: string,
  repo: string,
  number: number,
  { review, fallbackReview }: ReturnType<typeof pullRequestReviewOutcome>,
) {
  const github = yield* GithubApi;
  yield* github.createPullRequestReview(token, owner, repo, number, review).pipe(
    Effect.catchTag("GithubApiError", (error) => error.status === 422 && review.comments.length > 0
      ? github.createPullRequestReview(token, owner, repo, number, fallbackReview)
      : Effect.fail(error)),
  );
});

const reviewOnce = Effect.fn("pullRequestReview.run")(function* (request: PullRequestReviewRequest) {
  const convex = yield* ConvexServer;
  const github = yield* GithubApi;
  const thread = yield* convex.query(api.threads.get, { threadId: request.threadId });
  if (thread?.autopilot?.pullRequestKey !== request.pullRequestKey || !isCurrentReviewClaim(thread.autopilot, request)) return undefined;
  const project = yield* convex.query(api.projects.get, { projectId: thread.projectId });
  if (!project) return "failed" as const;

  const target = parsePullRequestKey(request.pullRequestKey);
  const { detail, owner, repo, token } = yield* authorizeAutopilotPullRequest(project, thread, request.pullRequestKey);
  if (detail.state !== "open" || detail.headSha !== request.headSha) return undefined;
  const files = yield* github.pullRequestFiles(token, owner, repo, target.number, request.headSha);
  const diff = buildPullRequestDiff(files, detail.changedFiles);
  if (diff === undefined) {
    yield* Effect.logWarning("Review agent could not read the complete pull request diff", request.headSha);
    return "failed" as const;
  }

  const text = yield* reviewOnFork(thread, token, { number: target.number, headSha: request.headSha }, pullRequestReviewPrompt({
    number: target.number,
    title: detail.title,
    baseRef: detail.baseRef,
    headSha: request.headSha,
    diff,
  }));

  const parsed = parsePullRequestReview(text);
  if (Option.isNone(parsed)) return "failed" as const;
  const outcome = pullRequestReviewOutcome(parsed.value, files, request.headSha);
  const latest = yield* convex.query(api.threads.get, { threadId: thread.threadId });
  if (latest?.autopilot?.pullRequestKey !== request.pullRequestKey || !isCurrentReviewClaim(latest.autopilot, request)) return undefined;
  const verified = yield* authorizeAutopilotPullRequest(project, latest, request.pullRequestKey);
  if (verified.detail.state !== "open" || verified.detail.headSha !== request.headSha) return undefined;
  const reviewToken = yield* GithubApp.use((app) => app.pullRequestReviewToken(target.repository));
  yield* postPullRequestReview(reviewToken, owner, repo, target.number, outcome);
  const recorded = yield* convex.mutation(api.autopilot.recordReview, {
    threadId: thread.threadId,
    headSha: request.headSha,
    claimedAt: request.claimedAt,
    status: outcome.status,
    findings: outcome.findings,
  });
  return recorded ? outcome.status : undefined;
});

export const runPullRequestReview = Effect.fn("runPullRequestReview")(function* (request: PullRequestReviewPayload) {
  const result = yield* reviewOnce(request).pipe(
    Effect.catchCause((cause) => Cause.hasInterruptsOnly(cause)
      ? Effect.failCause(cause)
      : Effect.as(Effect.logError("Review agent failed", Cause.squash(cause)), "failed" as const)),
  );
  if (result === "failed") {
    const recorded = yield* ConvexServer.use((convex) => convex.mutation(api.autopilot.recordReview, {
      threadId: request.threadId,
      headSha: request.headSha,
      claimedAt: request.claimedAt,
      status: "failed",
      findings: [],
    }));
    if (!recorded) return;
  }
  if (result !== undefined) yield* Effect.tryPromise(() => triggerAutopilotForThread(request, "completed"));
  return result;
});
