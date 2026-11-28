import "@tanstack/react-start/server-only";

import { api } from "@autopr/backend/convex/_generated/api";
import { isCurrentReviewClaim, parsePullRequestKey } from "@autopr/backend/convex/lib/autopilot";
import { isStepCount, streamText, tool, type ToolSet } from "ai";
import { Cause, Effect, Option, type Redacted, Schema } from "effect";

import { createAgentModelOptions } from "#/lib/agent-auth-server";
import {
  agentProviderOptions,
  agentSystemPrompt,
  createAgentResponsesModel,
  revokeAgentModelGrant,
} from "#/lib/agent-auth-runtime-server";
import { authorizeAutopilotPullRequest } from "#/lib/autopilot-pull-request";
import { triggerAutopilotForThread } from "#/lib/autopilot-trigger";
import { ConvexServer } from "#/lib/convex-server";
import { GithubApi } from "#/lib/github-api";
import { GithubApp } from "#/lib/github-oauth-server";
import {
  buildPullRequestDiff,
  numberedFilePage,
  parsePullRequestReview,
  PR_REVIEW_SYSTEM_PROMPT,
  pullRequestReviewOutcome,
  pullRequestReviewPrompt,
} from "#/lib/pr-review-agent";
import { resolveThreadModelRequest } from "#/lib/thread-agent-settings";
import { AGENT_TASK_ID } from "#/lib/trigger-agent-contract";
import type { PullRequestReviewPayload } from "#/trigger/pr-review";

const MAX_REVIEW_STEPS = 30;

const ReadFileInput = Schema.Struct({
  path: Schema.String,
  offset: Schema.optional(Schema.Number),
});
const readFileInputSchema = Schema.toStandardSchemaV1(Schema.toStandardJSONSchemaV1(ReadFileInput));
const readFailure = (error: unknown) => error instanceof Error ? error.message : "could not read the file";

export interface PullRequestReviewRequest {
  readonly threadId: string;
  readonly pullRequestKey: string;
  readonly headSha: string;
  readonly claimedAt: number;
}

const reviewRequest = () => new Request("https://autopr.invalid/review");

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

  const tools: ToolSet = {
    read_file: tool({
      description: `Read a file's numbered lines at commit ${request.headSha}, a page at a time. Continue a long file by passing the returned nextOffset as offset.`,
      inputSchema: readFileInputSchema,
      execute: ({ path, offset }, { abortSignal }) => Effect.runPromise(
        github.fileAtCommit(token, owner, repo, path, request.headSha).pipe(
          Effect.map((text) => numberedFilePage(text, offset)),
          Effect.catchCause((cause) => Effect.succeed(`FAILED: ${readFailure(Cause.squash(cause))}`)),
        ),
        { signal: abortSignal },
      ),
    }),
  };

  const requested = resolveThreadModelRequest(thread, {});
  const options = yield* createAgentModelOptions(reviewRequest(), requested.provider, requested.model, requested.reasoningEffort, {
    taskId: AGENT_TASK_ID,
    contextId: `review:${thread.threadId}:${request.headSha}`,
  });
  const text = yield* Effect.gen(function* () {
    const model = yield* createAgentResponsesModel(options);
    return yield* Effect.tryPromise(() => streamText({
    model,
    instructions: agentSystemPrompt(options, PR_REVIEW_SYSTEM_PROMPT),
    providerOptions: agentProviderOptions(options, PR_REVIEW_SYSTEM_PROMPT),
    messages: [{
      role: "user",
      content: pullRequestReviewPrompt({
        number: target.number,
        title: detail.title,
        baseRef: detail.baseRef,
        headSha: request.headSha,
        diff,
      }),
    }],
    tools,
    stopWhen: isStepCount(MAX_REVIEW_STEPS),
  }).text);
  }).pipe(Effect.ensuring(revokeAgentModelGrant(options).pipe(Effect.ignore)));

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
