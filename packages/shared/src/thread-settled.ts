import { activeRun, type ThreadRun } from "./thread-run";

export const THREAD_AUTO_SETTLE_DAYS = 3;

const HOUR_MS = 60 * 60 * 1_000;
const DAY_MS = 24 * HOUR_MS;
const THREAD_AUTO_SETTLE_MS = THREAD_AUTO_SETTLE_DAYS * DAY_MS;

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
  return thread.updatedAt < now - THREAD_AUTO_SETTLE_MS;
}

export function settledThreadsBefore(now: number): number {
  return Math.floor((now - THREAD_AUTO_SETTLE_MS) / HOUR_MS) * HOUR_MS;
}

export function mergeThreadLists<T extends { threadId: string }>(lists: ReadonlyArray<ReadonlyArray<T> | undefined>): T[] {
  const seen = new Set<string>();
  const merged: T[] = [];
  for (const list of lists) {
    for (const thread of list ?? []) {
      if (seen.has(thread.threadId)) continue;
      seen.add(thread.threadId);
      merged.push(thread);
    }
  }
  return merged;
}
