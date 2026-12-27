import { type FunctionReference, getFunctionName } from "convex/server";

import { retryInternal, runInternal } from "../purge";
import { handlerOf } from "./fakeDb.test-helper";

type Job = { name: string; args: never; at: number; state: { kind: "pending" | "success" | "failed" } };

const MAX_JOBS = 2_000;

const handlers: Record<string, (ctx: unknown, args: never) => unknown> = {
  "purge:runInternal": handlerOf(runInternal),
  "purge:retryInternal": handlerOf(retryInternal),
};

export function withPurgeScheduler<Context extends { db: object }>(base: Context) {
  const jobs: Job[] = [];
  const ran: Job[] = [];
  let now = 0;
  const ctx = {
    ...base,
    db: { ...base.db, system: { get: async (id: string) => jobs[Number(id)] ?? null } },
    scheduler: {
      runAfter: async (delay: number, reference: FunctionReference<"mutation", "internal">, args: never) =>
        String(jobs.push({ name: getFunctionName(reference), args, at: now + delay, state: { kind: "pending" } }) - 1),
    },
  };
  const runNext = async (run = (job: Job) => Promise.resolve(handlers[job.name]!(ctx, job.args))) => {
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
  return { ctx, jobs, ran, runNext, runAll };
}
