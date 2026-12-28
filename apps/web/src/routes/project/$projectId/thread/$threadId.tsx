import { createFileRoute, Link } from "@tanstack/react-router";
import { api } from "@autopr/backend/convex/_generated/api";
import { DEFAULT_THREAD_TITLE } from "@autopr/backend/convex/lib/threadWorktree";
import { cn } from "@autopr/ui/lib/utils";
import { useSidebar } from "@autopr/ui/components/sidebar";
import { Tooltip, TooltipContent, TooltipTrigger } from "@autopr/ui/components/tooltip";
import type { UIMessage } from "ai";
import { useMutation } from "convex/react";
import { activeRun } from "@autopr/shared/thread-run";
import { PanelRight, Plus } from "@autopr/ui/components/icons";
import { type ReactNode, Suspense, useCallback, useEffect, useEffectEvent, useMemo, useState } from "react";

import { PilotFace } from "#/components/pilot/pilot-face";
import {
  PilotDigest,
  PilotOverview,
  type PilotView,
  PilotViewTabs,
} from "#/components/pilot/pilot-panel";
import { ThreadChat } from "#/components/thread/thread-chat";
import { ThreadCommitButton } from "#/components/thread/thread-commit-button";
import type { ThreadSideThreadLink } from "#/components/thread/thread-diff-panel";
import { CHANGES_PANEL_SHORTCUT, isChangesPanelShortcut, ThreadHeaderMenu } from "#/components/thread/thread-header-menu";
import { ThreadHeaderBar, ThreadHeaderTitle, ThreadStartPreview, ThreadViewTabs } from "#/components/thread/thread-start-preview";
import { isAgentProvider, isReasoningEffort, type AgentProvider } from "@autopr/backend/convex/lib/projectSettings";
import { ThreadCost } from "#/components/thread/thread-cost";
import { useSavedThread, useSaveThread } from "#/lib/saved-data";
import type { ComposerInsert } from "#/lib/composer-quote";
import { changeCountLabel } from "#/lib/thread-diff";
import { parseThreadDiffSearch, type ThreadDiffSearch } from "#/lib/thread-diff-search";
import { type ThreadMessagesState, useThreadMessages } from "#/lib/thread-messages-query";
import {
  type PilotState,
  type ShownThread,
  type ThreadPageData,
  usePilotState,
  useThreadPageQueries,
} from "#/components/thread/use-thread-page-state";

const NO_MESSAGES: UIMessage[] = [];

function initialAgentSelection(search: ThreadSearch) {
  const initialProvider = search.provider;
  const initialModel = search.model?.trim() || undefined;
  return {
    initialPrompt: search.prompt?.trim() || undefined,
    initialProvider,
    initialModel,
    initialReasoningEffort: isReasoningEffort(search.reasoningEffort) ? search.reasoningEffort : undefined,
  };
}

function threadChatAgentSelection(
  selection: ReturnType<typeof initialAgentSelection>,
  thread: ShownThread,
) {
  return {
    initialProvider: selection.initialModel ? selection.initialProvider : thread?.agentProvider,
    initialModel: selection.initialModel ?? thread?.agentModel,
    initialReasoningEffort: selection.initialReasoningEffort ?? thread?.agentReasoningEffort,
  };
}

function threadPageStatus({
  projectId,
  project,
  thread,
  initialPrompt,
  messages,
}: {
  projectId: string;
  project: ThreadPageData["project"];
  thread: ThreadPageData["thread"];
  initialPrompt?: string;
  messages: ThreadMessagesState;
}) {
  const { latestTurn, initialMessages, messageLoadError } = messages;
  const shouldAutoSubmitInitialPrompt = Boolean(
    initialPrompt &&
    latestTurn &&
    latestTurn.length === 0,
  );
  const loading =
    project === undefined ||
    thread === undefined ||
    (initialMessages === undefined && (latestTurn === undefined || !messageLoadError));
  return {
    shouldAutoSubmitInitialPrompt,
    loading,
    startingPrompt: initialPrompt && (latestTurn === undefined || latestTurn.length === 0) ? initialPrompt : undefined,
    messageLoadFailed: Boolean(messageLoadError && initialMessages === undefined),
    notFound: !loading && (!project || !thread || thread.projectId !== projectId),
    coordinatorOnly: Boolean(thread?.pilot && !thread.pullRequest && !thread.gitStatus?.hasWorkingTreeChanges),
    gitStatusEnabled: thread?.sandboxRuntimeStatus === "started"
      && !shouldAutoSubmitInitialPrompt
      && !activeRun(thread),
  };
}

