import { api } from "@autopr/backend/convex/_generated/api";
import { settledThreadsBefore } from "@autopr/shared/thread-settled";
import { useQuery } from "convex/react";

import { useSignedIn } from "#/lib/signed-in";

export const sidebarSettledBefore = settledThreadsBefore(Date.now());

export function useLiveSidebarThreads() {
  const isAuthenticated = useSignedIn();
  return useQuery(api.threads.listForSidebar, isAuthenticated ? { settledBefore: sidebarSettledBefore } : "skip");
}
