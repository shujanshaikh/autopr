import type { PilotWake } from "@autopr/backend/convex/lib/pilot";
import { tasks } from "@trigger.dev/sdk";

import { PILOT_TASK_ID } from "#/lib/trigger-agent-contract";
import type { pilotTask } from "#/trigger/pilot";

const RETRY_DELAY = "2m";

export async function triggerPilotWake(wake: PilotWake) {
  return await tasks.trigger<typeof pilotTask>(PILOT_TASK_ID, wake, {
    concurrencyKey: wake.pilotThreadId,
    ...(wake.retry
      ? { delay: RETRY_DELAY }
      : { debounce: { key: `pilot-${wake.pilotThreadId}`, delay: "5s", maxDelay: "30s" } }),
  });
}
