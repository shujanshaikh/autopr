import { AUTOPILOT_REVIEW_TIMEOUT_MS, pullRequestKey } from "@autopr/backend/convex/lib/autopilot";
import { idempotencyKeys, tasks } from "@trigger.dev/sdk";

import type { AutopilotBaseBranch, AutopilotCommit, AutopilotPullRequest, AutopilotRunFinished, AutopilotThread } from "#/lib/autopilot-server";
import type { PullRequestReviewRequest } from "#/lib/pr-review-agent-server";
import type { MergedPullRequest } from "#/lib/github-webhook";
import { AUTOPILOT_TASK_ID, PR_REVIEW_TASK_ID } from "#/lib/trigger-agent-contract";
import type { autopilotTask } from "#/trigger/autopilot";
import type { pullRequestReviewTask } from "#/trigger/pr-review";

const MERGEABILITY_RECHECK_DELAY = "30s";

export async function triggerAutopilotForPullRequest(target: AutopilotPullRequest, deliveryId: string) {
  const key = pullRequestKey(target.repository, target.number);
  return await tasks.trigger<typeof autopilotTask>(AUTOPILOT_TASK_ID, { type: "pull_request", ...target }, {
    idempotencyKey: await idempotencyKeys.create(["github-delivery", deliveryId, key], { scope: "global" }),
    concurrencyKey: key,
    debounce: { key, delay: "10s", maxDelay: "1m" },
  });
}

export async function triggerAutopilotForCommit(commit: Omit<AutopilotCommit, "deliveryId">, deliveryId: string) {
  return await tasks.trigger<typeof autopilotTask>(AUTOPILOT_TASK_ID, { type: "commit", ...commit, deliveryId }, {
    idempotencyKey: await idempotencyKeys.create(["github-delivery", deliveryId], { scope: "global" }),
  });
}

export async function triggerAutopilotForBaseBranch(base: Omit<AutopilotBaseBranch, "deliveryId">, deliveryId: string) {
  return await tasks.trigger<typeof autopilotTask>(AUTOPILOT_TASK_ID, { type: "base_branch", ...base, deliveryId }, {
    idempotencyKey: await idempotencyKeys.create(["github-delivery", deliveryId], { scope: "global" }),
  });
}

export async function triggerMergedSandboxCleanup(merged: MergedPullRequest, deliveryId: string) {
  return await tasks.trigger<typeof autopilotTask>(AUTOPILOT_TASK_ID, { type: "pull_request_merged", ...merged }, {
    idempotencyKey: await idempotencyKeys.create(["github-merged", deliveryId], { scope: "global" }),
    concurrencyKey: `${pullRequestKey(merged.repository, merged.number)}:merged`,
    maxAttempts: 3,
  });
}

export async function triggerAutopilotRecheck(target: AutopilotPullRequest, headSha: string, attempt: number) {
  const key = pullRequestKey(target.repository, target.number);
  return await tasks.trigger<typeof autopilotTask>(AUTOPILOT_TASK_ID, { type: "pull_request", ...target, mergeabilityRecheck: attempt }, {
    idempotencyKey: await idempotencyKeys.create(["autopilot-mergeability", key, headSha, String(attempt)], { scope: "global" }),
    concurrencyKey: key,
    delay: MERGEABILITY_RECHECK_DELAY,
  });
}

export async function triggerAutopilotAfterGitOperation(target: AutopilotPullRequest) {
  const key = pullRequestKey(target.repository, target.number);
  return await tasks.trigger<typeof autopilotTask>(
    AUTOPILOT_TASK_ID,
    { type: "pull_request", ...target },
    {
      idempotencyKey: await idempotencyKeys.create(["autopilot-git-busy", key], { scope: "run" }),
      concurrencyKey: key,
      delay: "30s",
    },
  );
}

export async function triggerAutopilotAfterRun(finished: AutopilotRunFinished) {
  return await tasks.trigger<typeof autopilotTask>(AUTOPILOT_TASK_ID, { type: "run_finished", ...finished }, {
    idempotencyKey: await idempotencyKeys.create(["autopilot-run-finished", finished.runId, String(finished.automatic)], { scope: "global" }),
    concurrencyKey: finished.pullRequestKey,
  });
}

export async function triggerPullRequestReview(request: PullRequestReviewRequest & AutopilotThread) {
  await triggerAutopilotForThread(request, "timeout");
  return await tasks.trigger<typeof pullRequestReviewTask>(PR_REVIEW_TASK_ID, request, {
    idempotencyKey: await idempotencyKeys.create(["pr-review", request.threadId, request.headSha, String(request.claimedAt)], { scope: "global" }),
  });
}

export async function triggerAutopilotForThread(thread: AutopilotThread & PullRequestReviewRequest, reason: "completed" | "timeout") {
  return await tasks.trigger<typeof autopilotTask>(AUTOPILOT_TASK_ID, { type: "thread", ...thread }, {
    idempotencyKey: await idempotencyKeys.create([
      "autopilot-review", thread.threadId, thread.headSha, String(thread.claimedAt), reason,
    ], { scope: "global" }),
    concurrencyKey: thread.pullRequestKey,
    delay: reason === "timeout" ? new Date(thread.claimedAt + AUTOPILOT_REVIEW_TIMEOUT_MS) : undefined,
  });
}
