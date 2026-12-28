import { api } from "@autopr/backend/convex/_generated/api";
import { activeRun } from "@autopr/shared/thread-run";
import { mergeThreadLists } from "@autopr/shared/thread-settled";
import { Tooltip, TooltipContent, TooltipTrigger } from "@autopr/ui/components/tooltip";
import { cn } from "@autopr/ui/lib/utils";
import { useMatchRoute, useNavigate } from "@tanstack/react-router";
import { useConvex, useConvexAuth, useQuery } from "convex/react";
import { Chat, Compose, Plus, X } from "@autopr/ui/components/icons";
import { useEffect, useMemo, useState } from "react";
import { PilotFace } from "#/components/pilot/pilot-face";

import type { WorkspaceProject, WorkspaceThread } from "#/components/workspace-sidebar";
import { savedData } from "#/lib/saved-data";
import { useSignedIn } from "#/lib/signed-in";
import {
  knownThreadTabs,
  parseThreadTabs,
  recentThreadTabIds,
  THREAD_TABS_STORAGE_KEY,
  type ThreadTab,
  withoutThreadTab,
  withThreadTab,
} from "#/lib/thread-tabs";
import { prefetchThread, useKeepThreadsWarm } from "#/lib/thread-messages-query";
import { resolveNewThreadProjectId } from "#/lib/workspace-sidebar";

function readStoredTabs() {
  try {
    return parseThreadTabs(window.localStorage.getItem(THREAD_TABS_STORAGE_KEY));
  } catch {
    return [];
  }
}

function storeTabs(tabs: readonly ThreadTab[]) {
  try {
    window.localStorage.setItem(THREAD_TABS_STORAGE_KEY, JSON.stringify(tabs));
  } catch {
    return;
  }
}

const tabClassName = "group/tab relative flex h-8 min-w-0 max-w-56 flex-1 basis-56 items-center gap-2 rounded-[8px] border px-2.5 text-[13px] transition-colors";
const activeTabClassName = "border-foreground/[0.06] bg-foreground/[0.1] text-foreground";
const idleTabClassName = "border-transparent bg-foreground/[0.04] text-muted-foreground hover:bg-foreground/[0.07] hover:text-foreground";

