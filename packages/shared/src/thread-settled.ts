import { activeRun, type ThreadRun } from "./thread-run";

export const THREAD_AUTO_SETTLE_DAYS = 3;

const DAY_MS = 24 * 60 * 60 * 1_000;

type SettleableThread = {
  updatedAt: number;
  run?: ThreadRun;
  settledOverride?: "settled" | "active";
  pullRequest?: { imported?: { state: "open" | "closed" | "merged" } };
};

export function isThreadSettled(thread: SettleableThread, now = Date.now()): boolean {
  if (activeRun(thread)) return false;
  if (thread.settledOverride === "settled") return true;
  if (thread.settledOverride === "active") return false;
  const pullRequestState = thread.pullRequest?.imported?.state;
  if (pullRequestState === "closed" || pullRequestState === "merged") return true;
  return thread.updatedAt < now - THREAD_AUTO_SETTLE_DAYS * DAY_MS;
}
