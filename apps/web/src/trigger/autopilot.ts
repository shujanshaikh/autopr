import { task } from "@trigger.dev/sdk";

import {
  type AutopilotPullRequest,
  type AutopilotRunFinished,
  runAutopilotAfterRun,
  runAutopilotForPullRequest,
} from "#/lib/autopilot-server";
import { ServerRuntime } from "#/lib/server-runtime";
import { AUTOPILOT_TASK_ID } from "#/lib/trigger-agent-contract";

export type AutopilotTaskPayload =
  | ({ type: "pull_request" } & AutopilotPullRequest)
  | ({ type: "run_finished" } & AutopilotRunFinished);

export const autopilotTask = task<typeof AUTOPILOT_TASK_ID, AutopilotTaskPayload, { ok: true }>({
  id: AUTOPILOT_TASK_ID,
  machine: "small-1x",
  maxDuration: 600,
  queue: { concurrencyLimit: 1 },
  retry: { maxAttempts: 1 },
  run: async (payload, { signal }) => {
    await ServerRuntime.runPromise(
      payload.type === "pull_request" ? runAutopilotForPullRequest(payload) : runAutopilotAfterRun(payload),
      { signal },
    );
    return { ok: true };
  },
});
