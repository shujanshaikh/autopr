import { cronJobs } from "convex/server";

import { internal } from "./_generated/api";

const crons = cronJobs();

crons.interval("delete idle thread machines", { hours: 1 }, internal.threads.startIdleThreadMachineCleanupInternal);

crons.interval("purge Drive history older than 24 hours", { hours: 1 }, internal.drive.purgeExpiredVersionsInternal);

crons.interval("restart purges that stopped", { minutes: 5 }, internal.purge.restartStalledInternal);

export default crons;
