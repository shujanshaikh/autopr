import { api } from "@autopr/backend/convex/_generated/api";
import { Button } from "@autopr/ui/components/button";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList, CommandSeparator } from "@autopr/ui/components/command";
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuTrigger } from "@autopr/ui/components/dropdown-menu";
import { Popover, PopoverContent, PopoverTrigger } from "@autopr/ui/components/popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "@autopr/ui/components/tooltip";
import { useMediaQuery } from "@autopr/ui/hooks/use-media-query";
import { cn } from "@autopr/ui/lib/utils";
import { useAction, useMutation, useQuery } from "convex/react";
import { DEFAULT_THREAD_TITLE } from "@autopr/backend/convex/lib/threadWorktree";
import { CheckCheck, Columns2, GitBranch, GitPullRequest, Globe, KeyRound, List, Maximize2, Minimize2, Monitor, PanelRight, Plus, RefreshCw, Rows3, SlidersHorizontal, Split, Terminal, TextSearch, TextWrap, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";

import { usePierreDiffPreferences, type PierreDiffStyle } from "#/components/ai-elements/pierre-diff-view";
import { PullRequestWorkspace } from "#/components/pull-request/pull-request-workspace";
import { useViewedSet } from "#/lib/use-viewed-set";
import { SandboxEnvironmentView } from "./sandbox-environment-view";
import { SandboxStreamTab, type SandboxRuntimeStatus } from "./sandbox-stream-tab";
import { SandboxTerminalView } from "./sandbox-terminal-view";
import { SideThreadView } from "./side-thread-view";
import { ThreadDiffCodeView } from "./thread-diff-code-view";
import { DiffTotals, ThreadDiffEmptyState, ThreadDiffErrorState, ThreadDiffLoadingList, ThreadPanelOverview } from "./thread-diff-panel-states";
import { threadDiffScopeLabel, ThreadDiffRefreshButton, ThreadDiffScopeMenu } from "./thread-diff-scope-menu";
import type { DiffPromptContext, ThreadDiffDeepLink } from "#/lib/thread-diff";
import type { ThreadDiffState } from "#/lib/thread-git-status-query";
import type { ThreadDiffEntry, ThreadDiffScope } from "@autopr/shared/thread-diff";

export type ThreadPullRequestLink = { number: number; requestId: number };

export type ThreadDiffPanelProps = {
  entries: ThreadDiffEntry[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  diff: ThreadDiffState;
  diffScope: ThreadDiffScope;
  onDiffScopeChange: (scope: ThreadDiffScope) => void;
  projectId: string;
  threadId: string;
  pullRequestNumber?: number;
  maximized?: boolean;
  onMaximizedChange?: (maximized: boolean) => void;
  onAddPromptContext?: (context: DiffPromptContext) => void;
  onFixPullRequestChecks?: (pullRequestNumber: number, checkNames: string[]) => void;
  fixPullRequestChecksDisabled?: boolean;
  deepLink?: ThreadDiffDeepLink;
  pullRequestLink?: ThreadPullRequestLink;
};

const MIN_PANEL_WIDTH = 380;
const DOCKED_MAIN_MIN_WIDTH = 420;
const DEFAULT_PANEL_WIDTH = 640;

export type ThreadDiffPanelTabKind = "overview" | "diff" | "pull-request" | "desktop" | "browser" | "terminal" | "environment" | "side-thread";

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
};

const PANEL_TAB_KINDS: ThreadPanelTabDefinition[] = [
  { kind: "overview", label: "Overview", menuLabel: "Overview", icon: List, description: "Summary of this thread" },
  { kind: "diff", label: "Diffs", menuLabel: "Diffs", icon: GitBranch, description: "Review changes in this thread" },
  { kind: "pull-request", label: "Pull requests", menuLabel: "Pull requests", icon: GitPullRequest, description: "Browse repository pull requests" },
  { kind: "desktop", label: "Desktop", menuLabel: "Desktop", icon: Monitor, description: "View the sandbox desktop" },
  { kind: "browser", label: "Browser", menuLabel: "Browser", icon: Globe, description: "Use Chrome in the sandbox" },
  { kind: "terminal", label: "Terminal", menuLabel: "New terminal", icon: Terminal, description: "Run commands in the sandbox" },
  { kind: "environment", label: "Environment", menuLabel: "Environment", icon: KeyRound, description: "Manage variables and secrets" },
];

const SIDE_THREAD_TAB: ThreadPanelTabDefinition = {
  kind: "side-thread",
  label: "New side thread",
  menuLabel: "New side thread",
  icon: Split,
  description: "Explore without adding to this chat",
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
  diff,
  diffScope,
  onDiffScopeChange,
  projectId,
  threadId,
  pullRequestNumber,
  maximized = false,
  onMaximizedChange,
  onAddPromptContext,
  onFixPullRequestChecks,
  fixPullRequestChecksDisabled,
  deepLink,
  pullRequestLink,
}: ThreadDiffPanelProps) {
  const [panelWidth, setPanelWidth] = useState(() => getMaxPanelWidth());
  const [isResizingPanel, setIsResizingPanel] = useState(false);
  const [viewedEntryIds, setViewedEntryIds] = useViewedSet(`autopr.viewed-diffs.v1:${threadId}`);
  const [visibleTabs, setVisibleTabs] = useState<ThreadDiffPanelVisibleTab[]>(() => [OVERVIEW_TAB, DIFF_TAB]);
  const [activeTabId, setActiveTabId] = useState(DIFF_TAB.id);
  const [handledDeepLink, setHandledDeepLink] = useState(deepLink);
  const [handledPullRequestLink, setHandledPullRequestLink] = useState(pullRequestLink);
  const [linkedPullRequest, setLinkedPullRequest] = useState(pullRequestLink);
  const [overviewDeepLink, setOverviewDeepLink] = useState<ThreadDiffDeepLink>();
  const [sandboxStatusLoading, setSandboxStatusLoading] = useState(false);
  const [sandboxRuntimeStatus, setSandboxRuntimeStatus] = useState<SandboxRuntimeStatus>();
  const [sandboxStatusError, setSandboxStatusError] = useState<string | undefined>();
  const [surfaceMenuOpen, setSurfaceMenuOpen] = useState(false);
  const { diffStyle, similarChanges, wordWrap, autoRefresh, setDiffStyle, setSimilarChanges, setWordWrap, setAutoRefresh } = usePierreDiffPreferences();
  const mobileDiffOnly = useMediaQuery("(max-width: 1023px)");
  const panelRef = useRef<HTMLElement | null>(null);
  const panelWidthRef = useRef(panelWidth);
  const resizeCleanupRef = useRef<(() => void) | undefined>(undefined);
  const panelResizeObserverRef = useRef<ResizeObserver | undefined>(undefined);
  const surfaceTabs = PANEL_TAB_KINDS.filter((item) => item.kind !== "terminal");
  const sideThreads = useQuery(api.threads.listSideThreads, { parentThreadId: threadId });
  const createSideThread = useMutation(api.threads.createSideThread);
  const getSandboxRuntimeStatus = useAction(api.projectActions.getSandboxRuntimeStatus);

  if (deepLink !== handledDeepLink) {
    setHandledDeepLink(deepLink);
    setOverviewDeepLink(undefined);
    setVisibleTabs((current) => current.some((tab) => tab.kind === "diff")
      ? current
      : [...current, DIFF_TAB]);
    setActiveTabId(DIFF_TAB.id);
  }

  if (pullRequestLink !== handledPullRequestLink) {
    setHandledPullRequestLink(pullRequestLink);
    setLinkedPullRequest(pullRequestLink);
    if (pullRequestLink) {
      setVisibleTabs((current) => current.some((tab) => tab.kind === "pull-request")
        ? current
        : [...current, { id: "pull-request", kind: "pull-request" }]);
      setActiveTabId("pull-request");
    }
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

  const diffTurns = diff.diff?.turns ?? [];
  const showLoadingList = diff.pending && entries.length === 0;
  const showError = Boolean(diff.error) && !showLoadingList && entries.length === 0;
  const showEmpty = !showLoadingList && !showError && entries.length === 0;
  const panelMaximized = open && maximized;

  const refreshSandboxStatus = useCallback(async () => {
    setSandboxStatusLoading(true);
    setSandboxStatusError(undefined);

    try {
      const status = await getSandboxRuntimeStatus({ projectId, threadId });
      setSandboxRuntimeStatus(status.status);
    } catch (error) {
      setSandboxRuntimeStatus("unknown");
      setSandboxStatusError(error instanceof Error ? error.message : "Could not read the VM state.");
    } finally {
      setSandboxStatusLoading(false);
    }
  }, [getSandboxRuntimeStatus, projectId, threadId]);

  const ensureSandboxStatus = useCallback(() => {
    if (!sandboxRuntimeStatus && !sandboxStatusLoading) void refreshSandboxStatus();
  }, [refreshSandboxStatus, sandboxRuntimeStatus, sandboxStatusLoading]);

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

      if (kind === "desktop" || kind === "browser") ensureSandboxStatus();
    },
    [ensureSandboxStatus, startSideThread],
  );

  const selectPanelTab = useCallback(
    (tab: ThreadDiffPanelVisibleTab) => {
      setActiveTabId(tab.id);

      if (tab.kind === "desktop" || tab.kind === "browser") ensureSandboxStatus();
    },
    [ensureSandboxStatus],
  );

  const openFileDiff = useCallback((entry: ThreadDiffEntry) => {
    setOverviewDeepLink({ entryId: entry.id, file: entry.file, requestId: Date.now() });
    openPanelTab("diff");
  }, [openPanelTab]);

  const removePanelTab = useCallback(
    (tabId: string) => {
      if (tabId === "pull-request") setLinkedPullRequest(undefined);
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

  const chooseSurface = useCallback((run: () => void) => {
    setSurfaceMenuOpen(false);
    run();
  }, []);

  const openTabIds = new Set(visibleTabs.map((tab) => tab.id));
  const streamTabs = visibleTabs.flatMap((tab) => (tab.kind === "desktop" || tab.kind === "browser" ? [{ id: tab.id, surface: tab.kind }] : []));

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

            <Popover
              open={surfaceMenuOpen}
              onOpenChange={(nextOpen) => {
                setSurfaceMenuOpen(nextOpen);
                if (nextOpen) void refreshSandboxStatus();
              }}
            >
              <PopoverTrigger render={<Button type="button" variant="ghost" size="icon" className="size-7 shrink-0 rounded-md text-muted-foreground hover:text-foreground aria-expanded:bg-foreground/[0.07] aria-expanded:text-foreground" aria-label="Add workspace surface" />}>
                <Plus className="size-4" aria-hidden="true" />
              </PopoverTrigger>
              <PopoverContent side="bottom" align="start" sideOffset={6} className="w-72 overflow-hidden rounded-[var(--radius-xl)] p-0">
                <Command loop className="rounded-none bg-transparent **:data-[slot=input-group]:bg-transparent! **:data-[slot=input-group]:ring-0!">
                  <CommandInput placeholder="Search" aria-label="Search workspace surfaces" className="h-10 text-[13px]" />
                  <CommandList className="max-h-[min(70vh,26rem)] p-1">
                    <CommandEmpty className="px-3 py-6 text-center text-[13px] text-muted-foreground">No matches.</CommandEmpty>
                    <CommandGroup>
                      {surfaceTabs.map((tab) => {
                        const Icon = tab.icon;
                        return (
                          <SurfaceMenuItem
                            key={tab.kind}
                            value={tab.kind}
                            label={tab.menuLabel}
                            checked={openTabIds.has(tab.kind)}
                            onSelect={() => chooseSurface(() => openPanelTab(tab.kind))}
                            icon={<Icon className="size-4 text-muted-foreground" aria-hidden="true" />}
                          >
                            {tab.kind === "diff" && entries.length > 0 ? (
                              <DiffTotals additions={totals.additions} deletions={totals.deletions} />
                            ) : null}
                          </SurfaceMenuItem>
                        );
                      })}
                    </CommandGroup>
                    <CommandSeparator className="my-1 bg-foreground/10" />
                    <CommandGroup>
                      <SurfaceMenuItem
                        value="new-side-thread"
                        label={SIDE_THREAD_TAB.menuLabel}
                        onSelect={() => chooseSurface(startSideThread)}
                        icon={<Plus className="size-4 text-muted-foreground" aria-hidden="true" />}
                      />
                      {sideThreads?.filter((sideThread) => sideThread.hasMessages).map((sideThread) => (
                        <SurfaceMenuItem
                          key={sideThread.threadId}
                          value={`side-thread:${sideThread.threadId}`}
                          label={sideThreadLabel(sideThread.title)}
                          checked={openTabIds.has(`side-thread:${sideThread.threadId}`)}
                          onSelect={() => chooseSurface(() => openSideThread(sideThread.threadId))}
                          icon={<Split className="size-4 text-muted-foreground" aria-hidden="true" />}
                        />
                      ))}
                    </CommandGroup>
                    <CommandSeparator className="my-1 bg-foreground/10" />
                    <CommandGroup
                      heading={(
                        <span className="flex items-center justify-between gap-2">
                          <span>Terminals</span>
                          <SandboxStatusLabel status={sandboxRuntimeStatus} loading={sandboxStatusLoading} />
                        </span>
                      )}
                    >
                      <SurfaceMenuItem
                        value="new-terminal"
                        label="New terminal"
                        onSelect={() => chooseSurface(() => openPanelTab("terminal"))}
                        icon={<Plus className="size-4 text-muted-foreground" aria-hidden="true" />}
                      />
                    </CommandGroup>
                  </CommandList>
                </Command>
              </PopoverContent>
            </Popover>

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
            <div className="flex h-10 items-center gap-1.5 border-b border-border/70 pl-1.5 pr-2">
              <ThreadDiffScopeMenu
                scope={diffScope}
                turns={diffTurns}
                commits={diff.diff?.commits ?? []}
                onScopeChange={onDiffScopeChange}
              />
              <p className="flex min-w-0 flex-1 items-center gap-2 text-[13px]">
                {entries.length > 0 ? (
                  <>
                    <span className="truncate text-muted-foreground">
                      {totals.files} {totals.files === 1 ? "file" : "files"}
                    </span>
                    <DiffTotals additions={totals.additions} deletions={totals.deletions} />
                  </>
                ) : showLoadingList ? (
                  <span className="truncate text-muted-foreground">Reading changes…</span>
                ) : null}
              </p>

              <div className="flex shrink-0 items-center gap-1">
                <ThreadDiffRefreshButton
                  refreshing={diff.refreshing || showLoadingList}
                  outdated={diff.outdated}
                  autoRefresh={autoRefresh}
                  onRefresh={diff.refresh}
                />

                {entries.length > 0 ? (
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
                ) : null}

                {entries.length > 0 ? (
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
                ) : null}

                <DropdownMenu>
                  <DropdownMenuTrigger render={<Button type="button" variant="ghost" size="icon" className="size-7 rounded-md text-muted-foreground hover:text-foreground aria-expanded:bg-foreground/[0.07] aria-expanded:text-foreground" aria-label="Diff view options" />}>
                    <SlidersHorizontal className="size-3.5" aria-hidden="true" />
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" sideOffset={6} className="w-56 rounded-[var(--radius-xl)] p-1 shadow-lg">
                    <DropdownMenuCheckboxItem checked={autoRefresh} onCheckedChange={setAutoRefresh} className="gap-2.5 rounded-md py-1.5 text-[13px]">
                      <RefreshCw className="size-4 text-muted-foreground" aria-hidden="true" />
                      Auto-refresh
                    </DropdownMenuCheckboxItem>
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
            tools={[...PANEL_TAB_KINDS.filter((tab) => tab.kind !== "overview" && tab.kind !== "diff"), SIDE_THREAD_TAB]}
            onOpenFile={openFileDiff}
            onOpenTab={openPanelTab}
          />
        ) : null}

        {streamTabs.map((streamTab) => {
          const active = open && renderedActiveTab === streamTab.surface;
          return (
            <div key={streamTab.id} className={cn("min-h-0 flex-1 flex-col bg-background", active ? "flex" : "hidden")}>
              <SandboxStreamTab
                projectId={projectId}
                threadId={threadId}
                surface={streamTab.surface}
                active={active}
                runtimeStatus={sandboxRuntimeStatus}
                statusLoading={sandboxStatusLoading}
                statusError={sandboxStatusError}
                onRefreshStatus={refreshSandboxStatus}
              />
            </div>
          );
        })}

        {terminalTabs.map((terminalTab) => {
          const isActiveTerminal = renderedActiveTab === "terminal" && activeTabId === terminalTab.id;

          return (
            <div key={terminalTab.id} className={cn("min-h-0 flex-1 overflow-hidden bg-background", isActiveTerminal ? "flex" : "hidden")}>
              <SandboxTerminalView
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

        {renderedActiveTab === "environment" ? <SandboxEnvironmentView projectId={projectId} threadId={threadId} /> : null}

        {renderedActiveTab === "pull-request" ? (
          <PullRequestWorkspace
            key={linkedPullRequest?.requestId ?? "pull-requests"}
            openPullRequestNumber={linkedPullRequest?.number}
            projectId={projectId}
            currentPullRequestNumber={pullRequestNumber}
            onFixChecks={onFixPullRequestChecks}
            fixChecksDisabled={fixPullRequestChecksDisabled}
            variant="panel"
          />
        ) : renderedActiveTab === "diff" ? (
          showError ? (
          <ThreadDiffErrorState message={diff.error?.message} onRetry={diff.refresh} />
        ) : showEmpty ? (
          <ThreadDiffEmptyState scopeLabel={threadDiffScopeLabel(diffScope, diffTurns)} branch={diffScope.kind === "branch"} noTurns={diffScope.kind === "turn" && diffTurns.length === 0 && diff.diff !== undefined} />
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

function SurfaceMenuItem({
  value,
  label,
  icon,
  checked = false,
  onSelect,
  children,
}: {
  value: string;
  label: string;
  icon: ReactNode;
  checked?: boolean;
  onSelect: () => void;
  children?: ReactNode;
}) {
  return (
    <CommandItem
      value={value}
      keywords={[label]}
      data-checked={checked}
      onSelect={onSelect}
      className="h-8 gap-2.5 rounded-md px-2 py-0 text-[13px]"
    >
      {icon}
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {children}
    </CommandItem>
  );
}

function SandboxStatusLabel({ status, loading }: { status?: SandboxRuntimeStatus; loading: boolean }) {
  if (loading && !status) return null;
  if (status !== "started" && status !== "stopped") return null;
  const awake = status === "started";
  return (
    <span className="inline-flex items-center gap-1.5 text-[11px] font-normal text-muted-foreground">
      <span className={cn("size-1.5 rounded-full", awake ? "bg-[color:var(--cohere-deep-green)] dark:bg-[color:var(--cohere-pale-green)]" : "bg-muted-foreground/50")} aria-hidden="true" />
      {awake ? "Awake" : "Asleep"}
    </span>
  );
}