export function ThreadTabs({
  projects,
  threads,
  activeProjectId,
  activeThreadId,
}: {
  projects: WorkspaceProject[] | undefined;
  threads: WorkspaceThread[] | undefined;
  activeProjectId?: string;
  activeThreadId?: string;
}) {
  const navigate = useNavigate();
  const convex = useConvex();
  const matchRoute = useMatchRoute();
  const signedIn = useSignedIn();
  const { isAuthenticated } = useConvexAuth();
  const [tabs, setTabs] = useState<readonly ThreadTab[]>(readStoredTabs);
  const tabThreadIds = useMemo(() => tabs.map((tab) => tab.threadId), [tabs]);
  const loadedTabThreads = useQuery(api.threads.listForTabs, signedIn ? { threadIds: tabThreadIds } : "skip");
  const warmTabThreadIds = useMemo(() => recentThreadTabIds(tabs, activeThreadId), [activeThreadId, tabs]);
  useKeepThreadsWarm(isAuthenticated ? warmTabThreadIds : undefined);

  const [syncedFrom, setSyncedFrom] = useState<{ activeThreadId?: string; tabThreads?: WorkspaceThread[] }>({});
  const tabThreadsChanged = loadedTabThreads !== undefined && syncedFrom.tabThreads !== loadedTabThreads;
  if (syncedFrom.activeThreadId !== activeThreadId || tabThreadsChanged) {
    let next = tabs;
    if (activeProjectId && activeThreadId && syncedFrom.activeThreadId !== activeThreadId) {
      next = withThreadTab(next, { projectId: activeProjectId, threadId: activeThreadId });
    }
    if (tabThreadsChanged) {
      next = knownThreadTabs(next, new Set(tabThreadIds), new Set(loadedTabThreads.map((thread) => thread.threadId)));
    }
    setSyncedFrom({ activeThreadId, tabThreads: loadedTabThreads ?? syncedFrom.tabThreads });
    if (next !== tabs) setTabs(next);
  }
  const threadsById = useMemo(
    () => new Map(mergeThreadLists([threads, syncedFrom.tabThreads]).map((thread) => [thread.threadId, thread] as const)),
    [syncedFrom.tabThreads, threads],
  );

  useEffect(() => {
    storeTabs(tabs);
  }, [tabs]);
  const tabsChecked = loadedTabThreads !== undefined;
  useEffect(() => {
    if (tabsChecked) savedData.keepOnlyThreads(tabThreadIds);
  }, [tabThreadIds, tabsChecked]);

  const newThreadProjectId = resolveNewThreadProjectId(projects ?? [], { activeProjectId });
  const openNewThread = () => {
    if (newThreadProjectId) void navigate({ to: "/project/$projectId", params: { projectId: newThreadProjectId } });
  };
  const openTab = (tab: ThreadTab) =>
    void navigate({ to: "/project/$projectId/thread/$threadId", params: { projectId: tab.projectId, threadId: tab.threadId } });
  const closeTab = (tab: ThreadTab) => {
    const { tabs: next, neighbor } = withoutThreadTab(tabs, tab.threadId);
    setTabs(next);
    if (tab.threadId !== activeThreadId) return;
    if (neighbor) openTab(neighbor);
    else void navigate({ to: "/project/$projectId", params: { projectId: tab.projectId } });
  };

  const showNewThreadTab = Boolean(matchRoute({ to: "/project/$projectId" }) || matchRoute({ to: "/dashboard" }));

  return (
    <nav
      aria-label="Open threads"
      className="hidden h-12 shrink-0 items-center gap-1.5 overflow-x-auto pr-2 [scrollbar-width:none] md:flex"
    >
      {tabs.map((tab) => {
        const thread = threadsById.get(tab.threadId);
        const active = tab.threadId === activeThreadId;
        const title = thread?.title ?? "Untitled thread";
        return (
          <div key={tab.threadId} className={cn(tabClassName, active ? activeTabClassName : idleTabClassName)}>
            <button
              type="button"
              onClick={() => openTab(tab)}
              onPointerEnter={() => void prefetchThread(convex, tab.threadId)}
              onFocus={() => void prefetchThread(convex, tab.threadId)}
              aria-current={active ? "page" : undefined}
              title={title}
              className="absolute inset-0 rounded-[8px] outline-none focus-visible:ring-1 focus-visible:ring-[color:var(--cohere-form-focus)]"
            >
              <span className="sr-only">{title}</span>
            </button>
            <span className="pointer-events-none relative shrink-0">
              {thread?.pilot
                ? <PilotFace face={thread.pilot.face} className="size-4 rounded-[5px]" />
                : <Chat className="size-3.5 opacity-70" aria-hidden="true" />}
              {activeRun(thread) ? (
                <span className="absolute -right-0.5 -top-0.5 size-1.5 rounded-full bg-[color:var(--framer-success)]" aria-label="Working" />
              ) : null}
            </span>
            <span className="fade-truncate pointer-events-none relative min-w-0 flex-1">{thread || syncedFrom.tabThreads ? title : null}</span>
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    onClick={() => closeTab(tab)}
                    aria-label={`Close ${title}`}
                    className="absolute right-1.5 inline-flex size-5 items-center justify-center rounded-[4px] bg-sidebar-accent text-muted-foreground opacity-0 transition hover:text-foreground focus-visible:opacity-100 group-hover/tab:opacity-100 pointer-coarse:opacity-100"
                  />
                }
              >
                <X className="size-3" aria-hidden="true" />
              </TooltipTrigger>
              <TooltipContent side="bottom" sideOffset={6}>Close tab</TooltipContent>
            </Tooltip>
          </div>
        );
      })}
      {showNewThreadTab ? (
        <div aria-current="page" className={cn(tabClassName, activeTabClassName)}>
          <Compose className="size-3.5 shrink-0 opacity-80" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate">New thread</span>
        </div>
      ) : null}
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              onClick={openNewThread}
              disabled={!newThreadProjectId}
              aria-label="New thread tab"
              className="inline-flex size-8 shrink-0 items-center justify-center rounded-[8px] text-muted-foreground transition hover:bg-[color:var(--project-selected)] hover:text-foreground disabled:opacity-35"
            />
          }
        >
          <Plus className="size-4" aria-hidden="true" />
        </TooltipTrigger>
        <TooltipContent side="bottom" sideOffset={6}>New thread</TooltipContent>
      </Tooltip>
    </nav>
  );
}
