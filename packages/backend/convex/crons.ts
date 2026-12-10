import { cronJobs } from "convex/server";

import { internal } from "./_generated/api";

const crons = cronJobs();

crons.interval("delete thread machines asleep for 14 days", { hours: 1 }, internal.threadMachineActions.deleteIdleThreadMachines);

crons.interval("purge Drive history older than 24 hours", { hours: 1 }, internal.drive.purgeExpiredVersionsInternal);

crons.interval("wake runs whose device is back", { minutes: 1 }, internal.dock.retryWakesInternal);
crons.interval("purge finished device calls and expired pairing codes", { minutes: 5 }, internal.dock.purgeInternal);

export default crons;