function useThreadDiffDeepLink(search: ThreadSearch) {
  return useMemo(
    () => search.diff
      ? {
          entryId: search.diff,
          file: search.diffFile,
          start: search.line,
          end: search.lineEnd,
          side: search.side,
          endSide: search.endSide,
        }
      : undefined,
    [search.diff, search.diffFile, search.endSide, search.line, search.lineEnd, search.side],
  );
}

function useThreadDiffPanel({
  diffDeepLink,
  isPilot,
  pilotView,
  setPilotView,
}: {
  diffDeepLink: ReturnType<typeof useThreadDiffDeepLink>;
  isPilot: boolean;
  pilotView: PilotView;
  setPilotView: (view: PilotView) => void;
}) {
  const { openMobile: sidebarOpen, setOpenMobile: setSidebarOpen } = useSidebar();
  const [diffPanelOpen, setDiffPanelOpen] = useState(() => Boolean(diffDeepLink));
  const [syncedDeepLink, setSyncedDeepLink] = useState<typeof diffDeepLink>();
  const [syncedSidebarOpen, setSyncedSidebarOpen] = useState(false);
  if (diffDeepLink !== syncedDeepLink) {
    setSyncedDeepLink(diffDeepLink);
    setDiffPanelOpen(Boolean(diffDeepLink));
    if (diffDeepLink) setPilotView("chat");
  }
  if (sidebarOpen !== syncedSidebarOpen) {
    setSyncedSidebarOpen(sidebarOpen);
    if (sidebarOpen) setDiffPanelOpen(false);
  }
  const diffVisible = diffPanelOpen && (!isPilot || pilotView === "chat");
  const [diffCount, setDiffCount] = useState({ count: 0, estimated: true });

  const handleDiffPanelOpenChange = useCallback((open: boolean) => {
    if (open) {
      setSidebarOpen(false);
      setPilotView("chat");
    }
    setDiffPanelOpen(open);
  }, [setSidebarOpen]);

  const handleShortcutKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (!isChangesPanelShortcut(event) || event.repeat) return;
    event.preventDefault();
    handleDiffPanelOpenChange(!diffVisible);
  });

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => handleShortcutKeyDown(event);
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, []);

  const handleDiffCountChange = useCallback((count: number, estimated: boolean) => {
    setDiffCount({ count, estimated });
  }, []);

  return { diffPanelOpen, diffVisible, diffCount, handleDiffPanelOpenChange, handleDiffCountChange };
}

function PilotCrewLink({ pilot }: { pilot: PilotState["pilotOfThread"] }) {
  if (!pilot) return null;

  return (
    <Link
      to="/project/$projectId/thread/$threadId"
      params={{ projectId: pilot.projectId, threadId: pilot.threadId }}
      title={`In Pilot ${pilot.title}'s crew`}
      className="hidden h-8 min-w-0 max-w-[12rem] shrink items-center gap-1.5 rounded-[8px] px-2 text-[12.5px] text-muted-foreground outline-none transition-colors hover:bg-[color:var(--project-panel-soft)] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/45 lg:inline-flex"
    >
      <PilotFace face={pilot.pilot?.face} className="size-4 rounded-[5px]" />
      <span className="min-w-0 truncate">{pilot.title}</span>
    </Link>
  );
}

