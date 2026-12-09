import { createFileRoute, Link } from "@tanstack/react-router";
import { api } from "@autopr/backend/convex/_generated/api";
import { DEFAULT_THREAD_TITLE } from "@autopr/backend/convex/lib/threadWorktree";
import { cn } from "@autopr/ui/lib/utils";
import { useSidebar } from "@autopr/ui/components/sidebar";
import { Tooltip, TooltipContent, TooltipTrigger } from "@autopr/ui/components/tooltip";
import { useConvexAuth, useMutation, useQuery } from "convex/react";
import { activeRun } from "@autopr/shared/thread-run";
import { isThreadSettled } from "@autopr/shared/thread-settled";
import { PanelRight, Plus } from "lucide-react";
import { type ReactNode, Suspense, useCallback, useEffect, useEffectEvent, useMemo, useState } from "react";

import { PilotFace } from "#/components/pilot/pilot-face";
import {
  PilotDigest,
  PilotOverview,
  type PilotView,
  PilotViewTabs,
  usePilotDigest,
} from "#/components/pilot/pilot-panel";
import Loader from "#/components/loader";
import { ThreadChat } from "#/components/thread/thread-chat";
import { ThreadCommitButton } from "#/components/thread/thread-commit-button";
import type { ThreadSideThreadLink } from "#/components/thread/thread-diff-panel";
import { CHANGES_PANEL_SHORTCUT, isChangesPanelShortcut, ThreadHeaderMenu } from "#/components/thread/thread-header-menu";
import { ThreadHeaderBar, ThreadHeaderTitle, ThreadStartPreview, ThreadViewTabs } from "#/components/thread/thread-start-preview";
import { isAgentProvider, isReasoningEffort, type AgentProvider } from "@autopr/backend/convex/lib/projectSettings";
import { ThreadCost } from "#/components/thread/thread-cost";
import { useModelProviders } from "#/lib/model-providers";
import type { ComposerInsert } from "#/lib/composer-quote";
import { parseThreadDiffSearch, type ThreadDiffSearch } from "#/lib/thread-diff";
import { useThreadMessages } from "#/lib/thread-messages-query";

