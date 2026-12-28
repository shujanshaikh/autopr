import { api } from "@autopr/backend/convex/_generated/api";
import { settledThreadsBefore } from "@autopr/shared/thread-settled";
import { replaceEqualDeep } from "@tanstack/react-query";
import { useQuery } from "convex/react";
import { useState } from "react";

import { savedThreadRows, useLiveOrSaved } from "#/lib/saved-data";
import { useSignedIn } from "#/lib/signed-in";

export const sidebarSettledBefore = settledThreadsBefore(Date.now());

export function useSidebarThreads() {
  const isAuthenticated = useSignedIn();
  const live = useQuery(api.threads.listForSidebar, isAuthenticated ? { settledBefore: sidebarSettledBefore } : "skip");
  return { live: live !== undefined, threads: useLiveOrSaved("threads", live, savedThreadRows) };
}

export function keepUnchangedThreads<T extends { threadId: string }>(known: readonly T[], latest: readonly T[]): T[] {
  const knownById = new Map(known.map((thread) => [thread.threadId, thread] as const));
  return latest.map((thread) => replaceEqualDeep(knownById.get(thread.threadId), thread));
}

export function useUnchangedThreads<T extends { threadId: string }>(latest: T[] | undefined): T[] | undefined {
  const [synced, setSynced] = useState({ latest, threads: latest });
  if (synced.latest === latest) return synced.threads;
  const threads = latest && keepUnchangedThreads(synced.threads ?? [], latest);
  setSynced({ latest, threads });
  return threads;
}
