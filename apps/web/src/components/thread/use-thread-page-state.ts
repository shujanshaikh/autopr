import { api } from "@autopr/backend/convex/_generated/api";
import { isThreadSettled } from "@autopr/shared/thread-settled";
import { useQuery } from "convex/react";
import { useMemo, useState } from "react";

import { type PilotView, usePilotDigest } from "#/components/pilot/pilot-panel";
import { useModelProviders } from "#/lib/model-providers";
import { useProjects } from "#/lib/projects";
import type { SavedThread } from "#/lib/saved-data";
import { useSignedIn } from "#/lib/signed-in";
import { useSidebarThreads } from "#/lib/sidebar-threads";

export type ThreadPageData = ReturnType<typeof useThreadPageQueries>;
export type ShownThread = SavedThread["thread"] | ThreadPageData["thread"];
export type PilotState = ReturnType<typeof usePilotState>;

export function useThreadPageQueries(projectId: string, threadId: string) {
  const isAuthenticated = useSignedIn();
  const loadedProject = useQuery(api.projects.get, isAuthenticated ? { projectId } : "skip");
  const thread = useQuery(api.threads.get, isAuthenticated ? { threadId } : "skip");
  const { projects, live: projectsLive } = useProjects();
  const { threads: sidebarThreads } = useSidebarThreads();
  const project = loadedProject === undefined && projectsLive
    ? projects?.find((entry) => entry.projectId === projectId)
    : loadedProject;
  const modelProviders = useModelProviders(isAuthenticated);

  return {
    isAuthenticated,
    project,
    thread,
    sidebarThreads,
    modelProviders,
  };
}

export function usePilotState({ threadId, thread, sidebarThreads, isAuthenticated }: Pick<ThreadPageData, "sidebarThreads" | "isAuthenticated"> & {
  threadId: string;
  thread: ShownThread;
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
