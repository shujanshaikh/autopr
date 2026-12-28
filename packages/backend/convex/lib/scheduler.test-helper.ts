import { type FunctionReference, getFunctionName } from "convex/server";

import type { Id } from "../_generated/dataModel";
import { restartStalledInternal, runInternal } from "../purge";
import { handlerOf } from "./fakeDb.test-helper";

type Job = { name: string; args: { purgeId: Id<"purges">; run: number }; at: number; state: { kind: "pending" | "success" | "failed" } };

const MAX_JOBS = 2_000;

export function withPurgeScheduler<Context extends { db: object }>(base: Context) {
  const jobs: Job[] = [];
  const ran: Job[] = [];
  let now = 0;
  const ctx = {
    ...base,
    scheduler: {
      runAfter: async (delay: number, reference: FunctionReference<"mutation", "internal">, args: Job["args"]) =>
        String(jobs.push({ name: getFunctionName(reference), args, at: now + delay, state: { kind: "pending" } }) - 1),
    },
  };
  const runJob = async (job: Job) => {
    if (job.name !== "purge:runInternal") throw new Error(`Unexpected job: ${job.name}`);
    await handlerOf(runInternal)(ctx, job.args);
  };
  const restartStalled = async () => await handlerOf(restartStalledInternal)(ctx, {});
  const runNext = async (run = runJob) => {
    const [job] = jobs.filter(({ state }) => state.kind === "pending").sort((left, right) => left.at - right.at);
    if (!job) return false;
    if (ran.length >= MAX_JOBS) throw new Error("The purge never ends");
    now = job.at;
    ran.push(job);
    const scheduled = jobs.length;
    try {
      await run(job);
      job.state = { kind: "success" };
    } catch {
      jobs.length = scheduled;
      job.state = { kind: "failed" };
    }
    return true;
  };
  const runAll = async (run?: Parameters<typeof runNext>[0]) => {
    while (await runNext(run));
  };
  return { ctx, jobs, ran, runJob, runNext, runAll, restartStalled };
}
