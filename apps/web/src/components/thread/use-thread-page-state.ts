import { api } from "@autopr/backend/convex/_generated/api";
import { isThreadSettled } from "@autopr/shared/thread-settled";
import { useConvexAuth, useQuery } from "convex/react";
import { useMemo, useState } from "react";

import { type PilotView, usePilotDigest } from "#/components/pilot/pilot-panel";
import { useModelProviders } from "#/lib/model-providers";

export type ThreadPageData = ReturnType<typeof useThreadPageQueries>;
export type PilotState = ReturnType<typeof usePilotState>;

export function useThreadPageQueries(projectId: string, threadId: string) {
  const { isAuthenticated } = useConvexAuth();
  const loadedProject = useQuery(api.projects.get, isAuthenticated ? { projectId } : "skip");
  const loadedThread = useQuery(api.threads.get, isAuthenticated ? { threadId } : "skip");
  const projects = useQuery(api.projects.list, isAuthenticated ? {} : "skip");
  const sidebarThreads = useQuery(api.threads.listForSidebar, isAuthenticated ? {} : "skip");
  const project = loadedProject === undefined
    ? projects?.find((entry) => entry.projectId === projectId)
    : loadedProject;
  const thread = loadedThread === undefined
    ? sidebarThreads?.find((entry) => entry.threadId === threadId)
    : loadedThread;
  const modelProviders = useModelProviders(isAuthenticated);

  return {
    isAuthenticated,
    project,
    thread,
    sidebarThreads,
    modelProviders,
  };
}

export function usePilotState({ threadId, thread, sidebarThreads, isAuthenticated }: Pick<ThreadPageData, "thread" | "sidebarThreads" | "isAuthenticated"> & {
  threadId: string;
}) {
  const isPilot = Boolean(thread?.pilot);
  const [pilotView, setPilotView] = useState<PilotView>("chat");
  const crew = useMemo(
    () => isPilot
      ? (sidebarThreads ?? [])
        .filter((entry) => entry.pilotThreadId === threadId)
        .sort((left, right) =>
          Number(isThreadSettled(left)) - Number(isThreadSettled(right)) || right.updatedAt - left.updatedAt)
      : [],
    [isPilot, sidebarThreads, threadId],
  );
  const pilotOfThread = thread?.pilotThreadId
    ? sidebarThreads?.find((entry) => entry.threadId === thread.pilotThreadId && entry.pilot)
    : undefined;
  const digest = usePilotDigest(threadId, isPilot && isAuthenticated && pilotView !== "chat");

  return {
    isPilot,
    pilotView,
    setPilotView,
    crew,
    pilotOfThread,
    digest,
    needsYouCount: thread?.pilot?.needsYou ?? 0,
  };
}
