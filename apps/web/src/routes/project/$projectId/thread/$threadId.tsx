import { createFileRoute, Link } from "@tanstack/react-router";
import { api } from "@autopr/backend/convex/_generated/api";
import { DEFAULT_THREAD_TITLE } from "@autopr/backend/convex/lib/threadWorktree";
import { cn } from "@autopr/ui/lib/utils";
import { useSidebar } from "@autopr/ui/components/sidebar";
import { Tooltip, TooltipContent, TooltipTrigger } from "@autopr/ui/components/tooltip";
import { useConvexAuth, useQuery } from "convex/react";
import { isThreadSettled } from "@autopr/shared/thread-settled";
import { PanelRight } from "lucide-react";
import { Suspense, useCallback, useEffect, useEffectEvent, useMemo, useState } from "react";

import { PilotFace } from "#/components/pilot/pilot-face";
import {
  PilotDigest,
  PilotOverview,
  type PilotView,
  PilotViewTabs,
  usePilotDigest,
} from "#/components/pilot/pilot-panel";
import Loader from "#/components/loader";
import { ThreadAutopilotStatus } from "#/components/thread/thread-autopilot-status";
import { ThreadChat } from "#/components/thread/thread-chat";
import { ThreadCommitButton } from "#/components/thread/thread-commit-button";
import { ThreadGitStatusIndicator } from "#/components/thread/thread-git-status-indicator";
import { CHANGES_PANEL_SHORTCUT, isChangesPanelShortcut, ThreadHeaderMenu } from "#/components/thread/thread-header-menu";
import { ThreadHeaderBar, ThreadHeaderTitle, ThreadStartPreview } from "#/components/thread/thread-start-preview";
import type { AgentProvider } from "@autopr/backend/convex/lib/projectSettings";
import { isAgentProvider, isAgentReasoningEffortSupported } from "@autopr/backend/convex/lib/agentModels";
import { useModelProviders } from "#/lib/model-providers";
import { parseThreadDiffSearch, type ThreadDiffSearch } from "#/lib/thread-diff";
import { useThreadMessages } from "#/lib/thread-messages-query";

