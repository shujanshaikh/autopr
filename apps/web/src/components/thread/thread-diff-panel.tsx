import { api } from "@autopr/backend/convex/_generated/api";
import { useMediaQuery } from "@autopr/ui/hooks/use-media-query";
import { cn } from "@autopr/ui/lib/utils";
import { useAction, useMutation, useQuery } from "convex/react";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from "react";

import { usePierreDiffPreferences } from "#/components/ai-elements/pierre-diff-view";
import { useViewedSet } from "#/lib/use-viewed-set";
import { SandboxStreamTab, type SandboxRuntimeStatus } from "./sandbox-stream-tab";
import { SideThreadView } from "./side-thread-view";
import { SubagentView } from "./subagent-view";
import { ThreadDiffEmptyState, ThreadDiffErrorState, ThreadDiffLoadingList, ThreadPanelOverview } from "./thread-diff-panel-states";
import {
  createTerminalTab,
  DIFF_TAB,
  OVERVIEW_TAB,
  PANEL_TAB_KINDS,
  PanelTabStrip,
  PanelWindowActions,
  SIDE_THREAD_TAB,
  subagentTabId,
  SurfaceMenu,
  type ThreadDiffPanelTabKind,
  type ThreadDiffPanelVisibleTab,
} from "./thread-diff-panel-tabs";
import { threadDiffScopeLabel } from "./thread-diff-scope-menu";
import { ThreadDiffToolbar } from "./thread-diff-toolbar";
import type { ComposerInsert } from "#/lib/composer-quote";
import { useThreadSubagents, type ThreadSubagentLink } from "./thread-subagents";
import type { DiffPromptContext, ThreadDiffDeepLink } from "#/lib/thread-diff";
import type { ThreadDiffState } from "#/lib/thread-git-status-query";
import type { ThreadDiffEntry, ThreadDiffScope } from "@autopr/shared/thread-diff";

const loadCodeView = () => import("./thread-diff-code-view");
const ThreadDiffCodeView = lazy(() => loadCodeView().then((module) => ({ default: module.ThreadDiffCodeView })));
const PullRequestWorkspace = lazy(() =>
  import("#/components/pull-request/pull-request-workspace").then((module) => ({ default: module.PullRequestWorkspace })),
);
const SandboxEnvironmentView = lazy(() =>
  import("./sandbox-environment-view").then((module) => ({ default: module.SandboxEnvironmentView })),
);
const SandboxTerminalView = lazy(() =>
  import("./sandbox-terminal-view").then((module) => ({ default: module.SandboxTerminalView })),
);
const ThreadFilesView = lazy(() =>
  import("./thread-files-view").then((module) => ({ default: module.ThreadFilesView })),
);

export type { ThreadDiffPanelTabKind, ThreadPanelTabDefinition } from "./thread-diff-panel-tabs";

export type ThreadSideThreadLink = { threadId: string; draft?: ComposerInsert };

export type ThreadPullRequestLink = { number: number; requestId: number };

export type ThreadDiffPanelProps = {
  entries: ThreadDiffEntry[];
  open: boolean;
  agentRunning: boolean;
  onOpenChange: (open: boolean) => void;
  diff: ThreadDiffState;
  diffScope: ThreadDiffScope;
  onDiffScopeChange: (scope: ThreadDiffScope) => void;
  workspaceChangeKey: string;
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
  sideThreadLink?: ThreadSideThreadLink;
  subagentLink?: ThreadSubagentLink;
};

const MIN_PANEL_WIDTH = 380;
const DOCKED_MAIN_MIN_WIDTH = 420;
const DEFAULT_PANEL_WIDTH = 640;

function getMaxPanelWidth(panelElement?: HTMLElement | null) {
  if (typeof window === "undefined") return DEFAULT_PANEL_WIDTH;
  const containerWidth = panelElement?.parentElement?.getBoundingClientRect().width ?? window.innerWidth;

  return Math.max(
    MIN_PANEL_WIDTH,
    Math.floor(containerWidth - DOCKED_MAIN_MIN_WIDTH),
  );
}