function ThreadPageHeaderSummary({
  threadId,
  thread,
  shownThread,
  listedTitle,
  startingPrompt,
  pilotOfThread,
  onOpenSideThread,
}: {
  threadId: string;
  thread: ThreadPageData["thread"];
  shownThread: ShownThread;
  listedTitle?: string;
  startingPrompt?: string;
  pilotOfThread: PilotState["pilotOfThread"];
  onOpenSideThread: (sideThreadId: string) => void;
}) {
  const untitled = startingPrompt ? DEFAULT_THREAD_TITLE : thread ? "Untitled conversation" : "";
  return (
    <div className="min-w-0 flex-1 px-1.5 md:pl-3 lg:flex lg:items-center lg:gap-1 lg:pl-2.5">
      <ThreadHeaderTitle
        title={shownThread?.title ?? listedTitle ?? untitled}
        subtitle={shownThread?.featureBranch}
        icon={shownThread?.pilot
          ? <PilotFace face={shownThread.pilot.face} className="hidden size-4 rounded-[5px] lg:inline-flex" />
          : undefined}
      />
      {thread && thread.subagent?.placement !== "shared" ? <NewSideThreadButton threadId={threadId} onOpen={onOpenSideThread} /> : null}
      <PilotCrewLink pilot={pilotOfThread} />
    </div>
  );
}

function NewSideThreadButton({ threadId, onOpen }: { threadId: string; onOpen: (sideThreadId: string) => void }) {
  const createSideThread = useMutation(api.threads.createSideThread);
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            aria-label="New side thread"
            onClick={() => void createSideThread({ parentThreadId: threadId }).then(onOpen, (error) => {
              console.error("Could not start a side thread", error);
            })}
            className="hidden size-8 shrink-0 items-center justify-center rounded-[8px] text-muted-foreground outline-none transition-colors hover:bg-[color:var(--project-panel-soft)] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/45 lg:inline-flex"
          >
            <Plus className="size-4" aria-hidden="true" />
          </button>
        }
      />
      <TooltipContent side="bottom" sideOffset={8}>New side thread</TooltipContent>
    </Tooltip>
  );
}

function ThreadChangesToggle({
  diffVisible,
  diffCount,
  onDiffPanelOpenChange,
}: {
  diffVisible: boolean;
  diffCount?: string;
  onDiffPanelOpenChange: (open: boolean) => void;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            aria-controls="thread-changes-panel"
            aria-expanded={diffVisible}
            aria-label={diffVisible ? "Hide changes" : "Show changes"}
            onClick={() => onDiffPanelOpenChange(!diffVisible)}
            className={cn(
              "relative mr-2 hidden size-8 shrink-0 items-center justify-center rounded-[8px] text-muted-foreground outline-none lg:flex",
              "transition-colors duration-150 ease-out",
              "hover:bg-[color:var(--project-panel-soft)] hover:text-foreground",
              "focus-visible:ring-2 focus-visible:ring-ring/45",
              diffVisible && "bg-[color:var(--project-panel-soft)] text-foreground",
            )}
          >
            <PanelRight className="size-4" aria-hidden="true" />
            {diffCount ? (
              <span className="absolute -right-0.5 -top-0.5 min-w-3.5 rounded-full bg-[color:var(--project-selected-strong)] px-1 text-center font-mono text-[8px] leading-3 text-white ring-2 ring-[color:var(--project-panel)]">
                {diffCount}
              </span>
            ) : null}
          </button>
        }
      />
      <TooltipContent side="bottom" sideOffset={8}>
        {diffVisible ? "Hide changes" : "Show changes"}
        <span className="ml-1.5 text-muted-foreground">{CHANGES_PANEL_SHORTCUT}</span>
      </TooltipContent>
    </Tooltip>
  );
}

