import { api } from "@autopr/backend/convex/_generated/api";
import type { Doc } from "@autopr/backend/convex/_generated/dataModel";
import { Button } from "@autopr/ui/components/button";
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@autopr/ui/components/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@autopr/ui/components/tooltip";
import { useMediaQuery } from "@autopr/ui/hooks/use-media-query";
import { cn } from "@autopr/ui/lib/utils";
import { useAction, useMutation, useQuery } from "convex/react";
import { isNativeSandboxProvider } from "@autopr/config/sandbox-providers";
import { DEFAULT_THREAD_TITLE } from "@autopr/backend/convex/lib/threadWorktree";
import { Check, CheckCheck, Columns2, GitBranch, GitPullRequest, KeyRound, List, Loader2, Maximize2, Minimize2, Monitor, PanelRight, Plus, Rows3, SlidersHorizontal, Split, Terminal, TextSearch, TextWrap, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from "react";

import { usePierreDiffPreferences, type PierreDiffStyle } from "#/components/ai-elements/pierre-diff-view";
import { PullRequestWorkspace } from "#/components/pull-request/pull-request-workspace";
import { useViewedSet } from "#/lib/use-viewed-set";
import { useDaytonaDesktop } from "./daytona-desktop-connection";
import { DaytonaDesktopView } from "./daytona-desktop-view";
import { DaytonaEnvironmentView } from "./daytona-environment-view";
import { DaytonaTerminalView } from "./daytona-terminal-view";
import { SideThreadView } from "./side-thread-view";
import { ThreadDiffCodeView } from "./thread-diff-code-view";
import { DiffTotals, ThreadDiffEmptyState, ThreadDiffLoadingList, ThreadPanelOverview } from "./thread-diff-panel-states";
import type { DiffPromptContext, ThreadDiffDeepLink } from "#/lib/thread-diff";
import type { ThreadDiffEntry } from "@autopr/shared/thread-diff";

export type ThreadDiffPanelProps = {
  entries: ThreadDiffEntry[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  isLoading?: boolean;
  projectId: string;
  threadId: string;
  pullRequestNumber?: number;
  maximized?: boolean;
  onMaximizedChange?: (maximized: boolean) => void;
  onAddPromptContext?: (context: DiffPromptContext) => void;
  onFixPullRequestChecks?: (pullRequestNumber: number, checkNames: string[]) => void;
  fixPullRequestChecksDisabled?: boolean;
  deepLink?: ThreadDiffDeepLink;
};

type SandboxRuntimeStatus = NonNullable<Doc<"projects">["sandboxRuntimeStatus"]>;

const MIN_PANEL_WIDTH = 380;
const DOCKED_MAIN_MIN_WIDTH = 420;
const DEFAULT_PANEL_WIDTH = 640;

export type ThreadDiffPanelTabKind = "overview" | "diff" | "pull-request" | "desktop" | "terminal" | "environment" | "side-thread";

type ThreadDiffPanelVisibleTab = {
  id: string;
  kind: ThreadDiffPanelTabKind;
  threadId?: string;
};

const OVERVIEW_TAB: ThreadDiffPanelVisibleTab = { id: "overview", kind: "overview" };
const DIFF_TAB: ThreadDiffPanelVisibleTab = { id: "diff", kind: "diff" };

function createTerminalTab(): ThreadDiffPanelVisibleTab {
  return {
    id: `terminal:${Date.now()}:${Math.random().toString(36).slice(2)}`,
    kind: "terminal",
  };
}

export type ThreadPanelTabDefinition = {
  kind: ThreadDiffPanelTabKind;
  label: string;
  menuLabel: string;
  icon: typeof GitBranch;
  description: string;
  sandboxOnly: boolean;
};

const PANEL_TAB_KINDS: ThreadPanelTabDefinition[] = [
  { kind: "overview", label: "Overview", menuLabel: "Overview", icon: List, description: "Summary of this thread", sandboxOnly: false },
  { kind: "diff", label: "Diffs", menuLabel: "Diffs", icon: GitBranch, description: "Review changes in this thread", sandboxOnly: false },
  { kind: "pull-request", label: "Pull requests", menuLabel: "Pull requests", icon: GitPullRequest, description: "Browse repository pull requests", sandboxOnly: false },
  { kind: "desktop", label: "Desktop", menuLabel: "Desktop", icon: Monitor, description: "View the sandbox desktop", sandboxOnly: true },
  { kind: "terminal", label: "Terminal", menuLabel: "New terminal", icon: Terminal, description: "Run commands in the sandbox", sandboxOnly: true },
  { kind: "environment", label: "Environment", menuLabel: "Environment", icon: KeyRound, description: "Manage variables and secrets", sandboxOnly: true },
];

const SIDE_THREAD_TAB: ThreadPanelTabDefinition = {
  kind: "side-thread",
  label: "New side thread",
  menuLabel: "New side thread",
  icon: Split,
  description: "Explore without adding to this chat",
  sandboxOnly: false,
};

function sideThreadLabel(title?: string) {
  return title && title !== DEFAULT_THREAD_TITLE ? title : "New side thread";
}

const DIFF_LAYOUT_OPTIONS: Array<{
  value: PierreDiffStyle;
  label: string;
  icon: typeof GitBranch;
}> = [
  { value: "unified", label: "Unified", icon: Rows3 },
  { value: "split", label: "Split", icon: Columns2 },
];

function getMaxPanelWidth(panelElement?: HTMLElement | null) {
  if (typeof window === "undefined") return DEFAULT_PANEL_WIDTH;
  const containerWidth = panelElement?.parentElement?.getBoundingClientRect().width ?? window.innerWidth;

  return Math.max(
    MIN_PANEL_WIDTH,
    Math.floor(containerWidth - DOCKED_MAIN_MIN_WIDTH),
  );
}

export function ThreadDiffPanel({
  entries,
  open,
  onOpenChange,
  isLoading = false,
  projectId,
  threadId,
  pullRequestNumber,
  maximized = false,
  onMaximizedChange,
  onAddPromptContext,
  onFixPullRequestChecks,
  fixPullRequestChecksDisabled,
  deepLink,
}: ThreadDiffPanelProps) {
  const [panelWidth, setPanelWidth] = useState(() => getMaxPanelWidth());
  const [isResizingPanel, setIsResizingPanel] = useState(false);
  const [viewedEntryIds, setViewedEntryIds] = useViewedSet(`autopr.viewed-diffs.v1:${threadId}`);
  const [visibleTabs, setVisibleTabs] = useState<ThreadDiffPanelVisibleTab[]>(() => [OVERVIEW_TAB, DIFF_TAB]);
  const [activeTabId, setActiveTabId] = useState(DIFF_TAB.id);
  const [handledDeepLink, setHandledDeepLink] = useState(deepLink);
  const [overviewDeepLink, setOverviewDeepLink] = useState<ThreadDiffDeepLink>();
  const [desktopStatusLoading, setDesktopStatusLoading] = useState(false);
  const [desktopRuntimeStatus, setDesktopRuntimeStatus] = useState<SandboxRuntimeStatus>();
  const [desktopStatusError, setDesktopStatusError] = useState<string | undefined>();
  const [desktopFullscreen, setDesktopFullscreen] = useState(false);
  const [hasOpenedDesktop, setHasOpenedDesktop] = useState(false);
  const { diffStyle, similarChanges, wordWrap, setDiffStyle, setSimilarChanges, setWordWrap } = usePierreDiffPreferences();
  const mobileDiffOnly = useMediaQuery("(max-width: 1023px)");
  const panelRef = useRef<HTMLElement | null>(null);
  const panelWidthRef = useRef(panelWidth);
  const resizeCleanupRef = useRef<(() => void) | undefined>(undefined);
  const panelResizeObserverRef = useRef<ResizeObserver | undefined>(undefined);
  const project = useQuery(api.projects.get, { projectId });
  const sdkProject = project !== undefined && project !== null && !isNativeSandboxProvider(project.sandboxProvider);
  const menuGroups = [
    { label: "Thread", tabs: PANEL_TAB_KINDS.filter((item) => !item.sandboxOnly) },
    ...(sdkProject ? [] : [{ label: "Sandbox", tabs: PANEL_TAB_KINDS.filter((item) => item.sandboxOnly) }]),
  ];
  const sideThreads = useQuery(api.threads.listSideThreads, { parentThreadId: threadId });
  const createSideThread = useMutation(api.threads.createSideThread);
  const getSandboxRuntimeStatus = useAction(api.projectActions.getSandboxRuntimeStatus);
  const { desktop, load: requestDesktop, keepAlive: keepDesktopAlive } = useDaytonaDesktop(projectId, threadId);
  const desktopWebsocketUrl = desktop.connection?.websocketUrl;
  const desktopWebsocketUrlExpiresAt = desktop.connection?.expiresAt;
  const desktopConnectionRevision = desktop.connection?.revision;
  const desktopError = desktop.error ?? desktopStatusError;

  if (deepLink !== handledDeepLink) {
    setHandledDeepLink(deepLink);
    setOverviewDeepLink(undefined);
    setVisibleTabs((current) => current.some((tab) => tab.kind === "diff")
      ? current
      : [...current, DIFF_TAB]);
    setActiveTabId(DIFF_TAB.id);
  }

  const setEntryViewed = useCallback((entryId: string, viewed: boolean) => {
    setViewedEntryIds((current) => {
      const next = new Set(current);
      if (viewed) next.add(entryId);
      else next.delete(entryId);
      return next;
    });
  }, [setViewedEntryIds]);

  const activeTab = visibleTabs.find((tab) => tab.id === activeTabId)?.kind ?? visibleTabs[0]?.kind;
  const terminalTabs = useMemo(() => visibleTabs.filter((tab) => tab.kind === "terminal"), [visibleTabs]);
  const sideThreadTabs = useMemo(() => visibleTabs.flatMap((tab) => (
    tab.kind === "side-thread" && tab.threadId ? [{ id: tab.id, threadId: tab.threadId }] : []
  )), [visibleTabs]);

  useEffect(() => {
    panelWidthRef.current = panelWidth;
  }, [panelWidth]);

  useEffect(() => {
    if (!visibleTabs.some((tab) => tab.id === activeTabId)) {
      setActiveTabId(visibleTabs[0]?.id ?? "");
    }
  }, [activeTabId, visibleTabs]);

  const setPanelElement = useCallback((panel: HTMLElement | null) => {
    panelResizeObserverRef.current?.disconnect();
    panelResizeObserverRef.current = undefined;
    panelRef.current = panel;

    const container = panel?.parentElement;
    if (!panel || !container || typeof ResizeObserver === "undefined") return;

    const resizeObserver = new ResizeObserver(() => {
      setPanelWidth((currentWidth) => {
        const nextWidth = Math.min(currentWidth, getMaxPanelWidth(panel));
        panelWidthRef.current = nextWidth;
        panel.style.setProperty("--thread-diff-width", `min(${nextWidth}px, calc(100% - ${DOCKED_MAIN_MIN_WIDTH}px))`);
        return nextWidth;
      });
    });

    resizeObserver.observe(container);
    panelResizeObserverRef.current = resizeObserver;
  }, []);

  const totals = useMemo(() => {
    let additions = 0;
    let deletions = 0;
    for (const entry of entries) {
      additions += entry.additions;
      deletions += entry.deletions;
    }
    return { additions, deletions, files: new Set(entries.map((entry) => entry.file)).size };
  }, [entries]);
  const allEntriesViewed = entries.length > 0 && entries.every((entry) => viewedEntryIds.has(entry.id));
  const renderedActiveTab = mobileDiffOnly ? "diff" : activeTab;

  const startResize = useCallback(
    (event: ReactPointerEvent<HTMLButtonElement>) => {
      event.preventDefault();
      resizeCleanupRef.current?.();

      const pointerId = event.pointerId;
      const startX = event.clientX;
      const startWidth = panelWidthRef.current;
      const target = event.currentTarget;
      const panel = panelRef.current;
      const previousCursor = document.body.style.cursor;
      const previousUserSelect = document.body.style.userSelect;
      let resizing = true;
      let nextWidth = startWidth;
      let animationFrame: number | undefined;

      target.setPointerCapture(pointerId);
      document.body.style.cursor = "col-resize";
      document.body.style.userSelect = "none";
      setIsResizingPanel(true);

      const handlePointerMove = (moveEvent: PointerEvent) => {
        nextWidth = Math.min(getMaxPanelWidth(panel), Math.max(MIN_PANEL_WIDTH, startWidth + startX - moveEvent.clientX));

        if (animationFrame !== undefined) return;
        animationFrame = window.requestAnimationFrame(() => {
          animationFrame = undefined;
          panelWidthRef.current = nextWidth;
          panel?.style.setProperty("--thread-diff-width", `min(${nextWidth}px, calc(100% - ${DOCKED_MAIN_MIN_WIDTH}px))`);
        });
      };

      const stopResize = () => {
        if (!resizing) return;
        resizing = false;

        if (animationFrame !== undefined) {
          window.cancelAnimationFrame(animationFrame);
          animationFrame = undefined;
        }
        panelWidthRef.current = nextWidth;
        panel?.style.setProperty("--thread-diff-width", `min(${nextWidth}px, calc(100% - ${DOCKED_MAIN_MIN_WIDTH}px))`);
        setPanelWidth(nextWidth);
        setIsResizingPanel(false);

        if (target.hasPointerCapture(pointerId)) {
          target.releasePointerCapture(pointerId);
        }
        document.body.style.cursor = previousCursor;
        document.body.style.userSelect = previousUserSelect;
        window.removeEventListener("pointermove", handlePointerMove);
        window.removeEventListener("pointerup", stopResize);
        window.removeEventListener("pointercancel", stopResize);
        resizeCleanupRef.current = undefined;
      };

      window.addEventListener("pointermove", handlePointerMove);
      window.addEventListener("pointerup", stopResize);
      window.addEventListener("pointercancel", stopResize);
      resizeCleanupRef.current = stopResize;
    },
    [],
  );

  useEffect(
    () => () => {
      resizeCleanupRef.current?.();
      panelResizeObserverRef.current?.disconnect();
    },
    [],
  );

  const showLoadingList = isLoading && entries.length === 0;
  const showEmpty = !isLoading && entries.length === 0;
  const panelMaximized = open && maximized;

  const refreshDesktopStatus = useCallback(async () => {
    setDesktopStatusLoading(true);
    setDesktopStatusError(undefined);

    try {
      const status = await getSandboxRuntimeStatus({ projectId, threadId });
      setDesktopRuntimeStatus(status.status);
    } catch (error) {
      setDesktopRuntimeStatus("unknown");
      setDesktopStatusError(error instanceof Error ? error.message : "Could not read the VM state.");
    } finally {
      setDesktopStatusLoading(false);
    }
  }, [getSandboxRuntimeStatus, projectId, threadId]);

  const openSideThread = useCallback((sideThreadId: string) => {
    const tabId = `side-thread:${sideThreadId}`;
    setVisibleTabs((current) => (
      current.some((tab) => tab.id === tabId) ? current : [...current, { id: tabId, kind: "side-thread", threadId: sideThreadId }]
    ));
    setActiveTabId(tabId);
  }, []);

  const startSideThread = useCallback(() => {
    void createSideThread({ parentThreadId: threadId }).then(openSideThread, (error) => {
      console.error("Could not start a side thread", error);
    });
  }, [createSideThread, openSideThread, threadId]);

  const openPanelTab = useCallback(
    (kind: ThreadDiffPanelTabKind) => {
      if (kind === "side-thread") {
        startSideThread();
        return;
      }

      if (kind === "terminal") {
        const terminalTab = createTerminalTab();
        setVisibleTabs((current) => [...current, terminalTab]);
        setActiveTabId(terminalTab.id);
        return;
      }

      const tabId = kind;
      setVisibleTabs((current) => (current.some((tab) => tab.id === tabId) ? current : [...current, { id: tabId, kind }]));
      setActiveTabId(tabId);

      if (kind === "desktop") {
        setHasOpenedDesktop(true);
        if (!desktopRuntimeStatus && !desktopStatusLoading) {
          void refreshDesktopStatus();
        }
      }
    },
    [desktopRuntimeStatus, desktopStatusLoading, refreshDesktopStatus, startSideThread],
  );

  const selectPanelTab = useCallback(
    (tab: ThreadDiffPanelVisibleTab) => {
      setActiveTabId(tab.id);

      if (tab.kind === "desktop") {
        setHasOpenedDesktop(true);
        if (!desktopRuntimeStatus && !desktopStatusLoading) {
          void refreshDesktopStatus();
        }
      }
    },
    [desktopRuntimeStatus, desktopStatusLoading, refreshDesktopStatus],
  );

  const openFileDiff = useCallback((entry: ThreadDiffEntry) => {
    setOverviewDeepLink({ entryId: entry.id, file: entry.file, requestId: Date.now() });
    openPanelTab("diff");
  }, [openPanelTab]);

  const removePanelTab = useCallback(
    (tabId: string) => {
      setVisibleTabs((current) => {
        const removedIndex = current.findIndex((tab) => tab.id === tabId);
        const next = current.filter((tab) => tab.id !== tabId);
        if (activeTabId === tabId) {
          setActiveTabId(next[Math.max(0, removedIndex - 1)]?.id ?? next[0]?.id ?? "");
        }
        return next;
      });
    },
    [activeTabId],
  );

  const loadDesktop = useCallback(async (
    recoverStream = false,
    preserveConnection = false,
    failedRevision?: number,
  ) => {
    setDesktopStatusError(undefined);
    const recovered = await requestDesktop(recoverStream, preserveConnection, failedRevision);

    if (recovered) {
      setDesktopRuntimeStatus("started");
    } else if (!preserveConnection) {
      void refreshDesktopStatus();
    }

    return recovered;
  }, [refreshDesktopStatus, requestDesktop]);

  const openDesktop = useCallback(() => {
    const recoverStream = desktopError !== undefined;
    void loadDesktop(recoverStream);
  }, [desktopError, loadDesktop]);

  useEffect(() => {
    const viewing = renderedActiveTab === "terminal" || (renderedActiveTab === "desktop" && desktopWebsocketUrl);
    if (!open || !viewing) return;

    return keepDesktopAlive();
  }, [desktopWebsocketUrl, keepDesktopAlive, open, renderedActiveTab]);

  return (
    <aside
      ref={setPanelElement}
      id="thread-changes-panel"
      aria-hidden={!open}
      className={cn(
        "relative h-full max-h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background lg:z-auto lg:shrink-0 lg:flex-none lg:flex-row lg:border-l lg:border-border/70 lg:transition-[width] lg:duration-300 lg:ease-[cubic-bezier(0.22,1,0.36,1)] lg:will-change-[width] motion-reduce:transition-none",
        isResizingPanel && "transition-none",
        panelMaximized
          ? "w-full lg:w-full"
          : "w-full lg:w-[var(--thread-diff-width)] lg:shrink-0",
        open ? "flex" : "hidden",
      )}
      style={{ "--thread-diff-width": `min(${panelWidth}px, calc(100% - ${DOCKED_MAIN_MIN_WIDTH}px))` } as CSSProperties & Record<"--thread-diff-width", string>}
    >
        <button
          type="button"
          aria-label="Resize changes panel"
          className={cn(
            "group/resize absolute inset-y-0 left-0 z-20 hidden w-1.5 cursor-col-resize touch-none focus-visible:outline-none lg:block",
            panelMaximized && "lg:hidden",
          )}
          onPointerDown={startResize}
        >
          <span
            aria-hidden="true"
            className={cn(
              "absolute inset-y-0 left-0 w-px transition-colors group-hover/resize:bg-[color:var(--project-selected-strong)] group-focus-visible/resize:bg-[color:var(--project-selected-strong)]",
              isResizingPanel && "bg-[color:var(--project-selected-strong)]",
            )}
          />
        </button>

        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <header className="relative hidden shrink-0 flex-col bg-background lg:flex">
          <div className="flex h-11 items-center gap-1 border-b border-border/70 px-2">
            <nav aria-label="Open workspace surfaces" className="surface-tabs-scroll flex min-w-0 items-center gap-0.5 overflow-x-auto">
              {visibleTabs.map((visibleTab) => {
                const tabDefinition = visibleTab.kind === "side-thread"
                  ? SIDE_THREAD_TAB
                  : PANEL_TAB_KINDS.find((candidate) => candidate.kind === visibleTab.kind);
                if (!tabDefinition) return null;
                const Icon = tabDefinition.icon;
                const selected = activeTabId === visibleTab.id;
                const label = visibleTab.kind === "side-thread"
                  ? sideThreadLabel(sideThreads?.find((sideThread) => sideThread.threadId === visibleTab.threadId)?.title)
                  : tabDefinition.label;
                const closable = visibleTab.kind !== "overview";

                return (
                  <div
                    key={visibleTab.id}
                    className={cn(
                      "group/tab flex h-7 shrink-0 items-center rounded-md transition-colors",
                      selected
                        ? "bg-foreground/[0.07] text-foreground"
                        : "text-muted-foreground hover:bg-foreground/[0.04] hover:text-foreground",
                    )}
                  >
                    <button
                      type="button"
                      aria-pressed={selected}
                      onClick={() => selectPanelTab(visibleTab)}
                      className={cn(
                        "flex h-full min-w-0 max-w-[168px] items-center gap-1.5 rounded-md pl-2.5 text-[13px] font-medium focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[color:var(--cohere-form-focus)]",
                        closable ? "pr-1.5" : "pr-2.5",
                      )}
                      title={label}
                    >
                      <Icon className="size-3.5 shrink-0" aria-hidden="true" />
                      <span className="truncate">{label}</span>
                      {visibleTab.kind === "pull-request" && pullRequestNumber ? (
                        <span className="size-1.5 shrink-0 rounded-full bg-[color:var(--project-selected-strong)]" aria-hidden="true" />
                      ) : null}
                    </button>
                    {closable ? (
                      <button
                        type="button"
                        onClick={() => removePanelTab(visibleTab.id)}
                        className={cn(
                          "mr-1 inline-flex size-4 shrink-0 items-center justify-center rounded-[4px] hover:bg-foreground/10 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[color:var(--cohere-form-focus)]",
                          selected ? "opacity-60 hover:opacity-100" : "opacity-0 group-hover/tab:opacity-60 group-focus-within/tab:opacity-60",
                        )}
                        aria-label={`Close ${label}`}
                        title={`Close ${label}`}
                      >
                        <X className="size-3" aria-hidden="true" />
                      </button>
                    ) : null}
                  </div>
                );
              })}
            </nav>

            <DropdownMenu>
              <DropdownMenuTrigger render={<Button type="button" variant="ghost" size="icon" className="size-7 shrink-0 rounded-md text-muted-foreground hover:text-foreground aria-expanded:bg-foreground/[0.07] aria-expanded:text-foreground" aria-label="Add workspace surface" />}>
                <Plus className="size-4" aria-hidden="true" />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" sideOffset={6} className="w-60 rounded-[var(--radius-xl)] p-1 shadow-lg">
                {menuGroups.map((group, groupIndex) => (
                  <DropdownMenuGroup key={group.label}>
                    {groupIndex > 0 ? <DropdownMenuSeparator className="mx-0 my-1" /> : null}
                    <DropdownMenuLabel className="px-2 pt-1.5 pb-1 text-[11px]">{group.label}</DropdownMenuLabel>
                    {group.tabs.map((tab) => {
                      const Icon = tab.icon;
                      const current = tab.kind !== "terminal" && activeTab === tab.kind;
                      return (
                        <DropdownMenuItem key={tab.kind} onClick={() => openPanelTab(tab.kind)} className="gap-2.5 rounded-md px-2 py-1.5 text-[13px]">
                          <Icon className="size-4 text-muted-foreground" aria-hidden="true" />
                          <span className="min-w-0 flex-1 truncate">{tab.menuLabel}</span>
                          {tab.kind === "diff" && entries.length > 0 ? (
                            <DiffTotals additions={totals.additions} deletions={totals.deletions} />
                          ) : null}
                          {current ? <Check className="size-3.5 text-foreground/80" aria-hidden="true" /> : null}
                        </DropdownMenuItem>
                      );
                    })}
                  </DropdownMenuGroup>
                ))}
                <DropdownMenuGroup>
                  <DropdownMenuSeparator className="mx-0 my-1" />
                  <DropdownMenuLabel className="px-2 pt-1.5 pb-1 text-[11px]">Side threads</DropdownMenuLabel>
                  <DropdownMenuItem onClick={startSideThread} className="gap-2.5 rounded-md px-2 py-1.5 text-[13px]">
                    <Plus className="size-4 text-muted-foreground" aria-hidden="true" />
                    <span className="min-w-0 flex-1 truncate">{SIDE_THREAD_TAB.menuLabel}</span>
                  </DropdownMenuItem>
                  {sideThreads?.filter((sideThread) => sideThread.hasMessages).map((sideThread) => (
                    <DropdownMenuItem key={sideThread.threadId} onClick={() => openSideThread(sideThread.threadId)} className="gap-2.5 rounded-md px-2 py-1.5 text-[13px]">
                      <Split className="size-4 text-muted-foreground" aria-hidden="true" />
                      <span className="min-w-0 flex-1 truncate">{sideThreadLabel(sideThread.title)}</span>
                      {activeTabId === `side-thread:${sideThread.threadId}` ? <Check className="size-3.5 text-foreground/80" aria-hidden="true" /> : null}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuGroup>
              </DropdownMenuContent>
            </DropdownMenu>

            <div className="ml-auto flex shrink-0 items-center gap-0.5">
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className={cn("size-7 rounded-md text-muted-foreground hover:text-foreground", panelMaximized && "bg-foreground/[0.07] text-foreground")}
                      onClick={() => onMaximizedChange?.(!panelMaximized)}
                      aria-pressed={panelMaximized}
                      aria-label={panelMaximized ? "Restore surface panel size" : "Maximize surface panel"}
                    >
                      {panelMaximized ? (
                        <Minimize2 className="size-3.5" aria-hidden="true" />
                      ) : (
                        <Maximize2 className="size-3.5" aria-hidden="true" />
                      )}
                    </Button>
                  }
                />
                <TooltipContent side="bottom" sideOffset={8}>
                  {panelMaximized ? "Restore Surface" : "Maximize Surface"}
                </TooltipContent>
              </Tooltip>

              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button type="button" variant="ghost" size="icon" className="size-7 rounded-md text-muted-foreground hover:text-foreground" onClick={() => onOpenChange(false)} aria-label="Close panel">
                      <PanelRight className="size-3.5" aria-hidden="true" />
                    </Button>
                  }
                />
                <TooltipContent side="bottom" sideOffset={8}>Close Panel</TooltipContent>
              </Tooltip>
            </div>
          </div>

          {renderedActiveTab === "diff" ? (
            <div className="flex h-10 items-center gap-2 border-b border-border/70 px-3">
              <p className="flex min-w-0 flex-1 items-center gap-2 text-[13px]">
                {entries.length > 0 ? (
                  <>
                    <span className="truncate text-foreground/85">
                      {totals.files} {totals.files === 1 ? "file" : "files"} changed
                    </span>
                    <DiffTotals additions={totals.additions} deletions={totals.deletions} />
                  </>
                ) : (
                  <span className="truncate text-muted-foreground">{showLoadingList ? "Reading changes…" : "No changes yet"}</span>
                )}
              </p>

              {entries.length > 0 ? (
                <div className="flex shrink-0 items-center gap-1">
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          aria-pressed={allEntriesViewed}
                          aria-label={allEntriesViewed ? "Mark all files unviewed" : "Mark all files viewed"}
                          onClick={() => {
                            const markViewed = !allEntriesViewed;
                            setViewedEntryIds(markViewed ? new Set(entries.map((entry) => entry.id)) : new Set());
                          }}
                          className={cn(
                            "size-7 rounded-md text-muted-foreground hover:text-foreground",
                            allEntriesViewed && "text-[color:var(--project-selected-strong)] hover:text-[color:var(--project-selected-strong)]",
                          )}
                        >
                          <CheckCheck className="size-4" aria-hidden="true" />
                        </Button>
                      }
                    />
                    <TooltipContent side="bottom" sideOffset={8}>
                      {allEntriesViewed ? "Mark All Unviewed" : "Mark All Viewed"}
                    </TooltipContent>
                  </Tooltip>

                  <div role="group" aria-label="Diff layout" className="flex items-center gap-0.5 rounded-md bg-foreground/[0.05] p-0.5">
                    {DIFF_LAYOUT_OPTIONS.map((option) => {
                      const Icon = option.icon;
                      const selected = diffStyle === option.value;

                      return (
                        <Tooltip key={option.value}>
                          <TooltipTrigger
                            render={
                              <button
                                type="button"
                                aria-pressed={selected}
                                aria-label={`${option.label} diff`}
                                onClick={() => setDiffStyle(option.value)}
                                className={cn(
                                  "inline-flex size-6 items-center justify-center rounded-[5px] transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[color:var(--cohere-form-focus)]",
                                  selected
                                    ? "bg-background text-foreground shadow-[0_1px_2px_rgb(0_0_0/0.12)]"
                                    : "text-muted-foreground hover:text-foreground",
                                )}
                              >
                                <Icon className="size-3.5" aria-hidden="true" />
                              </button>
                            }
                          />
                          <TooltipContent side="bottom" sideOffset={8}>{option.label}</TooltipContent>
                        </Tooltip>
                      );
                    })}
                  </div>

                  <DropdownMenu>
                    <DropdownMenuTrigger render={<Button type="button" variant="ghost" size="icon" className="size-7 rounded-md text-muted-foreground hover:text-foreground aria-expanded:bg-foreground/[0.07] aria-expanded:text-foreground" aria-label="Diff view options" />}>
                      <SlidersHorizontal className="size-3.5" aria-hidden="true" />
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" sideOffset={6} className="w-56 rounded-[var(--radius-xl)] p-1 shadow-lg">
                      <DropdownMenuCheckboxItem checked={wordWrap} onCheckedChange={setWordWrap} className="gap-2.5 rounded-md py-1.5 text-[13px]">
                        <TextWrap className="size-4 text-muted-foreground" aria-hidden="true" />
                        Wrap long lines
                      </DropdownMenuCheckboxItem>
                      <DropdownMenuCheckboxItem checked={similarChanges} onCheckedChange={setSimilarChanges} className="gap-2.5 rounded-md py-1.5 text-[13px]">
                        <TextSearch className="size-4 text-muted-foreground" aria-hidden="true" />
                        Highlight word changes
                      </DropdownMenuCheckboxItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </div>
              ) : null}

              <Button type="button" variant="ghost" size="icon" className="size-7 lg:hidden" onClick={() => onOpenChange(false)} aria-label="Close changes panel">
                <X className="size-3.5" aria-hidden="true" />
              </Button>
            </div>
          ) : null}
        </header>

        {renderedActiveTab === "overview" ? (
          <ThreadPanelOverview
            entries={entries}
            loading={showLoadingList}
            pullRequestNumber={pullRequestNumber}
            tools={[...menuGroups.flatMap((group) => group.tabs).filter((tab) => tab.kind !== "overview" && tab.kind !== "diff"), SIDE_THREAD_TAB]}
            onOpenFile={openFileDiff}
            onOpenTab={openPanelTab}
          />
        ) : null}

        <div className={cn("min-h-0 flex-1 flex-col bg-background", renderedActiveTab === "desktop" ? "flex" : "hidden")}>
          {hasOpenedDesktop && open && renderedActiveTab === "desktop" ? (
          <>
            {desktopWebsocketUrl ? (
              <div className="flex h-10 shrink-0 items-center justify-end gap-2 border-b border-border/45 px-3">
                <button
                  type="button"
                  onClick={() => setDesktopFullscreen((value) => !value)}
                  className="inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-xs text-muted-foreground transition-colors hover:bg-foreground/[0.05] hover:text-foreground"
                >
                  {desktopFullscreen ? <Minimize2 className="size-3" aria-hidden="true" /> : <Maximize2 className="size-3" aria-hidden="true" />}
                  {desktopFullscreen ? "Exit fullscreen" : "Fullscreen"}
                </button>
              </div>
            ) : null}

            {desktopError ? (
              <div
                className="mx-4 mt-4 rounded-lg border border-destructive/30 bg-destructive/[0.05] px-3 py-2 text-xs text-destructive/90"
                role="alert"
              >
                {desktopError}
              </div>
            ) : null}

            {!desktopWebsocketUrl ? (
              <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-8">
                <p className="text-[13px] text-muted-foreground">
                  {desktopStatusLoading
                    ? "Checking sandbox…"
                    : desktopRuntimeStatus === "stopped"
                      ? "Sandbox is stopped"
                      : desktopRuntimeStatus === "started"
                        ? "Sandbox is awake"
                        : desktopRuntimeStatus === "archived"
                          ? "Sandbox is archived"
                        : "Sandbox status unknown"}
                </p>
                <button
                  type="button"
                  onClick={openDesktop}
                  disabled={desktop.loading || desktopStatusLoading}
                  className="group inline-flex h-8 items-center gap-1.5 rounded-md border border-border bg-background px-3 text-[13px] font-medium text-foreground/85 transition-colors hover:bg-foreground/[0.04] hover:text-foreground disabled:cursor-wait disabled:opacity-50"
                >
                  {desktop.loading ? (
                    <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                  ) : null}
                  <span>{desktopRuntimeStatus === "started" ? "Open desktop" : "Wake the sandbox"}</span>
                </button>
              </div>
            ) : (
              <div
                className={cn(
                  "relative flex min-h-0 flex-1 flex-col overflow-hidden bg-black",
                  desktopFullscreen && "fixed inset-0 z-[100]",
                )}
              >
                {desktopFullscreen ? (
                  <div className="flex h-10 shrink-0 items-center justify-between border-b border-white/10 bg-black/85 px-3">
                    <div className="flex items-center gap-2 text-xs text-white/65">
                      <Monitor className="size-3.5" aria-hidden="true" />
                      Desktop preview
                    </div>
                    <button
                      type="button"
                      onClick={() => setDesktopFullscreen(false)}
                      className="inline-flex h-7 items-center gap-1.5 rounded-md bg-white/5 px-2 text-xs text-white/75 hover:bg-white/10 hover:text-white"
                    >
                      <Minimize2 className="size-3" aria-hidden="true" />
                      Exit fullscreen
                    </button>
                  </div>
                ) : null}
                <div className="relative min-h-0 flex-1">
                  <DaytonaDesktopView
                    websocketUrl={desktopWebsocketUrl}
                    websocketUrlExpiresAt={desktopWebsocketUrlExpiresAt}
                    connectionRevision={desktopConnectionRevision}
                    loading={desktop.loading && !desktopWebsocketUrl}
                    className="absolute inset-0"
                    onReconnectRequired={(reason, failedRevision) => (
                      loadDesktop(reason === "stream", true, failedRevision)
                    )}
                  />
                </div>
              </div>
            )}
          </>
          ) : null}
        </div>

        {terminalTabs.map((terminalTab) => {
          const isActiveTerminal = renderedActiveTab === "terminal" && activeTabId === terminalTab.id;

          return (
            <div key={terminalTab.id} className={cn("min-h-0 flex-1 overflow-hidden bg-background", isActiveTerminal ? "flex" : "hidden")}>
              <DaytonaTerminalView
                projectId={projectId}
                threadId={threadId}
                active={isActiveTerminal}
              />
            </div>
          );
        })}

        {sideThreadTabs.map((sideThreadTab) => (
          <div
            key={sideThreadTab.id}
            className={cn(
              "min-h-0 flex-1 flex-col overflow-hidden bg-background",
              renderedActiveTab === "side-thread" && activeTabId === sideThreadTab.id ? "flex" : "hidden",
            )}
          >
            <SideThreadView projectId={projectId} threadId={sideThreadTab.threadId} />
          </div>
        ))}

        {renderedActiveTab === "environment" ? <DaytonaEnvironmentView projectId={projectId} /> : null}

        {renderedActiveTab === "pull-request" ? (
          <PullRequestWorkspace
            projectId={projectId}
            currentPullRequestNumber={pullRequestNumber}
            onFixChecks={onFixPullRequestChecks}
            fixChecksDisabled={fixPullRequestChecksDisabled}
            variant="panel"
          />
        ) : renderedActiveTab === "diff" ? (
          showEmpty ? (
          <ThreadDiffEmptyState />
        ) : showLoadingList ? (
          <ThreadDiffLoadingList />
        ) : (
          <ThreadDiffCodeView
            entries={entries}
            threadId={threadId}
            viewedEntryIds={viewedEntryIds}
            deepLink={overviewDeepLink ?? deepLink}
            onViewedChange={setEntryViewed}
            onAddPromptContext={onAddPromptContext}
          />
          )
        ) : null}
        </div>
      </aside>
    );
  }