function ThreadDiffPanelResizeHandle({ resizing, panelMaximized, onPointerDown }: { resizing: boolean; panelMaximized: boolean; onPointerDown: (event: ReactPointerEvent<HTMLButtonElement>) => void }) {
  return (
    <button
      type="button"
      aria-label="Resize changes panel"
      className={cn(
        "group/resize absolute inset-y-0 left-0 z-20 hidden w-1.5 cursor-col-resize touch-none focus-visible:outline-none lg:block",
        panelMaximized && "lg:hidden",
      )}
      onPointerDown={onPointerDown}
    >
      <span
        aria-hidden="true"
        className={cn(
          "absolute inset-y-0 left-0 w-px transition-colors group-hover/resize:bg-[color:var(--project-selected-strong)] group-focus-visible/resize:bg-[color:var(--project-selected-strong)]",
          resizing && "bg-[color:var(--project-selected-strong)]",
        )}
      />
    </button>
  );
}

function diffTotals(entries: ThreadDiffEntry[]) {
  let additions = 0;
  let deletions = 0;
  for (const entry of entries) {
    additions += entry.additions;
    deletions += entry.deletions;
  }
  return { additions, deletions, files: new Set(entries.map((entry) => entry.file)).size };
}

function diffListState(diff: ThreadDiffState, entries: ThreadDiffEntry[]) {
  const showLoadingList = diff.pending && entries.length === 0;
  const showError = Boolean(diff.error) && !showLoadingList && entries.length === 0;
  const showEmpty = !showLoadingList && !showError && entries.length === 0;
  return { showLoadingList, showError, showEmpty };
}

function panelClassName(isResizingPanel: boolean, panelMaximized: boolean, open: boolean) {
  return cn(
    "relative h-full max-h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background lg:z-auto lg:shrink-0 lg:flex-none lg:flex-row lg:border-l lg:border-border/70 lg:transition-[width] lg:duration-300 lg:ease-[cubic-bezier(0.22,1,0.36,1)] lg:will-change-[width] motion-reduce:transition-none",
    isResizingPanel && "transition-none",
    panelMaximized
      ? "w-full lg:w-full"
      : "w-full lg:w-[var(--thread-diff-width)] lg:shrink-0",
    open ? "flex" : "hidden",
  );
}

function sideThreadTab(threadId: string, draft?: ComposerInsert): ThreadDiffPanelVisibleTab {
  return { id: `side-thread:${threadId}`, kind: "side-thread", threadId, draft };
}

function subagentTab(subagent: ThreadSubagentLink): ThreadDiffPanelVisibleTab {
  return { id: subagentTabId(subagent.threadId), kind: "subagent", subagent };
}