type ThreadPageData = ReturnType<typeof useThreadPageQueries>;
type PageThread = NonNullable<ThreadPageData["thread"]>;
type PilotState = ReturnType<typeof usePilotState>;
type ThreadMessagesState = ReturnType<typeof useThreadMessages>;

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
  thread: PageThread | null | undefined,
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
  const { dbMessages, initialMessages, messageLoadError } = messages;
  const shouldAutoSubmitInitialPrompt = Boolean(
    initialPrompt &&
    dbMessages &&
    dbMessages.length === 0,
  );
  const loading =
    project === undefined ||
    thread === undefined ||
    (initialMessages === undefined && (dbMessages === undefined || !messageLoadError));
  return {
    shouldAutoSubmitInitialPrompt,
    loading,
    startingPrompt: initialPrompt && (dbMessages === undefined || dbMessages.length === 0) ? initialPrompt : undefined,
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

function useThreadPageQueries(projectId: string, threadId: string) {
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

function usePilotState({ threadId, thread, sidebarThreads, isAuthenticated }: Pick<ThreadPageData, "thread" | "sidebarThreads" | "isAuthenticated"> & {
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
  const [diffCount, setDiffCount] = useState(0);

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

  const handleDiffCountChange = useCallback((count: number) => {
    setDiffCount(count);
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
      <PilotFace face={pilot.pilot?.face} name={pilot.title} className="size-4 rounded-[5px]" />
      <span className="min-w-0 truncate">{pilot.title}</span>
    </Link>
  );
}

function ThreadPageHeaderSummary({
  threadId,
  thread,
  startingPrompt,
  pilotOfThread,
  onOpenSideThread,
}: {
  threadId: string;
  thread: ThreadPageData["thread"];
  startingPrompt?: string;
  pilotOfThread: PilotState["pilotOfThread"];
  onOpenSideThread: (sideThreadId: string) => void;
}) {
  return (
    <div className="min-w-0 flex-1 px-1.5 md:pl-3 lg:flex lg:items-center lg:gap-1 lg:pl-2.5">
      <ThreadHeaderTitle
        title={thread?.title ?? (startingPrompt ? DEFAULT_THREAD_TITLE : "Untitled conversation")}
        subtitle={thread?.featureBranch}
        icon={thread?.pilot
          ? <PilotFace face={thread.pilot.face} name={thread.title} className="hidden size-4 rounded-[5px] lg:inline-flex" />
          : undefined}
      />
      {thread ? <NewSideThreadButton threadId={threadId} onOpen={onOpenSideThread} /> : null}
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
  diffCount: number;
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
            {diffCount > 0 ? (
              <span className="absolute -right-0.5 -top-0.5 min-w-3.5 rounded-full bg-[color:var(--project-selected-strong)] px-1 text-center font-mono text-[8px] leading-3 text-white ring-2 ring-[color:var(--project-panel)]">
                {diffCount > 99 ? "99+" : diffCount}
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
  startingPrompt?: string;
  pilotOfThread: PilotState["pilotOfThread"];
  coordinatorOnly: boolean;
  gitStatusEnabled: boolean;
  commitDisabled: boolean;
  diffVisible: boolean;
  diffCount: number;
  onDiffPanelOpenChange: (open: boolean) => void;
  onOpenSideThread: (sideThreadId: string) => void;
}) {
  return (
    <ThreadHeaderBar>
      <ThreadPageHeaderSummary
        threadId={threadId}
        thread={thread}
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

      {thread ? <ThreadCost threadId={threadId} /> : null}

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
  if (loading && startingPrompt) {
    return <ThreadStartPreview prompt={startingPrompt} />;
  }
  if (loading) {
    return (
      <section className="min-h-0 w-full min-w-0 flex-1">
        <Loader />
      </section>
    );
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
  const pilot = usePilotState({ threadId, thread, sidebarThreads, isAuthenticated });
  const messages = useThreadMessages(
    threadId,
    isAuthenticated,
    Boolean(thread && !activeRun(thread)),
  );
  const diffPanel = useThreadDiffPanel({
    diffDeepLink,
    isPilot: pilot.isPilot,
    pilotView: pilot.pilotView,
    setPilotView: pilot.setPilotView,
  });
  const status = threadPageStatus({ projectId, project, thread, initialPrompt: selection.initialPrompt, messages });
  const projectDisabled = !project;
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
        startingPrompt={status.startingPrompt}
        pilotOfThread={pilot.pilotOfThread}
        coordinatorOnly={status.coordinatorOnly}
        gitStatusEnabled={status.gitStatusEnabled}
        commitDisabled={projectDisabled || status.loading || status.notFound}
        diffVisible={diffPanel.diffVisible}
        diffCount={diffPanel.diffCount}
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
          changesCount={diffPanel.diffCount}
          onChangesOpenChange={diffPanel.handleDiffPanelOpenChange}
        />
      )}

      <main className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        <ThreadPageBody
          notFound={status.notFound}
          loading={status.loading}
          startingPrompt={status.startingPrompt}
          messageLoadFailed={status.messageLoadFailed}
        >
          <ThreadPilotViews thread={thread} pilot={pilot}>
            <ThreadChat
              projectId={projectId}
              threadId={threadId}
              currentRunId={activeRun(thread)?.runId}
              initialMessages={messages.initialMessages ?? []}
              lastReplyPersisted={messages.lastReplyPersisted}
              initialPrompt={status.shouldAutoSubmitInitialPrompt ? selection.initialPrompt : undefined}
              {...threadChatAgentSelection(selection, thread)}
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
    <Suspense key={threadId} fallback={<Loader />}>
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
