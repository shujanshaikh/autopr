import { api } from "@autopr/backend/convex/_generated/api";
import { settledThreadsBefore } from "@autopr/shared/thread-settled";
import { useQuery } from "convex/react";

import { savedThreadRows, useLiveOrSaved } from "#/lib/saved-data";
import { useSignedIn } from "#/lib/signed-in";

export const sidebarSettledBefore = settledThreadsBefore(Date.now());

export function useSidebarThreads() {
  const isAuthenticated = useSignedIn();
  const live = useQuery(api.threads.listForSidebar, isAuthenticated ? { settledBefore: sidebarSettledBefore } : "skip");
  return { live: live !== undefined, threads: useLiveOrSaved("threads", live, savedThreadRows) };
}
