import { createFileRoute } from "@tanstack/react-router";
import { api } from "@autopr/backend/convex/_generated/api";
import { threadSandboxRuntimeStatus } from "@autopr/backend/convex/lib/threadMachine";
import { threadUsesWorktree } from "@autopr/backend/convex/lib/threadWorktree";
import { cn } from "@autopr/ui/lib/utils";
import { useSidebar } from "@autopr/ui/components/sidebar";
import { Tooltip, TooltipContent, TooltipTrigger } from "@autopr/ui/components/tooltip";
import { useConvexAuth, useQuery } from "convex/react";
import { Suspense, useCallback, useEffect, useMemo, useState } from "react";

import Loader from "#/components/loader";
import { ThreadAutopilotStatus } from "#/components/thread/thread-autopilot-status";
import { ThreadChat } from "#/components/thread/thread-chat";
import { ThreadCommitButton } from "#/components/thread/thread-commit-button";
import { ThreadGitStatusIndicator } from "#/components/thread/thread-git-status-indicator";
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

  const handleDiffCountChange = useCallback((count: number) => {
    setDiffCount(count);
  }, []);

  return (
    <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
      <header className="relative z-10 flex h-12 shrink-0 items-center border-b border-[color:var(--project-strong-line)] bg-[color:var(--project-panel)]">
        <div className="min-w-0 flex-1 pl-14 pr-2 lg:flex lg:items-center lg:pl-0">
          <p className="truncate text-sm font-medium text-foreground lg:hidden">
            {thread?.title ?? "Untitled conversation"}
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

        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                aria-controls="thread-changes-panel"
                aria-expanded={diffPanelOpen}
                aria-label={diffPanelOpen ? "Hide changes" : "Show changes"}
                data-diff-panel-state={diffPanelOpen ? "open" : "closed"}
                onClick={() => handleDiffPanelOpenChange(!diffPanelOpen)}
                className={cn(
                  "group/changes-trigger relative hidden h-full w-12 shrink-0 items-center justify-center border-l border-[color:var(--project-strong-line)] text-muted-foreground/85 lg:flex",
                  "transition-[background-color,color,transform,box-shadow] duration-200 ease-out",
                  "hover:bg-[color:var(--project-panel-soft)] hover:text-foreground active:bg-[color:var(--project-selected)]",
                  "focus-visible:bg-[color:var(--project-panel-soft)] focus-visible:ring-[1.5px] focus-visible:ring-[color:var(--cohere-form-focus)] focus-visible:ring-offset-0",
                  diffPanelOpen && "bg-[color:var(--project-selected)] text-foreground hover:bg-[color:var(--project-selected)] hover:text-foreground",
                )}
              >
                <svg
                  xmlns="http://www.w3.org/2000/svg"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  className="size-[16px]"
                  aria-hidden
                >
                  <path
                    d="M9 5 L5.5 5 A2.5 2.5 0 0 0 3 7.5 L3 16.5 A2.5 2.5 0 0 0 5.5 19 L9 19 Z"
                    fill="currentColor"
                    stroke="none"
                    className="opacity-0 transition-opacity duration-300 ease-out group-data-[diff-panel-state=open]/changes-trigger:opacity-[0.22]"
                  />
                  <rect x="3" y="5" width="18" height="14" rx="2.5" />
                  <line x1="9" y1="5" x2="9" y2="19" />
                </svg>
                {diffCount > 0 ? (
                  <span className="absolute right-1.5 top-1.5 min-w-3.5 rounded-full bg-[color:var(--project-selected-strong)] px-1 text-center font-mono text-[8px] leading-3 text-white ring-1 ring-background">
                    {diffCount > 99 ? "99+" : diffCount}
                  </span>
                ) : null}
                <span className="sr-only">
                  {diffPanelOpen ? "Hide changes" : "Show changes"}
                </span>
              </button>
            }
          />
          <TooltipContent side="bottom" sideOffset={8}>
            {diffPanelOpen
              ? "Hide Changes"
              : diffCount > 0
                ? `Show Changes (${diffCount > 99 ? "99+" : diffCount})`
                : "Show Changes"}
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
