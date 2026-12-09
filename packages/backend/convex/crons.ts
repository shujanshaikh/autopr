import { cronJobs } from "convex/server";

import { internal } from "./_generated/api";

const crons = cronJobs();

crons.interval("delete thread machines asleep for 14 days", { hours: 1 }, internal.threadMachineActions.deleteIdleThreadMachines);

crons.interval("purge Drive history older than 24 hours", { hours: 1 }, internal.drive.purgeExpiredVersionsInternal);
crons.interval("retire the managed Boat account settings", { hours: 1 }, internal.migrations.retireManagedBoat, {});

export default crons;
