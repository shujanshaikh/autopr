import { createFileRoute } from "@tanstack/react-router";
import { Effect, Option } from "effect";

import { ApiError, runRoute } from "#/lib/api-route-server";
import {
  triggerAutopilotForBaseBranch,
  triggerAutopilotForCommit,
  triggerAutopilotForPullRequest,
  triggerMergedSandboxCleanup,
} from "#/lib/autopilot-trigger";
import { githubWebhookTargets, verifyGithubWebhookSignature } from "#/lib/github-webhook";
import { triggerCall } from "#/lib/trigger-agent-run-server";
import { optionalEnv } from "#/lib/workos-client";

const receive = Effect.fn("githubWebhook")(function* (request: Request) {
  const secret = yield* optionalEnv("GITHUB_WEBHOOK_SECRET").pipe(Effect.orElseSucceed(Option.none<string>));
  if (Option.isNone(secret)) {
    return yield* new ApiError({ status: 503, code: "WEBHOOK_NOT_CONFIGURED", message: "Set GITHUB_WEBHOOK_SECRET." });
  }
  const body = yield* Effect.promise(() => request.text());
  const signature = request.headers.get("x-hub-signature-256");
  if (!(yield* Effect.promise(() => verifyGithubWebhookSignature(secret.value, body, signature)))) {
    return yield* new ApiError({ status: 401, code: "INVALID_SIGNATURE", message: "Invalid webhook signature." });
  }
  const deliveryId = request.headers.get("x-github-delivery");
  const event = request.headers.get("x-github-event");
  if (!deliveryId || !event) {
    return yield* new ApiError({ status: 400, code: "INVALID_DELIVERY", message: "Missing GitHub delivery headers." });
  }
  const { pullRequests, commits, baseBranches, merged } = githubWebhookTargets(event, body);
  yield* Effect.all([
    ...pullRequests.map((target) => triggerCall(() => triggerAutopilotForPullRequest(target, deliveryId))),
    ...commits.map((commit) => triggerCall(() => triggerAutopilotForCommit(commit, deliveryId))),
    ...baseBranches.map((base) => triggerCall(() => triggerAutopilotForBaseBranch(base, deliveryId))),
    ...(merged ? [triggerCall(() => triggerMergedSandboxCleanup(merged, deliveryId))] : []),
  ], { concurrency: "unbounded", discard: true });
  return new Response(null, { status: 202 });
});

export const Route = createFileRoute("/api/github/webhook")({
  server: {
    handlers: {
      POST: ({ request }) => runRoute(request, receive(request), {
        status: 500,
        code: "WEBHOOK_FAILED",
        message: "Could not handle the GitHub webhook.",
      }),
    },
  },
});
