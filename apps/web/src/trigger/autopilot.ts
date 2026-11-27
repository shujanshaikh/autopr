import { task } from "@trigger.dev/sdk";

import {
  type AutopilotCommit,
  type AutopilotPullRequest,
  type AutopilotRunFinished,
  runAutopilotAfterRun,
  runAutopilotForCommit,
  runAutopilotForPullRequest,
} from "#/lib/autopilot-server";
import { ServerRuntime } from "#/lib/server-runtime";
import { AUTOPILOT_TASK_ID } from "#/lib/trigger-agent-contract";

export type AutopilotTaskPayload =
  | ({ type: "pull_request" } & AutopilotPullRequest)
  | ({ type: "commit" } & AutopilotCommit)
  | ({ type: "run_finished" } & AutopilotRunFinished);

const runAutopilot = (payload: AutopilotTaskPayload) => {
  switch (payload.type) {
    case "pull_request":
      return runAutopilotForPullRequest(payload);
    case "commit":
      return runAutopilotForCommit(payload);
    case "run_finished":
      return runAutopilotAfterRun(payload);
  }
};

export const autopilotTask = task<typeof AUTOPILOT_TASK_ID, AutopilotTaskPayload, { ok: true }>({
  id: AUTOPILOT_TASK_ID,
  machine: "small-1x",
  maxDuration: 600,
  queue: { concurrencyLimit: 1 },
  retry: { maxAttempts: 1 },
  run: async (payload, { signal }) => {
    await ServerRuntime.runPromise(runAutopilot(payload), { signal });
    return { ok: true };
  },
});