function usePanelTabs(
  deepLink: ThreadDiffDeepLink | undefined,
  pullRequestLink: ThreadPullRequestLink | undefined,
  sideThreadLink: ThreadSideThreadLink | undefined,
  subagentLink: ThreadSubagentLink | undefined,
) {
  const [visibleTabs, setVisibleTabs] = useState<ThreadDiffPanelVisibleTab[]>(() => [OVERVIEW_TAB, DIFF_TAB]);
  const [activeTabId, setActiveTabId] = useState(DIFF_TAB.id);
  const [handledDeepLink, setHandledDeepLink] = useState(deepLink);
  const [handledPullRequestLink, setHandledPullRequestLink] = useState<ThreadPullRequestLink>();
  const [handledSideThreadLink, setHandledSideThreadLink] = useState<ThreadSideThreadLink>();
  const [handledSubagentLink, setHandledSubagentLink] = useState<ThreadSubagentLink>();
  const [linkedPullRequest, setLinkedPullRequest] = useState(pullRequestLink);
  const [overviewDeepLink, setOverviewDeepLink] = useState<ThreadDiffDeepLink>();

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

  if (sideThreadLink !== handledSideThreadLink) {
    setHandledSideThreadLink(sideThreadLink);
    if (sideThreadLink) {
      const tab = sideThreadTab(sideThreadLink.threadId, sideThreadLink.draft);
      setVisibleTabs((current) => (current.some(({ id }) => id === tab.id)
        ? current.map((existing) => (existing.id === tab.id && tab.draft ? tab : existing))
        : [...current, tab]));
      setActiveTabId(tab.id);
    }
  }

  if (subagentLink !== handledSubagentLink) {
    setHandledSubagentLink(subagentLink);
    if (subagentLink) {
      const tab = subagentTab(subagentLink);
      setVisibleTabs((current) => (current.some(({ id }) => id === tab.id)
        ? current.map((open) => (open.id === tab.id ? tab : open))
        : [...current, tab]));
      setActiveTabId(tab.id);
    }
  }

  const activeTab = visibleTabs.find((tab) => tab.id === activeTabId)?.kind ?? visibleTabs[0]?.kind;

  useEffect(() => {
    if (!visibleTabs.some((tab) => tab.id === activeTabId)) {
      setActiveTabId(visibleTabs[0]?.id ?? "");
    }
  }, [activeTabId, visibleTabs]);

  return {
    visibleTabs,
    setVisibleTabs,
    activeTabId,
    setActiveTabId,
    activeTab,
    linkedPullRequest,
    setLinkedPullRequest,
    overviewDeepLink,
    setOverviewDeepLink,
  };
}

function useSandboxRuntimeStatus(projectId: string, threadId: string) {
  const [sandboxStatusLoading, setSandboxStatusLoading] = useState(false);
  const [sandboxRuntimeStatus, setSandboxRuntimeStatus] = useState<SandboxRuntimeStatus>();
  const [sandboxStatusError, setSandboxStatusError] = useState<string | undefined>();
  const getSandboxRuntimeStatus = useAction(api.projectActions.getSandboxRuntimeStatus);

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

  return { sandboxStatusLoading, sandboxRuntimeStatus, sandboxStatusError, refreshSandboxStatus, ensureSandboxStatus };
}

type ThreadDiffTabBodyProps = {
  listState: ReturnType<typeof diffListState>;
  diff: ThreadDiffState;
  diffScope: ThreadDiffScope;
  entries: ThreadDiffEntry[];
  threadId: string;
  viewedEntryIds: Set<string>;
  deepLink?: ThreadDiffDeepLink;
  onViewedChange: (entryId: string, viewed: boolean) => void;
  onAddPromptContext?: (context: DiffPromptContext) => void;
};

function PanelLoading({ children }: { children: string }) {
  return <div role="status" className="grid flex-1 place-items-center text-xs text-muted-foreground">{children}</div>;
}

function ThreadDiffTabBody({ listState, diff, diffScope, entries, threadId, viewedEntryIds, deepLink, onViewedChange, onAddPromptContext }: ThreadDiffTabBodyProps) {
  const diffTurns = diff.diff?.turns ?? [];
  if (listState.showError) return <ThreadDiffErrorState message={diff.error?.message} onRetry={diff.refresh} />;
  if (listState.showEmpty) {
    return <ThreadDiffEmptyState scopeLabel={threadDiffScopeLabel(diffScope, diffTurns)} branch={diffScope.kind === "branch"} noTurns={diffScope.kind === "turn" && diffTurns.length === 0 && diff.diff !== undefined} />;
  }
  if (listState.showLoadingList) return <ThreadDiffLoadingList />;
  return (
    <Suspense fallback={<ThreadDiffLoadingList />}>
      <ThreadDiffCodeView
        entries={entries}
        threadId={threadId}
        viewedEntryIds={viewedEntryIds}
        deepLink={deepLink}
        onViewedChange={onViewedChange}
        onAddPromptContext={onAddPromptContext}
      />
    </Suspense>
  );
}

