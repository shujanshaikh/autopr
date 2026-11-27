/** Threads untouched this long move to the settled list on their own. */
export const THREAD_AUTO_SETTLE_DAYS = 3;

const DAY_MS = 24 * 60 * 60 * 1_000;

type SettleableThread = {
  updatedAt: number;
  isLive?: boolean;
  settledOverride?: "settled" | "active";
  githubPullRequestState?: "open" | "closed" | "merged";
};

/** Whether a thread belongs in the settled (archived) list on web and mobile. */
export function isThreadSettled(thread: SettleableThread, now = Date.now()): boolean {
  if (thread.isLive) return false;
  if (thread.settledOverride === "settled") return true;
  if (thread.settledOverride === "active") return false;
  if (thread.githubPullRequestState === "closed" || thread.githubPullRequestState === "merged") return true;
  return thread.updatedAt < now - THREAD_AUTO_SETTLE_DAYS * DAY_MS;
}