function ProjectThreadPageContent() {
  const { projectId, threadId } = Route.useParams();
  const search = Route.useSearch();
  const { isAuthenticated } = useConvexAuth();
  const { openMobile: sidebarOpen, setOpenMobile: setSidebarOpen } = useSidebar();
  const initialPrompt = search.prompt?.trim() || undefined;
  const initialProvider = search.provider;
  const initialModel = search.model?.trim() || undefined;
  const initialReasoningEffort = isAgentReasoningEffortSupported(
    { provider: initialProvider ?? "openai-codex", modelId: initialModel ?? "" },
    search.reasoningEffort,
  ) ? search.reasoningEffort : undefined;
  const diffDeepLink = useMemo(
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
  const userSettings = useQuery(api.userSettings.get, isAuthenticated ? {} : "skip");
  const modelProviders = useModelProviders(isAuthenticated);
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
  const needsYouCount = thread?.pilot?.needsYou ?? 0;
  const coordinatorOnly = Boolean(thread?.pilot && !thread.pullRequestNumber && !thread.gitStatus?.hasWorkingTreeChanges);
  const [diffPanelOpen, setDiffPanelOpen] = useState(() => Boolean(diffDeepLink));
  const diffVisible = diffPanelOpen && (!isPilot || pilotView === "chat");
  const [diffCount, setDiffCount] = useState(0);
  const { dbMessages, initialMessages, lastReplyPersisted, messageLoadError } = useThreadMessages(
    threadId,
    isAuthenticated,
    Boolean(thread && !thread.currentRunId),
  );
  const shouldAutoSubmitInitialPrompt = Boolean(
    initialPrompt &&
    dbMessages &&
    dbMessages.length === 0,
  );
  const loading =
    project === undefined ||
    thread === undefined ||
    (initialMessages === undefined && (dbMessages === undefined || !messageLoadError));
  const startingPrompt = initialPrompt && (dbMessages === undefined || dbMessages.length === 0) ? initialPrompt : undefined;
  const messageLoadFailed = Boolean(messageLoadError && initialMessages === undefined);
  const notFound = !loading && (!project || !thread || thread.projectId !== projectId);
  const projectDisabled = !project;
  const chatDisabled = projectDisabled || !modelProviders.connected;
  const modelConnectionIssue = modelProviders.issue;
  const demoRecordingExperimentEnabled = Boolean(userSettings?.demoRecordingExperimentEnabled && thread?.agentSettings?.computerUseEnabled !== false);
  const gitStatusEnabled = thread?.sandboxRuntimeStatus === "started"
    && !shouldAutoSubmitInitialPrompt
    && !thread?.isLive;

  useEffect(() => {
    setDiffPanelOpen(Boolean(diffDeepLink));
    if (diffDeepLink) setPilotView("chat");
  }, [diffDeepLink]);

  useEffect(() => {
    if (sidebarOpen) {
      setDiffPanelOpen(false);
    }
  }, [sidebarOpen]);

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

  return (
    <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
      <ThreadHeaderBar>
        <div className="min-w-0 flex-1 pl-14 pr-2 lg:flex lg:items-center lg:gap-1 lg:pl-2.5">
          <ThreadHeaderTitle
            title={thread?.title ?? (startingPrompt ? DEFAULT_THREAD_TITLE : "Untitled conversation")}
            icon={thread?.pilot
              ? <PilotFace face={thread.pilot.face} name={thread.title} className="hidden size-4 rounded-[5px] xl:inline-flex" />
              : undefined}
          />
          {pilotOfThread ? (
            <Link
              to="/project/$projectId/thread/$threadId"
              params={{ projectId: pilotOfThread.projectId, threadId: pilotOfThread.threadId }}
              title={`In Pilot ${pilotOfThread.title}'s crew`}
              className="hidden h-8 min-w-0 max-w-[12rem] shrink items-center gap-1.5 rounded-[8px] px-2 text-[12.5px] text-muted-foreground outline-none transition-colors hover:bg-[color:var(--project-panel-soft)] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/45 lg:inline-flex"
            >
              <PilotFace face={pilotOfThread.pilot?.face} name={pilotOfThread.title} className="size-4 rounded-[5px]" />
              <span className="min-w-0 truncate">{pilotOfThread.title}</span>
            </Link>
          ) : null}
          {thread && !coordinatorOnly ? (
            <>
              <ThreadGitStatusIndicator
                projectId={projectId}
                threadId={threadId}
                thread={thread}
                expectedBranch={thread.featureBranch}
                enabled={gitStatusEnabled}
              />
              <ThreadAutopilotStatus thread={thread} />
            </>
          ) : null}
        </div>

        {thread && !coordinatorOnly ? <ThreadAutopilotStatus thread={thread} compact /> : null}

        {coordinatorOnly ? null : (
          <ThreadCommitButton
            projectId={projectId}
            threadId={threadId}
            disabled={projectDisabled || loading || notFound}
            gitStatusEnabled={gitStatusEnabled}
            thread={thread}
          />
        )}

        {thread ? (
          <ThreadHeaderMenu
            projectId={projectId}
            threadId={threadId}
            thread={thread}
            title={thread.title ?? "Untitled conversation"}
            expectedBranch={thread.featureBranch}
            gitStatusEnabled={gitStatusEnabled}
            changesOpen={diffVisible}
            onChangesOpenChange={handleDiffPanelOpenChange}
          />
        ) : null}

        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                aria-controls="thread-changes-panel"
                aria-expanded={diffVisible}
                aria-label={diffVisible ? "Hide changes" : "Show changes"}
                onClick={() => handleDiffPanelOpenChange(!diffVisible)}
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
      </ThreadHeaderBar>

      {isPilot ? (
        <PilotViewTabs
          view={pilotView}
          needsYou={needsYouCount}
          diffOpen={diffPanelOpen}
          onViewChange={setPilotView}
          onDiffOpenChange={handleDiffPanelOpenChange}
        />
      ) : null}

      <nav
        aria-label="Thread view"
        className={cn(
          "flex h-12 shrink-0 items-center gap-1 border-b border-[color:var(--project-strong-line)] bg-[color:var(--project-panel)] px-3 lg:hidden",
          isPilot && "hidden",
        )}
      >
        <button
          type="button"
          aria-controls="thread-chat-panel"
          aria-pressed={!diffPanelOpen}
          onClick={() => handleDiffPanelOpenChange(false)}
          className={cn(
            "inline-flex h-9 items-center rounded-[10px] px-4 text-sm font-medium transition-colors",
            "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--cohere-form-focus)]",
            !diffPanelOpen
              ? "bg-[color:var(--project-panel-soft)] text-foreground"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          Chat
        </button>
        <button
          type="button"
          aria-controls="thread-changes-panel"
          aria-pressed={diffPanelOpen}
          onClick={() => handleDiffPanelOpenChange(true)}
          className={cn(
            "inline-flex h-9 items-center rounded-[10px] px-4 text-sm font-medium transition-colors",
            "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--cohere-form-focus)]",
            diffPanelOpen
              ? "bg-[color:var(--project-panel-soft)] text-foreground"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          Diff
          {diffCount > 0 ? (
            <span className="ml-1.5 font-mono text-[10px] tabular-nums text-muted-foreground">
              {diffCount > 99 ? "99+" : diffCount}
            </span>
          ) : null}
        </button>
      </nav>

      <main className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        {notFound ? (
          <div className="border border-border p-5 text-sm text-muted-foreground">Thread not found.</div>
        ) : loading && startingPrompt ? (
          <ThreadStartPreview prompt={startingPrompt} />
        ) : loading ? (
          <section className="min-h-0 w-full min-w-0 flex-1">
            <Loader />
          </section>
        ) : messageLoadFailed ? (
          <div className="border border-border p-5 text-sm text-muted-foreground">
            Could not load thread messages.
          </div>
        ) : (
          <>
          {thread && isPilot && pilotView === "overview" ? (
            <PilotOverview pilot={thread} crew={crew} digest={digest} onViewChange={setPilotView} />
          ) : null}
          {isPilot && pilotView === "digest" ? <PilotDigest digest={digest} /> : null}
          <div className={cn("flex min-h-0 flex-1 flex-col", isPilot && pilotView !== "chat" && "hidden")}>
          <ThreadChat
            projectId={projectId}
            threadId={threadId}
            currentRunId={thread?.currentRunId}
            initialMessages={initialMessages ?? []}
            lastReplyPersisted={lastReplyPersisted}
            initialPrompt={shouldAutoSubmitInitialPrompt ? initialPrompt : undefined}
            initialProvider={initialModel ? initialProvider : thread?.agentProvider}
            initialModel={initialModel ?? thread?.agentModel}
            initialReasoningEffort={initialReasoningEffort ?? thread?.agentReasoningEffort}
            disabled={chatDisabled}
            modelConnectionIssue={modelConnectionIssue}
            diffPanelOpen={diffPanelOpen}
            diffDeepLink={diffDeepLink}
            demoRecordingExperimentEnabled={demoRecordingExperimentEnabled}
            onDiffPanelOpenChange={handleDiffPanelOpenChange}
            onDiffCountChange={handleDiffCountChange}
            thread={thread}
            gitStatusEnabled={gitStatusEnabled}
          />
          </div>
          </>
        )}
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
