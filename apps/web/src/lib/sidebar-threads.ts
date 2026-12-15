import { api } from "@autopr/backend/convex/_generated/api";
import { settledThreadsBefore } from "@autopr/shared/thread-settled";
import { useConvexAuth, useQuery } from "convex/react";

export const sidebarSettledBefore = settledThreadsBefore(Date.now());

export function useLiveSidebarThreads() {
  const { isAuthenticated } = useConvexAuth();
  return useQuery(api.threads.listForSidebar, isAuthenticated ? { settledBefore: sidebarSettledBefore } : "skip");
}