export function ThreadDiffPanel({
  entries,
  open,
  agentRunning,
  onOpenChange,
  diff,
  diffScope,
  onDiffScopeChange,
  workspaceChangeKey,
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
  sideThreadLink,
  subagentLink,
}: ThreadDiffPanelProps) {
  const [panelWidth, setPanelWidth] = useState(() => getMaxPanelWidth());
  const [isResizingPanel, setIsResizingPanel] = useState(false);
  const [viewedEntryIds, setViewedEntryIds] = useViewedSet(`autopr.viewed-diffs.v1:${threadId}`);
  const {
    visibleTabs,
    setVisibleTabs,
    activeTabId,
    setActiveTabId,
    activeTab,
    linkedPullRequest,
    setLinkedPullRequest,
    overviewDeepLink,
    setOverviewDeepLink,
  } = usePanelTabs(deepLink, pullRequestLink, sideThreadLink, subagentLink);
  const { sandboxStatusLoading, sandboxRuntimeStatus, sandboxStatusError, refreshSandboxStatus, ensureSandboxStatus } = useSandboxRuntimeStatus(projectId, threadId);
  const [surfaceMenuOpen, setSurfaceMenuOpen] = useState(false);
  const diffPreferences = usePierreDiffPreferences();
  const mobileDiffOnly = useMediaQuery("(max-width: 1023px)");
  const panelRef = useRef<HTMLElement | null>(null);
  const panelWidthRef = useRef(panelWidth);
  const resizeCleanupRef = useRef<(() => void) | undefined>(undefined);
  const sideThreads = useQuery(api.threads.listSideThreads, { parentThreadId: threadId });
  const createSideThread = useMutation(api.threads.createSideThread);
  const subagents = useThreadSubagents(threadId, open);

  const setEntryViewed = useCallback((entryId: string, viewed: boolean) => {
    setViewedEntryIds((current) => {
      const next = new Set(current);
      if (viewed) next.add(entryId);
      else next.delete(entryId);
      return next;
    });
  }, [setViewedEntryIds]);

  const terminalTabs = useMemo(() => visibleTabs.filter((tab) => tab.kind === "terminal"), [visibleTabs]);
  const sideThreadTabs = useMemo(() => visibleTabs.flatMap((tab) => (
    tab.kind === "side-thread" && tab.threadId ? [{ id: tab.id, threadId: tab.threadId, draft: tab.draft }] : []
  )), [visibleTabs]);
  const subagentTabs = useMemo(() => visibleTabs.flatMap((tab) => (
    tab.kind === "subagent" && tab.subagent ? [{ id: tab.id, subagent: tab.subagent }] : []
  )), [visibleTabs]);

  useEffect(() => {
    panelWidthRef.current = panelWidth;
  }, [panelWidth]);

  const setPanelElement = useCallback((panel: HTMLElement) => {
    panelRef.current = panel;
    const container = panel.parentElement;
    const resizeObserver = container && typeof ResizeObserver !== "undefined"
      ? new ResizeObserver(() => {
          const nextWidth = Math.min(panelWidthRef.current, getMaxPanelWidth(panel));
          panelWidthRef.current = nextWidth;
          panel.style.setProperty("--thread-diff-width", `min(${nextWidth}px, calc(100% - ${DOCKED_MAIN_MIN_WIDTH}px))`);
          setPanelWidth(nextWidth);
        })
      : undefined;
    if (container) resizeObserver?.observe(container);

    return () => {
      resizeObserver?.disconnect();
      panelRef.current = null;
    };
  }, []);

  const totals = useMemo(() => diffTotals(entries), [entries]);
  const allEntriesViewed = entries.length > 0 && entries.every((entry) => viewedEntryIds.has(entry.id));
  const renderedActiveTab = mobileDiffOnly ? "diff" : activeTab;

  useEffect(() => {
    if (open && renderedActiveTab === "diff") loadCodeView().catch(() => undefined);
  }, [open, renderedActiveTab]);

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
    },
    [],
  );

  const listState = diffListState(diff, entries);
  const panelMaximized = open && maximized;

  const openSideThread = useCallback((sideThreadId: string) => {
    const tab = sideThreadTab(sideThreadId);
    setVisibleTabs((current) => (current.some(({ id }) => id === tab.id) ? current : [...current, tab]));
    setActiveTabId(tab.id);
  }, [setActiveTabId, setVisibleTabs]);

  const openSubagent = useCallback((subagent: ThreadSubagentLink) => {
    const tab = subagentTab(subagent);
    setVisibleTabs((current) => (current.some(({ id }) => id === tab.id) ? current : [...current, tab]));
    setActiveTabId(tab.id);
  }, [setActiveTabId, setVisibleTabs]);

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
    [ensureSandboxStatus, setActiveTabId, setVisibleTabs, startSideThread],
  );

  const selectPanelTab = useCallback(
    (tab: ThreadDiffPanelVisibleTab) => {
      setActiveTabId(tab.id);

      if (tab.kind === "desktop" || tab.kind === "browser") ensureSandboxStatus();
    },
    [ensureSandboxStatus, setActiveTabId],
  );

  const openFileDiff = useCallback((entry: ThreadDiffEntry) => {
    setOverviewDeepLink({ entryId: entry.id, file: entry.file, requestId: Date.now() });
    openPanelTab("diff");
  }, [openPanelTab, setOverviewDeepLink]);

  const removePanelTab = useCallback(
    (tabId: string) => {
      if (tabId === "pull-request") setLinkedPullRequest(undefined);
      const removedIndex = visibleTabs.findIndex((tab) => tab.id === tabId);
      const next = visibleTabs.filter((tab) => tab.id !== tabId);
      setVisibleTabs(next);
      if (activeTabId === tabId) {
        setActiveTabId(next[Math.max(0, removedIndex - 1)]?.id ?? next[0]?.id ?? "");
      }
    },
    [activeTabId, setActiveTabId, setLinkedPullRequest, setVisibleTabs, visibleTabs],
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
      className={panelClassName(isResizingPanel, panelMaximized, open)}
      style={{ "--thread-diff-width": `min(${panelWidth}px, calc(100% - ${DOCKED_MAIN_MIN_WIDTH}px))` } as CSSProperties & Record<"--thread-diff-width", string>}
    >
        <ThreadDiffPanelResizeHandle resizing={isResizingPanel} panelMaximized={panelMaximized} onPointerDown={startResize} />

        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <header className="relative hidden shrink-0 flex-col bg-background lg:flex">
          <div className="flex h-11 items-center gap-1 border-b border-border/70 px-2">
            <PanelTabStrip
              visibleTabs={visibleTabs}
              activeTabId={activeTabId}
              sideThreads={sideThreads}
              pullRequestNumber={pullRequestNumber}
              onSelect={selectPanelTab}
              onRemove={removePanelTab}
            />

            <SurfaceMenu
              open={surfaceMenuOpen}
              onOpenChange={(nextOpen) => {
                setSurfaceMenuOpen(nextOpen);
                if (nextOpen) void refreshSandboxStatus();
              }}
              openTabIds={openTabIds}
              hasEntries={entries.length > 0}
              totals={totals}
              sideThreads={sideThreads}
              subagents={subagents}
              sandboxRuntimeStatus={sandboxRuntimeStatus}
              sandboxStatusLoading={sandboxStatusLoading}
              onChoose={chooseSurface}
              onOpenTab={openPanelTab}
              onStartSideThread={startSideThread}
              onOpenSideThread={openSideThread}
              onOpenSubagent={openSubagent}
            />

            <PanelWindowActions panelMaximized={panelMaximized} onMaximizedChange={onMaximizedChange} onClose={() => onOpenChange(false)} />
          </div>

          {renderedActiveTab === "diff" ? (
            <ThreadDiffToolbar
              diff={diff}
              diffScope={diffScope}
              onDiffScopeChange={onDiffScopeChange}
              entries={entries}
              totals={totals}
              loading={listState.showLoadingList}
              allEntriesViewed={allEntriesViewed}
              onViewedEntryIdsChange={setViewedEntryIds}
              preferences={diffPreferences}
              onClose={() => onOpenChange(false)}
            />
          ) : null}
        </header>

        {renderedActiveTab === "overview" ? (
          <ThreadPanelOverview
            entries={entries}
            loading={listState.showLoadingList}
            pullRequestNumber={pullRequestNumber}
            tools={[...PANEL_TAB_KINDS.filter((tab) => tab.kind !== "overview" && tab.kind !== "diff"), SIDE_THREAD_TAB]}
            subagents={subagents}
            onOpenFile={openFileDiff}
            onOpenTab={openPanelTab}
            onOpenSubagent={openSubagent}
          />
        ) : null}

        {openTabIds.has("files") ? (
          <div className={cn("min-h-0 flex-1 flex-col overflow-hidden bg-background", renderedActiveTab === "files" ? "flex" : "hidden")}>
            <Suspense fallback={<PanelLoading>Reading files…</PanelLoading>}>
              <ThreadFilesView
                projectId={projectId}
                threadId={threadId}
                active={open && renderedActiveTab === "files"}
                changeKey={workspaceChangeKey}
              />
            </Suspense>
          </div>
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
                agentRunning={agentRunning}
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
              <Suspense fallback={<PanelLoading>Opening secure terminal…</PanelLoading>}>
                <SandboxTerminalView
                  projectId={projectId}
                  threadId={threadId}
                  active={open && isActiveTerminal}
                  agentRunning={agentRunning}
                />
              </Suspense>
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
            <SideThreadView projectId={projectId} threadId={sideThreadTab.threadId} draft={sideThreadTab.draft} />
          </div>
        ))}

        {subagentTabs.map((tab) => (
          <div
            key={tab.id}
            className={cn(
              "min-h-0 flex-1 flex-col overflow-hidden bg-background",
              renderedActiveTab === "subagent" && activeTabId === tab.id ? "flex" : "hidden",
            )}
          >
            <SubagentView
              projectId={projectId}
              link={tab.subagent}
              subagent={subagents === undefined ? undefined : subagents.find((subagent) => subagent.threadId === tab.subagent.threadId) ?? null}
            />
          </div>
        ))}

        {renderedActiveTab === "environment" ? (
          <Suspense fallback={<PanelLoading>Loading environment…</PanelLoading>}>
            <SandboxEnvironmentView projectId={projectId} threadId={threadId} />
          </Suspense>
        ) : null}

        {renderedActiveTab === "pull-request" ? (
          <Suspense fallback={<PanelLoading>Loading pull requests…</PanelLoading>}>
            <PullRequestWorkspace
              key={linkedPullRequest?.requestId ?? "pull-requests"}
              initialPullRequestNumber={linkedPullRequest?.number}
              projectId={projectId}
              currentPullRequestNumber={pullRequestNumber}
              onFixChecks={onFixPullRequestChecks}
              fixChecksDisabled={fixPullRequestChecksDisabled}
              variant="panel"
            />
          </Suspense>
        ) : renderedActiveTab === "diff" ? (
          <ThreadDiffTabBody
            listState={listState}
            diff={diff}
            diffScope={diffScope}
            entries={entries}
            threadId={threadId}
            viewedEntryIds={viewedEntryIds}
            deepLink={overviewDeepLink ?? deepLink}
            onViewedChange={setEntryViewed}
            onAddPromptContext={onAddPromptContext}
          />
        ) : null}
        </div>
      </aside>
    );
  }
