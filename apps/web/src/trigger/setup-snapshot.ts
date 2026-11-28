import { task } from "@trigger.dev/sdk";

import { asOwner } from "#/lib/autopilot-server";
import { buildSetupSnapshot, type SetupSnapshotRequest } from "#/lib/setup-snapshot-server";
import { ServerRuntime } from "#/lib/server-runtime";
import { SETUP_SNAPSHOT_TASK_ID } from "#/lib/trigger-agent-contract";

export const setupSnapshotTask = task<typeof SETUP_SNAPSHOT_TASK_ID, SetupSnapshotRequest, { ok: true }>({
  id: SETUP_SNAPSHOT_TASK_ID,
  machine: "small-1x",
  maxDuration: 1_800,
  retry: { maxAttempts: 1 },
  run: async (payload, { signal }) => {
    await ServerRuntime.runPromise(buildSetupSnapshot(payload).pipe(asOwner(payload)), { signal });
    return { ok: true };
  },
});
