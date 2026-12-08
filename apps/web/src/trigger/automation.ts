import { AUTOMATION_CLAIM_LIMIT } from "@autopr/backend/convex/lib/automation";
import { schedules, task } from "@trigger.dev/sdk";

import { type AutomationWake, claimDueAutomations, runAutomation } from "#/lib/automation-server";
import { ServerRuntime } from "#/lib/server-runtime";
import { AUTOMATION_CLOCK_TASK_ID, AUTOMATION_TASK_ID } from "#/lib/trigger-agent-contract";

export const automationTask = task<typeof AUTOMATION_TASK_ID, AutomationWake, { ok: true }>({
  id: AUTOMATION_TASK_ID,
  machine: "small-1x",
  maxDuration: 900,
  queue: { concurrencyLimit: 1 },
  retry: { maxAttempts: 1 },
  run: async (payload, { signal }) => {
    await ServerRuntime.runPromise(runAutomation(payload), { signal });
    return { ok: true };
  },
});

export const automationClockTask = schedules.task({
  id: AUTOMATION_CLOCK_TASK_ID,
  cron: "* * * * *",
  machine: "micro",
  maxDuration: 120,
  queue: { concurrencyLimit: 1 },
  retry: { maxAttempts: 1 },
  run: async (_payload, { signal }) => {
    if (!process.env.AUTOPR_SERVER_JWT_PRIVATE_KEY) return;
    let claimed: number;
    do {
      const due = await ServerRuntime.runPromise(claimDueAutomations, { signal });
      claimed = due.length;
      if (claimed > 0) {
        await automationTask.batchTrigger(due.map((payload) => ({ payload, options: { concurrencyKey: payload.automationId } })));
      }
    } while (claimed === AUTOMATION_CLAIM_LIMIT);
  },
});
