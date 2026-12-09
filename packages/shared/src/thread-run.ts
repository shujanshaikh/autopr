export type ThreadRun =
  | { status: "queued"; assistantMessageId: string; expiresAt: number }
  | { status: "running"; runId: string; assistantMessageId: string; stopped?: boolean; heartbeatAt?: number };

type RunOwner = { run?: ThreadRun } | null | undefined;

export function activeRun(thread: RunOwner) {
  return thread?.run?.status === "running" ? thread.run : undefined;
}

export function queuedRun(thread: RunOwner) {
  return thread?.run?.status === "queued" ? thread.run : undefined;
}

export function isThreadBusy(thread: RunOwner, now: number) {
  return Boolean(activeRun(thread)) || (queuedRun(thread)?.expiresAt ?? 0) > now;
}
