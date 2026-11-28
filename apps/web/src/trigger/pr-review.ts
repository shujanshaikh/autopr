import { task } from "@trigger.dev/sdk";

import { asOwner, type AutopilotThread } from "#/lib/autopilot-server";
import { type PullRequestReviewRequest, runPullRequestReview } from "#/lib/pr-review-agent-server";
import { ServerRuntime } from "#/lib/server-runtime";
import { PR_REVIEW_TASK_ID } from "#/lib/trigger-agent-contract";

export type PullRequestReviewPayload = PullRequestReviewRequest & AutopilotThread;

export const pullRequestReviewTask = task<typeof PR_REVIEW_TASK_ID, PullRequestReviewPayload, { ok: true }>({
  id: PR_REVIEW_TASK_ID,
  machine: "small-1x",
  maxDuration: 1_200,
  retry: { maxAttempts: 1 },
  run: async (payload, { signal }) => {
    await ServerRuntime.runPromise(runPullRequestReview(payload).pipe(asOwner(payload)), { signal });
    return { ok: true };
  },
});
