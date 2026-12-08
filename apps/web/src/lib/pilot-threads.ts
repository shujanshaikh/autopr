import { isThreadSettled } from "@autopr/shared/thread-settled";

import type { SidebarThreadRecord } from "#/lib/workspace-sidebar";

export interface PilotThreadRecord extends SidebarThreadRecord {
  pilot?: { archivedAt?: number };
  pilotThreadId?: string;
}

function matchesSearch(thread: SidebarThreadRecord, search: string) {
  return !search || `${thread.title ?? ""} ${thread.threadId}`.toLocaleLowerCase().includes(search);
}

export function groupPilotThreads<T extends PilotThreadRecord>(
  threads: readonly T[],
  options: { search: string; now?: number },
): { pilots: T[]; crewByPilot: Map<string, T[]>; plainThreads: T[] } {
  const search = options.search.trim().toLocaleLowerCase();
  const crewByPilot = new Map<string, T[]>();
  for (const thread of threads) {
    if (thread.pilot) crewByPilot.set(thread.threadId, []);
  }
  const plainThreads: T[] = [];
  for (const thread of threads) {
    if (thread.pilot) continue;
    const crew = thread.pilotThreadId ? crewByPilot.get(thread.pilotThreadId) : undefined;
    if (!crew) {
      plainThreads.push(thread);
      continue;
    }
    if (!isThreadSettled(thread, options.now) && matchesSearch(thread, search)) crew.push(thread);
  }
  for (const crew of crewByPilot.values()) {
    crew.sort((left, right) => left.createdAt - right.createdAt || left.threadId.localeCompare(right.threadId));
  }
  const pilots = threads
    .filter((thread) => thread.pilot
      && (matchesSearch(thread, search) || (crewByPilot.get(thread.threadId)?.length ?? 0) > 0))
    .sort((left, right) =>
      Number(Boolean(left.pilot?.archivedAt)) - Number(Boolean(right.pilot?.archivedAt))
      || right.createdAt - left.createdAt
      || left.threadId.localeCompare(right.threadId));
  return { pilots, crewByPilot, plainThreads };
}
