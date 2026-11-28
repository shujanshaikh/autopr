import { createFileRoute } from "@tanstack/react-router";
import { api } from "@autopr/backend/convex/_generated/api";
import { threadSandboxRuntimeStatus } from "@autopr/backend/convex/lib/threadMachine";
import { threadUsesWorktree } from "@autopr/backend/convex/lib/threadWorktree";
import { cn } from "@autopr/ui/lib/utils";
import { useSidebar } from "@autopr/ui/components/sidebar";
import { Tooltip, TooltipContent, TooltipTrigger } from "@autopr/ui/components/tooltip";
import { useConvexAuth, useQuery } from "convex/react";
import { MessageSquare, PanelRight } from "lucide-react";
import { Suspense, useCallback, useEffect, useEffectEvent, useMemo, useState } from "react";

import Loader from "#/components/loader";
import { ThreadAutopilotStatus } from "#/components/thread/thread-autopilot-status";
import { ThreadChat } from "#/components/thread/thread-chat";
import { ThreadCommitButton } from "#/components/thread/thread-commit-button";
import { ThreadGitStatusIndicator } from "#/components/thread/thread-git-status-indicator";
import { CHANGES_PANEL_SHORTCUT, isChangesPanelShortcut, ThreadHeaderMenu } from "#/components/thread/thread-header-menu";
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
  const project = useQuery(api.projects.get, isAuthenticated ? { projectId } : "skip");
  const thread = useQuery(api.threads.get, isAuthenticated ? { threadId } : "skip");
  const userSettings = useQuery(api.userSettings.get, isAuthenticated ? {} : "skip");
  const modelProviders = useModelProviders(isAuthenticated);
  const [diffPanelOpen, setDiffPanelOpen] = useState(() => Boolean(diffDeepLink));
  const [diffCount, setDiffCount] = useState(0);
  const { dbMessages, initialMessages, messageLoadError } = useThreadMessages(threadId, isAuthenticated);
  const shouldAutoSubmitInitialPrompt = Boolean(
    initialPrompt &&
    dbMessages &&
    dbMessages.length === 0,
  );
  const loading =
    project === undefined ||
    thread === undefined ||
    dbMessages === undefined ||
    (initialMessages === undefined && !messageLoadError);
  const messageLoadFailed = Boolean(messageLoadError && initialMessages === undefined);
  const notFound = !loading && (!project || !thread || thread.projectId !== projectId);
  const projectDisabled = !project || project.sandboxStatus !== "ready";
  const chatDisabled = projectDisabled || !modelProviders.connected;
  const modelConnectionIssue = project?.sandboxStatus === "ready" ? modelProviders.issue : undefined;
  const demoRecordingExperimentEnabled = Boolean(userSettings?.demoRecordingExperimentEnabled && thread?.agentSettings?.computerUseEnabled !== false);
  const gitStatusEnabled = Boolean(project && thread && threadSandboxRuntimeStatus(project, thread) === "started")
    && !shouldAutoSubmitInitialPrompt
    && !thread?.isLive;

  useEffect(() => {
    setDiffPanelOpen(Boolean(diffDeepLink));
  }, [diffDeepLink]);

  useEffect(() => {
    if (sidebarOpen) {
      setDiffPanelOpen(false);
    }
  }, [sidebarOpen]);

  const handleDiffPanelOpenChange = useCallback((open: boolean) => {
    if (open) {
      setSidebarOpen(false);
    }
    setDiffPanelOpen(open);
  }, [setSidebarOpen]);

  const handleShortcutKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (!isChangesPanelShortcut(event) || event.repeat) return;
    event.preventDefault();
    handleDiffPanelOpenChange(!diffPanelOpen);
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
      <header className="relative z-10 flex h-12 shrink-0 items-center border-b border-[color:var(--project-strong-line)] bg-[color:var(--project-panel)]">
        <div className="min-w-0 flex-1 pl-14 pr-2 lg:flex lg:items-center lg:gap-1 lg:pl-2.5">
          <p className="truncate text-sm font-medium text-foreground lg:hidden xl:inline-flex xl:h-8 xl:min-w-24 xl:max-w-[22rem] xl:shrink-[100] xl:items-center xl:gap-2 xl:rounded-[8px] xl:bg-[color:var(--project-panel-soft)] xl:px-2.5 xl:text-[13px] xl:font-normal">
            <MessageSquare className="hidden size-3.5 shrink-0 opacity-70 xl:block" aria-hidden="true" />
            <span className="min-w-0 truncate">{thread?.title ?? "Untitled conversation"}</span>
          </p>
          {thread ? (
            <>
              <ThreadGitStatusIndicator
                projectId={projectId}
                threadId={threadId}
                thread={thread}
                expectedBranch={threadUsesWorktree(thread) ? thread.featureBranch : undefined}
                enabled={gitStatusEnabled}
              />
              <ThreadAutopilotStatus thread={thread} />
            </>
          ) : null}
        </div>

        {thread ? <ThreadAutopilotStatus thread={thread} compact /> : null}

        <ThreadCommitButton
          projectId={projectId}
          threadId={threadId}
          disabled={projectDisabled || loading || notFound}
          gitStatusEnabled={gitStatusEnabled}
          thread={thread}
        />

        {thread ? (
          <ThreadHeaderMenu
            projectId={projectId}
            threadId={threadId}
            thread={thread}
            title={thread.title ?? "Untitled conversation"}
            expectedBranch={threadUsesWorktree(thread) ? thread.featureBranch : undefined}
            gitStatusEnabled={gitStatusEnabled}
            changesOpen={diffPanelOpen}
            onChangesOpenChange={handleDiffPanelOpenChange}
          />
        ) : null}

        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                aria-controls="thread-changes-panel"
                aria-expanded={diffPanelOpen}
                aria-label={diffPanelOpen ? "Hide changes" : "Show changes"}
                onClick={() => handleDiffPanelOpenChange(!diffPanelOpen)}
                className={cn(
                  "relative mr-2 hidden size-8 shrink-0 items-center justify-center rounded-[8px] text-muted-foreground outline-none lg:flex",
                  "transition-colors duration-150 ease-out",
                  "hover:bg-[color:var(--project-panel-soft)] hover:text-foreground",
                  "focus-visible:ring-2 focus-visible:ring-ring/45",
                  diffPanelOpen && "bg-[color:var(--project-panel-soft)] text-foreground",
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
            {diffPanelOpen ? "Hide changes" : "Show changes"}
            <span className="ml-1.5 text-muted-foreground">{CHANGES_PANEL_SHORTCUT}</span>
          </TooltipContent>
        </Tooltip>
      </header>

      <nav
        aria-label="Thread view"
        className="flex h-12 shrink-0 items-center gap-1 border-b border-[color:var(--project-strong-line)] bg-[color:var(--project-panel)] px-3 lg:hidden"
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
        ) : loading ? (
          <section className="min-h-0 w-full min-w-0 flex-1">
            <Loader />
          </section>
        ) : messageLoadFailed ? (
          <div className="border border-border p-5 text-sm text-muted-foreground">
            Could not load thread messages.
          </div>
        ) : (
          <ThreadChat
            projectId={projectId}
            threadId={threadId}
            currentRunId={thread?.currentRunId}
            initialMessages={initialMessages ?? []}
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
