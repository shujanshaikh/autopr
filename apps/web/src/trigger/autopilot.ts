import { task } from "@trigger.dev/sdk";
import { Effect } from "effect";

import {
  type AutopilotBaseBranch,
  type AutopilotCommit,
  type AutopilotPullRequest,
  type AutopilotRunFinished,
  type AutopilotThread,
  runAutopilotAfterRun,
  runAutopilotForBaseBranch,
  runAutopilotForCommit,
  runAutopilotForThread,
  runAutopilotForPullRequest,
  runMergedSandboxCleanup,
} from "#/lib/autopilot-server";
import type { MergedPullRequest } from "#/lib/github-webhook";
import { ServerRuntime } from "#/lib/server-runtime";
import { AUTOPILOT_TASK_ID } from "#/lib/trigger-agent-contract";

export type AutopilotTaskPayload =
  | ({ type: "pull_request" } & AutopilotPullRequest)
  | ({ type: "pull_request_merged" } & MergedPullRequest)
  | ({ type: "commit" } & AutopilotCommit)
  | ({ type: "base_branch" } & AutopilotBaseBranch)
  | ({ type: "thread" } & AutopilotThread)
  | ({ type: "run_finished" } & AutopilotRunFinished);

const runAutopilot = Effect.fnUntraced(function* (payload: AutopilotTaskPayload) {
  switch (payload.type) {
    case "pull_request":
      return yield* runAutopilotForPullRequest(payload);
    case "pull_request_merged":
      return yield* runMergedSandboxCleanup(payload);
    case "commit":
      return yield* runAutopilotForCommit(payload);
    case "base_branch":
      return yield* runAutopilotForBaseBranch(payload);
    case "thread":
      return yield* runAutopilotForThread(payload);
    case "run_finished":
      return yield* runAutopilotAfterRun(payload);
  }
});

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