function ThreadPageHeader({
  projectId,
  threadId,
  thread,
  shownThread,
  listedTitle,
  startingPrompt,
  pilotOfThread,
  coordinatorOnly,
  gitStatusEnabled,
  commitDisabled,
  diffVisible,
  diffCount,
  onDiffPanelOpenChange,
  onOpenSideThread,
}: {
  projectId: string;
  threadId: string;
  thread: ThreadPageData["thread"];
  shownThread: ShownThread;
  listedTitle?: string;
  startingPrompt?: string;
  pilotOfThread: PilotState["pilotOfThread"];
  coordinatorOnly: boolean;
  gitStatusEnabled: boolean;
  commitDisabled: boolean;
  diffVisible: boolean;
  diffCount?: string;
  onDiffPanelOpenChange: (open: boolean) => void;
  onOpenSideThread: (sideThreadId: string) => void;
}) {
  return (
    <ThreadHeaderBar>
      <ThreadPageHeaderSummary
        threadId={threadId}
        thread={thread}
        shownThread={shownThread}
        listedTitle={listedTitle}
        startingPrompt={startingPrompt}
        pilotOfThread={pilotOfThread}
        onOpenSideThread={onOpenSideThread}
      />

      {coordinatorOnly ? null : (
        <ThreadCommitButton
          projectId={projectId}
          threadId={threadId}
          disabled={commitDisabled}
          gitStatusEnabled={gitStatusEnabled}
          thread={thread}
        />
      )}

      {thread ? <ThreadCost threadId={threadId} since={thread.createdAt} /> : null}

      {thread ? (
        <ThreadHeaderMenu
          projectId={projectId}
          threadId={threadId}
          thread={thread}
          title={thread.title ?? "Untitled conversation"}
          expectedBranch={thread.featureBranch}
          gitStatusEnabled={gitStatusEnabled}
          changesOpen={diffVisible}
          onChangesOpenChange={onDiffPanelOpenChange}
        />
      ) : null}

      <ThreadChangesToggle
        diffVisible={diffVisible}
        diffCount={diffCount}
        onDiffPanelOpenChange={onDiffPanelOpenChange}
      />
    </ThreadHeaderBar>
  );
}

function ThreadPageBody({
  notFound,
  loading,
  startingPrompt,
  messageLoadFailed,
  children,
}: {
  notFound: boolean;
  loading: boolean;
  startingPrompt?: string;
  messageLoadFailed: boolean;
  children: ReactNode;
}) {
  if (notFound) {
    return <div className="border border-border p-5 text-sm text-muted-foreground">Thread not found.</div>;
  }
  if (loading) {
    return <ThreadStartPreview prompt={startingPrompt} />;
  }
  if (messageLoadFailed) {
    return (
      <div className="border border-border p-5 text-sm text-muted-foreground">
        Could not load thread messages.
      </div>
    );
  }
  return children;
}

function ThreadPilotViews({
  thread,
  pilot,
  children,
}: {
  thread: ThreadPageData["thread"];
  pilot: PilotState;
  children: ReactNode;
}) {
  const { isPilot, pilotView, crew, digest, setPilotView } = pilot;

  return (
    <>
      {thread && isPilot && pilotView === "overview" ? (
        <PilotOverview pilot={thread} crew={crew} digest={digest} onViewChange={setPilotView} />
      ) : null}
      {isPilot && pilotView === "digest" ? <PilotDigest digest={digest} /> : null}
      <div className={cn("flex min-h-0 flex-1 flex-col", isPilot && pilotView !== "chat" && "hidden")}>
        {children}
      </div>
    </>
  );
}

