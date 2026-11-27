import { pullRequestKey } from "@autopr/backend/convex/lib/autopilot";
import { idempotencyKeys, tasks } from "@trigger.dev/sdk";

import type { AutopilotPullRequest, AutopilotRunFinished } from "#/lib/autopilot-server";
import { AUTOPILOT_TASK_ID } from "#/lib/trigger-agent-contract";
import type { autopilotTask } from "#/trigger/autopilot";

export async function triggerAutopilotForPullRequest(target: AutopilotPullRequest, deliveryId: string) {
  const key = pullRequestKey(target.repository, target.number);
  return await tasks.trigger<typeof autopilotTask>(AUTOPILOT_TASK_ID, { type: "pull_request", ...target }, {
    idempotencyKey: await idempotencyKeys.create(["github-delivery", deliveryId, key], { scope: "global" }),
    concurrencyKey: key,
    debounce: { key, delay: "10s", maxDelay: "1m" },
  });
}

export async function triggerAutopilotAfterRun(finished: AutopilotRunFinished) {
  return await tasks.trigger<typeof autopilotTask>(AUTOPILOT_TASK_ID, { type: "run_finished", ...finished }, {
    idempotencyKey: await idempotencyKeys.create(["autopilot-run-finished", finished.runId], { scope: "global" }),
    concurrencyKey: finished.pullRequestKey,
  });
}
