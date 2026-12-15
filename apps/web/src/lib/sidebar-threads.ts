import { api } from "@autopr/backend/convex/_generated/api";
import { settledThreadsBefore } from "@autopr/shared/thread-settled";
import { useConvexAuth, usePaginatedQuery, useQuery } from "convex/react";
import { useDeferredValue } from "react";

import { SETTLED_INITIAL_COUNT } from "#/lib/workspace-sidebar";

let pageSettledBefore: number | undefined;

function sidebarSettledBefore() {
  pageSettledBefore ??= settledThreadsBefore(Date.now());
  return pageSettledBefore;
}

export function useLiveSidebarThreads() {
  const { isAuthenticated } = useConvexAuth();
  return useQuery(api.threads.listForSidebar, isAuthenticated ? { settledBefore: sidebarSettledBefore() } : "skip");
}

export function useSettledSidebarThreads() {
  const { isAuthenticated } = useConvexAuth();
  return usePaginatedQuery(
    api.threads.listSettledForSidebar,
    isAuthenticated ? { settledBefore: sidebarSettledBefore() } : "skip",
    { initialNumItems: SETTLED_INITIAL_COUNT },
  );
}

export function useSidebarThreadSearch(search: string) {
  const { isAuthenticated } = useConvexAuth();
  const deferredSearch = useDeferredValue(search.trim());
  return useQuery(api.threads.searchForSidebar, isAuthenticated && deferredSearch ? { search: deferredSearch } : "skip");
}
