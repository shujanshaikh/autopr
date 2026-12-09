import { api } from "@autopr/backend/convex/_generated/api";
import { schedules } from "@trigger.dev/sdk";
import { Cause, Clock, Effect } from "effect";

import { asOwner, asServer } from "#/lib/autopilot-server";
import { ConvexServer } from "#/lib/convex-server";
import { ServerRuntime } from "#/lib/server-runtime";
import { STALE_RUNS_TASK_ID } from "#/lib/trigger-agent-contract";
import { settleStaleRun } from "#/lib/trigger-agent-run-server";

type StaleRun = { projectId: string; threadId: string; authorId: string; runId: string };

const deferStaleRun = (run: StaleRun) =>
  ConvexServer.use((convex) => convex.mutation(api.threads.deferStaleRun, { threadId: run.threadId, runId: run.runId })).pipe(
    asServer,
    Effect.catch((error) => Effect.logWarning("Could not move a checked run to the back of the stale-run queue", error)),
  );

const checkStaleRun = (run: StaleRun) =>
  settleStaleRun(run).pipe(
    asOwner(run),
    Effect.catchCause((cause) => Cause.hasInterruptsOnly(cause)
      ? Effect.failCause(cause)
      : Effect.as(
          Effect.logError("Could not settle a run whose worker stopped beating", Cause.squash(cause)).pipe(
            Effect.annotateLogs({ threadId: run.threadId, runId: run.runId }),
          ),
          "failed" as const,
        )),
    Effect.tap(() => deferStaleRun(run)),
  );

export const sweepStaleRuns = Effect.fn("sweepStaleRuns")(function* () {
  const now = yield* Clock.currentTimeMillis;
  const stale = yield* ConvexServer.use((convex) => convex.query(api.threads.listStaleRuns, { now })).pipe(asServer);
  const results = yield* Effect.forEach(stale, checkStaleRun, { concurrency: 4 });
  const count = (result: (typeof results)[number]) => results.filter((each) => each === result).length;
  yield* Effect.logInfo("Checked runs whose worker stopped beating").pipe(
    Effect.annotateLogs({ stale: stale.length, settled: count("settled"), alive: count("alive"), failed: count("failed") }),
  );
});

export const staleRunsTask = schedules.task({
  id: STALE_RUNS_TASK_ID,
  cron: "*/5 * * * *",
  machine: "small-1x",
  maxDuration: 240,
  queue: { concurrencyLimit: 1 },
  retry: { maxAttempts: 1 },
  run: async (_payload, { signal }) => {
    await ServerRuntime.runPromise(sweepStaleRuns(), { signal });
  },
});
