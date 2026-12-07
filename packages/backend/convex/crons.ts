import { cronJobs } from "convex/server";

import { internal } from "./_generated/api";

const crons = cronJobs();

crons.interval("sync active sandbox costs", { minutes: 5 }, internal.sandboxCostActions.batchSyncActiveSandboxCosts);
crons.interval("delete thread machines asleep for 14 days", { hours: 1 }, internal.threadMachineActions.deleteIdleThreadMachines);
crons.interval("finalize deleted sandbox costs", { minutes: 5 }, internal.sandboxCostActions.finalizePendingDeletedSandboxCosts);

crons.interval("purge Drive history older than 24 hours", { hours: 1 }, internal.drive.purgeExpiredVersionsInternal);
crons.interval("drop vendor harness state", { hours: 1 }, internal.migrations.dropVendorHarnessState, {});

export default crons;