function ProjectThreadPageContent() {
  const { projectId, threadId } = Route.useParams();
  const search = Route.useSearch();
  const selection = initialAgentSelection(search);
  const diffDeepLink = useThreadDiffDeepLink(search);
  const { isAuthenticated, project, thread, sidebarThreads, modelProviders } =
    useThreadPageQueries(projectId, threadId);
  const savedCopy = useSavedThread(threadId, thread);
  const saved = savedCopy?.thread.projectId === projectId ? savedCopy : undefined;
  const shownThread = thread === undefined ? saved?.thread : thread;
  const pilot = usePilotState({ threadId, thread: shownThread, sidebarThreads, isAuthenticated });
  const diffPanel = useThreadDiffPanel({
    diffDeepLink,
    isPilot: pilot.isPilot,
    pilotView: pilot.pilotView,
    setPilotView: pilot.setPilotView,
  });
  const messages = useThreadMessages(threadId, isAuthenticated, {
    showCached: Boolean(thread && !activeRun(thread)),
    wholeHistory: diffPanel.diffPanelOpen,
  });
  const status = threadPageStatus({ projectId, project, thread, initialPrompt: selection.initialPrompt, messages });
  useSaveThread(threadId, thread, messages.opened ? messages.initialMessages : undefined, messages.earlier.more);
  const loading = status.loading;
  const projectDisabled = !project;
  const diffCount = changeCountLabel(diffPanel.diffCount.count, diffPanel.diffCount.estimated);
  const [sideThreadLink, setSideThreadLink] = useState<ThreadSideThreadLink>();
  const openSideThread = (sideThreadId: string, draft?: ComposerInsert) => {
    setSideThreadLink({ threadId: sideThreadId, draft });
    diffPanel.handleDiffPanelOpenChange(true);
  };

  return (
    <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
      <ThreadPageHeader
        projectId={projectId}
        threadId={threadId}
        thread={thread}
        shownThread={shownThread}
        listedTitle={sidebarThreads?.find((entry) => entry.threadId === threadId)?.title}
        startingPrompt={status.startingPrompt}
        pilotOfThread={pilot.pilotOfThread}
        coordinatorOnly={status.coordinatorOnly}
        gitStatusEnabled={status.gitStatusEnabled}
        commitDisabled={projectDisabled || status.loading || status.notFound}
        diffVisible={diffPanel.diffVisible}
        diffCount={diffCount}
        onDiffPanelOpenChange={diffPanel.handleDiffPanelOpenChange}
        onOpenSideThread={openSideThread}
      />

      {pilot.isPilot ? (
        <PilotViewTabs
          view={pilot.pilotView}
          needsYou={pilot.needsYouCount}
          diffOpen={diffPanel.diffPanelOpen}
          onViewChange={pilot.setPilotView}
          onDiffOpenChange={diffPanel.handleDiffPanelOpenChange}
        />
      ) : (
        <ThreadViewTabs
          changesOpen={diffPanel.diffPanelOpen}
          changesCount={diffCount}
          onChangesOpenChange={diffPanel.handleDiffPanelOpenChange}
        />
      )}

      <main className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        <ThreadPageBody
          notFound={status.notFound}
          loading={loading && !saved}
          startingPrompt={status.startingPrompt}
          messageLoadFailed={status.messageLoadFailed}
        >
          <ThreadPilotViews thread={thread} pilot={pilot}>
            <ThreadChat
              projectId={projectId}
              threadId={threadId}
              loading={loading}
              saved={saved}
              historyLoaded={messages.opened && !loading}
              currentRunId={activeRun(thread)?.runId}
              initialMessages={messages.initialMessages ?? NO_MESSAGES}
              earlierMessages={messages.earlier}
              lastReplyPersisted={messages.lastReplyPersisted}
              initialPrompt={status.shouldAutoSubmitInitialPrompt ? selection.initialPrompt : undefined}
              {...threadChatAgentSelection(selection, shownThread)}
              disabled={projectDisabled || !modelProviders.connected}
              modelConnectionIssue={modelProviders.issue}
              diffPanelOpen={diffPanel.diffPanelOpen}
              diffDeepLink={diffDeepLink}
              sideThreadLink={sideThreadLink}
              onOpenSideThread={openSideThread}
              onDiffPanelOpenChange={diffPanel.handleDiffPanelOpenChange}
              onDiffCountChange={diffPanel.handleDiffCountChange}
              thread={thread}
              gitStatusEnabled={status.gitStatusEnabled}
            />
          </ThreadPilotViews>
        </ThreadPageBody>
      </main>
    </div>
  );
}

function ProjectThreadPage() {
  const { threadId } = Route.useParams();
  return (
    <Suspense key={threadId} fallback={null}>
      <ProjectThreadPageContent />
    </Suspense>
  );
}

type ThreadSearch = ThreadDiffSearch & {
  prompt?: string;
  provider?: AgentProvider;
  model?: string;
  reasoningEffort?: string;
};

export const Route = createFileRoute("/project/$projectId/thread/$threadId")({
  validateSearch: (search: Record<string, unknown>): ThreadSearch => ({
    ...parseThreadDiffSearch(search),
    ...(typeof search.prompt === "string" ? { prompt: search.prompt } : {}),
    ...(isAgentProvider(search.provider) ? { provider: search.provider } : {}),
    ...(typeof search.model === "string" ? { model: search.model } : {}),
    ...(typeof search.reasoningEffort === "string" ? { reasoningEffort: search.reasoningEffort } : {}),
  }),
  component: ProjectThreadPage,
});
