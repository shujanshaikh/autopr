import type { PilotWake } from "@autopr/backend/convex/lib/pilot";
import { task } from "@trigger.dev/sdk";

import { runPilotWake } from "#/lib/pilot-server";
import { ServerRuntime } from "#/lib/server-runtime";
import { PILOT_TASK_ID } from "#/lib/trigger-agent-contract";

export const pilotTask = task<typeof PILOT_TASK_ID, PilotWake, { ok: true }>({
  id: PILOT_TASK_ID,
  machine: "small-1x",
  maxDuration: 600,
  queue: { concurrencyLimit: 1 },
  retry: { maxAttempts: 1 },
  run: async (payload, { signal }) => {
    await ServerRuntime.runPromise(runPilotWake(payload), { signal });
    return { ok: true };
  },
});
