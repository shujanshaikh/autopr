import { tasks } from "@trigger.dev/sdk";

import type { SubagentWake } from "#/lib/subagent-server";
import { SUBAGENT_WAKE_TASK_ID } from "#/lib/trigger-agent-contract";
import type { subagentWakeTask } from "#/trigger/subagents";

const RETRY_DELAY = "2m";

export async function triggerSubagentWake(wake: SubagentWake, { now = false } = {}) {
  return await tasks.trigger<typeof subagentWakeTask>(SUBAGENT_WAKE_TASK_ID, wake, {
    concurrencyKey: wake.threadId,
    ...(wake.retry
      ? { delay: RETRY_DELAY }
      : now ? {} : { debounce: { key: `subagents-${wake.threadId}`, delay: "5s", maxDelay: "30s" } }),
  });
}
