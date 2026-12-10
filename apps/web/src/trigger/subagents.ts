import { task } from "@trigger.dev/sdk";

import { runSubagentWake, type SubagentWake } from "#/lib/subagent-server";
import { ServerRuntime } from "#/lib/server-runtime";
import { SUBAGENT_WAKE_TASK_ID } from "#/lib/trigger-agent-contract";

export const subagentWakeTask = task<typeof SUBAGENT_WAKE_TASK_ID, SubagentWake, { ok: true }>({
  id: SUBAGENT_WAKE_TASK_ID,
  machine: "small-1x",
  maxDuration: 600,
  retry: { maxAttempts: 1 },
  run: async (payload, { signal }) => {
    await ServerRuntime.runPromise(runSubagentWake(payload), { signal });
    return { ok: true };
  },
});
