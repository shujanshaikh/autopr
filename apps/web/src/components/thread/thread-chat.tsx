import { threadApi } from "@autopr/shared/web-api";
import { TRIGGER_RUN_ID_HEADER } from "@autopr/shared/run-stream";
import { useChat } from "@ai-sdk/react";
import { api } from "@autopr/backend/convex/_generated/api";
import type { Doc } from "@autopr/backend/convex/_generated/dataModel";
import type { GithubPullRequestSummary } from "@autopr/backend/convex/lib/gitStatus";
import { DropdownMenuCheckboxItem } from "@autopr/ui/components/dropdown-menu";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@autopr/ui/components/popover";
import {
  HoverCard,
  HoverCardContent,
  HoverCardTrigger,
} from "@autopr/ui/components/hover-card";
import { useMediaQuery } from "@autopr/ui/hooks/use-media-query";
import { cn } from "@autopr/ui/lib/utils";
import {
  useTriggerChatTransport,
  type ChatTransportEvent,
} from "@trigger.dev/sdk/chat/react";
import { useAccessToken } from "@workos/authkit-tanstack-react-start/client";
import { useNavigate } from "@tanstack/react-router";
import { useMutation, useQuery as useConvexQuery } from "convex/react";
import {
  type PrepareReconnectToStreamRequest,
  type UIMessage,
} from "ai";
import { CircleAlert, GitBranch, Loader2, Sailboat, Split, Video, X } from "lucide-react";
import {
  type Dispatch,
  type FormEvent,
  type SetStateAction,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { FileTypeIcon } from "#/lib/file-type-icon";
import { useLatestRef } from "#/lib/use-latest-ref";
import { TriggerChatTransport } from "#/lib/trigger-chat-transport";
import { UIMessageStreamProtocolTransport } from "#/lib/ui-message-stream-protocol";
import {
  AGENT_CHAT_OPERATION_HEADER,
  AGENT_CHAT_TASK_ID,
  type AgentChatClientInput,
} from "#/lib/trigger-agent-contract";
import { setWorkOSAccessTokenHeader } from "#/lib/workos-access-token";
import {
  restorePersistedAssistantTail,
  runTriggerSessionReconnectAttempt,
  shouldUseTriggerSessionTransport,
  triggerSessionHydration,
  triggerSessionReconnectDelayMs,
} from "#/lib/trigger-session-reconnect";

import {
  PromptInput,
  PromptInputBody,
  PromptInputFooter,
  PromptInputHeader,
  type PromptInputMessage,
  PromptInputProvider,
  PromptInputSubmit,
  PromptInputTextarea,
  PromptInputTools,
  usePromptInputText,
} from "#/components/ai-elements/prompt-input";
import { type QueuedPrompt, ThreadQueuedMessages } from "#/components/thread/thread-queued-messages";
import {
  PromptImageAttachments,
  PromptAddMenu,
  usePromptImageUploadManager,
} from "#/components/thread/prompt-image-uploads";
import { ModelConnectionNotice } from "#/components/model-connection-notice";
import { DriveFullNotice } from "#/components/settings/settings-drive";
import { useSkillPicker } from "#/components/skill-picker";
import { AgentModelPicker } from "#/components/agent-model-picker";
import { ThreadDiffPanel, type ThreadPullRequestLink } from "#/components/thread/thread-diff-panel";
import { MarkdownLinkHandlerContext } from "#/components/ai-elements/markdown-components";
import { repositoryPullRequestNumber } from "#/lib/pull-request-link";
import { activeThreadComputerActivityKey } from "#/components/thread/thread-computer-activity";
import { ThreadComputerPreview } from "#/components/thread/thread-computer-preview";
import { ThreadMessages } from "#/components/thread/thread-messages";
import { useActiveRunTimer } from "#/components/thread/use-active-run-timer";
import {
  latestSubAgentActivity,
  ThreadSubAgentActivityPanel,
} from "#/components/thread/thread-sub-agent-activity";
import type { CodexReasoningEffort } from "@autopr/backend/convex/lib/codexModels";
import {
  agentModelKey,
  getAgentContextLimit,
  selectAgentModel,
  selectAgentReasoningEffort,
} from "@autopr/backend/convex/lib/agentModels";
import { getProjectReasoningEfforts, type AgentProvider } from "@autopr/backend/convex/lib/projectSettings";
import {
  appendDiffPromptContexts,
  formatDiffPromptContextLabel,
  repoRelativePath,
  type DiffPromptContext,
  type ThreadChangedFile,
  type ThreadChangedFileSummary,
  type ThreadDiffDeepLink,
} from "#/lib/thread-diff";
import {
  firstUserMessageForTitle,
  MAX_THREAD_TITLE_ATTEMPTS,
  threadTitleRetryDelayMs,
} from "@autopr/shared/thread-title";
import { extractThreadDiffEntries, type ThreadDiffEntry, type ThreadDiffScope } from "@autopr/shared/thread-diff";
import {
  contextTokensFromUsage,
  formatTokens,
  getAssistantContextUsage,
  getAssistantRunUsage,
  withAssistantRunMetadata,
  type TokenUsage,
} from "@autopr/shared/assistant-message-metadata";
import { displayAgentError } from "#/lib/agent-run-issue";
import { composerEnterAction, midRunPlaceholder } from "#/lib/composer-keys";
import { useUserPreferences } from "#/lib/user-preferences";
import { useProjectPullRequestChecks } from "#/lib/project-pull-requests";
import { buildFixCiPrompt, summarizePullRequestChecks } from "#/lib/pull-request-ci";
import { hasFinalToolState, mergePersistedAssistantParts } from "@autopr/shared/assistant-parts";
import { fetchJson } from "#/lib/fetch-json";
import { consumeThreadPromptHandoff, readThreadPromptHandoff } from "#/lib/thread-start-navigation";
import { useModelProviders, type ModelConnectionIssue } from "#/lib/model-providers";
import { fetchThreadGitFileDiff } from "#/lib/thread-git-diff";
import {
  resolveThreadBranchLabel,
  useThreadDiff,
  useThreadGitStatus,
} from "#/lib/thread-git-status-query";
import { usePierreDiffPreferences } from "#/components/ai-elements/pierre-diff-view";
import {
  requestGeneratedThreadTitle,
  shouldRequestThreadMetadata,
  ThreadTitleRequestError,
} from "#/lib/thread-title-generation";

type ThreadChatProps = {
  projectId: string;
  threadId: string;
  currentRunId?: string;
  initialMessages: UIMessage[];
  lastReplyPersisted?: boolean;
  initialPrompt?: string;
  initialProvider?: AgentProvider;
  initialModel?: string;
  initialReasoningEffort?: CodexReasoningEffort;
  disabled: boolean;
  modelConnectionIssue?: ModelConnectionIssue;
  diffPanelOpen: boolean;
  diffDeepLink?: ThreadDiffDeepLink;
  demoRecordingExperimentEnabled: boolean;
  onDiffPanelOpenChange: (open: boolean) => void;
  onDiffCountChange: (count: number) => void;
  thread?: Doc<"threads"> | null;
  gitStatusEnabled: boolean;
  variant?: "main" | "side";
};

function countFinishedToolCalls(messages: readonly UIMessage[]) {
  let count = 0;
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    for (const part of message.parts) {
      if (hasFinalToolState(part)) count += 1;
    }
  }
  return count;
}

function isExpectedStreamAbort(error: unknown) {
  return (
    error instanceof DOMException && error.name === "AbortError"
  ) || (
    error instanceof Error &&
    (error.name === "AbortError" || error.message.includes("BodyStreamBuffer was aborted"))
  );
}

const promptControlTriggerClassName =
  "max-w-[min(15rem,58vw)] sm:max-w-[12rem]";

function isInterruptSubmit(event: FormEvent<HTMLFormElement>) {
  const submitter = (event.nativeEvent as SubmitEvent).submitter;
  return submitter instanceof HTMLElement && submitter.dataset.composerIntent === "interrupt";
}

function insertNewline(textarea: HTMLTextAreaElement, setInput: (value: string) => void) {
  const { selectionStart, selectionEnd, value } = textarea;
  setInput(`${value.slice(0, selectionStart)}\n${value.slice(selectionEnd)}`);
  requestAnimationFrame(() => textarea.setSelectionRange(selectionStart + 1, selectionStart + 1));
}

function ThreadChatTextarea({
  disabled,
  runActive,
  projectId,
  idlePlaceholder = "Ask anything, or describe the next change",
}: {
  disabled: boolean;
  runActive: boolean;
  projectId: string;
  idlePlaceholder?: string;
}) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const interruptButtonRef = useRef<HTMLButtonElement>(null);
  const text = usePromptInputText();
  const skillPicker = useSkillPicker({ projectId, value: text.value, onValueChange: text.setInput, textareaRef });
  const { preferences } = useUserPreferences();

  return (
    <div className="relative w-full min-w-0">
      {skillPicker.menu}
      <button ref={interruptButtonRef} type="submit" hidden disabled={disabled} tabIndex={-1} data-composer-intent="interrupt" />
      <PromptInputTextarea
        ref={textareaRef}
        {...skillPicker.textareaProps}
        disabled={disabled}
        onKeyDown={(event) => {
          skillPicker.textareaProps.onKeyDown(event);
          if (event.defaultPrevented) return;
          const action = composerEnterAction(event.nativeEvent, preferences, runActive);
          if (action === "newline") {
            event.preventDefault();
            insertNewline(event.currentTarget, text.setInput);
          } else if (action === "interrupt") {
            event.preventDefault();
            if (interruptButtonRef.current) event.currentTarget.form?.requestSubmit(interruptButtonRef.current);
          }
        }}
        placeholder={runActive
          ? midRunPlaceholder(preferences)
          : idlePlaceholder}
        rows={1}
        aria-label="Follow-up prompt"
        className="autopr-composer-textarea max-h-50 resize-none px-4 py-3 text-[14px] leading-relaxed"
      />
    </div>
  );
}

function ComposerEnvironmentStatus({
  branch,
  expectedBranch,
  isFetching,
  readFailed,
  onRefresh,
}: {
  branch?: string;
  expectedBranch?: string;
  isFetching: boolean;
  readFailed: boolean;
  onRefresh: () => void;
}) {
  const mismatch = Boolean(branch && expectedBranch && branch !== expectedBranch);
  const warning = mismatch || readFailed;
  const showLoading = isFetching && !branch;
  const label = branch ?? (showLoading ? "Reading branch…" : "Unknown branch");
  const description = mismatch
    ? `The sandbox has ${branch} checked out; this thread expects ${expectedBranch}.`
    : readFailed
      ? `Could not verify the sandbox checkout. Last known branch: ${label}.`
      : `Boat sandbox checkout: ${label}.`;

  return (
    <button
      type="button"
      onClick={onRefresh}
      disabled={isFetching}
      aria-label={`${description} Refresh branch.`}
      title={description}
      className="inline-flex h-7 min-w-0 max-w-full shrink items-center gap-1.5 rounded-[var(--radius-md)] px-2 text-[12.5px] text-muted-foreground transition-colors hover:bg-foreground/[0.05] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/45 disabled:cursor-wait"
    >
      <Sailboat className="size-3.5 shrink-0 opacity-80" aria-hidden="true" />
      <span className="shrink-0">Boat</span>
      <span className="shrink-0 text-muted-foreground/45" aria-hidden="true">·</span>
      <span className={cn("inline-flex min-w-0 items-center gap-1", warning && "text-amber-600 dark:text-amber-400")}>
        {warning ? (
          <CircleAlert className="size-3.5 shrink-0" aria-hidden="true" />
        ) : (
          <GitBranch className="size-3.5 shrink-0 opacity-70" aria-hidden="true" />
        )}
        <span className="min-w-0 truncate font-mono text-[11.5px]">{label}</span>
      </span>
      {showLoading ? <Loader2 className="size-3 shrink-0 animate-spin" aria-hidden="true" /> : null}
    </button>
  );
}

function DiffPromptContextChips({
  contexts,
  onRemove,
}: {
  contexts: DiffPromptContext[];
  onRemove: (id: string) => void;
}) {
  if (contexts.length === 0) return null;

  return contexts.map((context) => (
    <span
      key={context.id}
      className="inline-flex h-7 max-w-full items-center gap-1 rounded-[var(--radius-pill)] border border-[color:color-mix(in_srgb,var(--framer-accent-blue)_24%,transparent)] bg-[color:color-mix(in_srgb,var(--framer-accent-blue)_10%,transparent)] pl-2.5 pr-1 text-[color:var(--framer-accent-blue)]"
      title={`${context.file}:${context.start}-${context.end}`}
    >
      <FileTypeIcon file={context.file} className="size-3.5 shrink-0" />
      <span className="truncate font-mono text-[11px] font-medium">
        {formatDiffPromptContextLabel(context)}
      </span>
      <button
        type="button"
        onClick={() => onRemove(context.id)}
        className="inline-flex size-5 shrink-0 items-center justify-center rounded-full text-current/60 transition-colors hover:bg-[color:color-mix(in_srgb,var(--framer-accent-blue)_15%,transparent)] hover:text-current focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[color:var(--framer-accent-blue)]"
        aria-label={`Remove ${formatDiffPromptContextLabel(context)} from prompt`}
      >
        <X className="size-3" aria-hidden="true" />
      </button>
    </span>
  ));
}

function SideThreadEmptyState() {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-1.5 px-6 text-center">
      <Split className="mb-2 size-6 text-muted-foreground" aria-hidden="true" />
      <p className="text-sm font-medium text-foreground/90">Start a side thread</p>
      <p className="text-[13px] text-muted-foreground">Explore a direction without adding it to this conversation</p>
    </div>
  );
}

function AgentRunIssuePanel({ issue }: { issue: { message: string } | undefined }) {
  if (!issue) {
    return null;
  }

  const message = displayAgentError(issue.message);

  return (
    <div className="mb-4 min-w-0 max-w-full border border-destructive/35 bg-destructive/5 px-3.5 py-3 text-sm text-muted-foreground">
      <p className="break-words [overflow-wrap:anywhere]">{message}</p>
    </div>
  );
}

function ThreadDriveFullPanel({ threadId }: { threadId: string }) {
  const navigate = useNavigate();
  const dismiss = useMutation(api.drive.dismissFull);
  return (
    <div className="mb-4">
      <DriveFullNotice
        action={
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={() => void navigate({ to: ".", search: (prev) => ({ ...prev, settings: "drive" }), replace: true })}
              className="inline-flex h-7 items-center rounded-md border border-border/80 px-2.5 text-xs font-medium text-foreground/85 hover:bg-foreground/[0.05]"
            >
              Open Drive
            </button>
            <button
              type="button"
              aria-label="Dismiss"
              onClick={() => void dismiss({ threadId })}
              className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-foreground/[0.05] hover:text-foreground"
            >
              <X className="size-3.5" aria-hidden="true" />
            </button>
          </div>
        }
      />
    </div>
  );
}

function PullRequestCiFailurePanel({
  pullRequest,
  disabled,
  onFix,
  onDismiss,
}: {
  pullRequest: GithubPullRequestSummary;
  disabled: boolean;
  onFix: () => void;
  onDismiss: () => void;
}) {
  const checks = pullRequest.checks;
  if (!checks || checks.failed <= 0) return null;

  const listed = checks.failedNames.slice(0, 3).join(", ");
  const overflow = checks.failed - Math.min(checks.failedNames.length, 3);
  const details = listed
    ? overflow > 0
      ? `${listed} +${overflow} more`
      : listed
    : `${checks.failed} ${checks.failed === 1 ? "check" : "checks"} failed`;

  return (
    <div
      className="mb-3 flex min-w-0 max-w-full items-center gap-2.5 border border-destructive/35 bg-destructive/5 px-3.5 py-2.5 text-xs"
      role="status"
    >
      <CircleAlert className="size-3.5 shrink-0 text-destructive" aria-hidden="true" />
      <p className="min-w-0 flex-1 truncate text-muted-foreground" title={`CI failed on PR #${pullRequest.number}: ${details}`}>
        <span className="font-medium text-foreground">CI failed on PR #{pullRequest.number}</span>
        {" · "}
        <span>{details}</span>
      </p>
      <button
        type="button"
        disabled={disabled}
        onClick={onFix}
        className="shrink-0 border border-destructive/40 bg-destructive/10 px-2.5 py-1 text-[11px] font-medium text-foreground transition-colors hover:bg-destructive/20 disabled:cursor-not-allowed disabled:opacity-50"
      >
        Fix CI
      </button>
      <button
        type="button"
        onClick={onDismiss}
        aria-label={`Dismiss CI failure notice for PR #${pullRequest.number}`}
        className="inline-flex size-6 shrink-0 items-center justify-center text-muted-foreground transition-colors hover:text-foreground"
      >
        <X className="size-3.5" aria-hidden="true" />
      </button>
    </div>
  );
}

const CONTEXT_RING_RADIUS = 9;
const CONTEXT_RING_CIRCUMFERENCE = 2 * Math.PI * CONTEXT_RING_RADIUS;
function ContextWindowDetails({
  contextTokens,
  contextLimit,
  percentageUsed,
  totalProcessedTokens,
}: {
  contextTokens: number;
  contextLimit: number;
  percentageUsed: number;
  totalProcessedTokens: number;
}) {
  return (
    <>
      <div className="flex items-baseline justify-between gap-3">
        <h3 className="text-[13px] font-semibold text-foreground">Context window</h3>
        <p className="shrink-0 text-[11px] tabular-nums text-muted-foreground">
          {percentageUsed}% · {formatTokens(contextTokens)}/{formatTokens(contextLimit)}
        </p>
      </div>

      <div
        role="progressbar"
        aria-label="Context window used"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percentageUsed}
        className="mt-2 h-1.5 overflow-hidden rounded-full bg-muted"
      >
        <div
          className="h-full rounded-full bg-[color:var(--framer-accent-blue)] transition-[width] duration-300 motion-reduce:transition-none"
          style={{ width: `${percentageUsed}%` }}
        />
      </div>

      <div className="mt-3 flex items-center justify-between gap-3 text-xs">
        <span className="text-muted-foreground">Total processed</span>
        <span className="font-medium tabular-nums text-foreground">
          {formatTokens(totalProcessedTokens)}
        </span>
      </div>

      <p className="mt-3 border-t border-border/60 pt-3 text-xs leading-5 text-muted-foreground">
        Codex automatically compacts its context when needed.
      </p>
    </>
  );
}

function ThreadContextWindowIndicator({
  usage,
  totalProcessedTokens,
  contextLimit,
}: {
  usage: TokenUsage;
  totalProcessedTokens: number;
  contextLimit: number;
}) {
  const hasHoverCapablePointer = useMediaQuery("(hover: hover) and (pointer: fine)");

  if (contextLimit <= 0) {
    return null;
  }

  const contextTokens = contextTokensFromUsage(usage);
  const remainingTokens = Math.max(0, contextLimit - contextTokens);
  const percentageUsed = Math.min(100, Math.round((contextTokens / contextLimit) * 100));
  const ringOffset = CONTEXT_RING_CIRCUMFERENCE * (1 - percentageUsed / 100);
  const accessibleLabel = `Context window: ${percentageUsed}% used, ${formatTokens(remainingTokens)} remaining`;
  const triggerContent = (
    <svg viewBox="0 0 24 24" className="size-6 -rotate-90" aria-hidden="true">
      <circle
        cx="12"
        cy="12"
        r={CONTEXT_RING_RADIUS}
        fill="none"
        stroke="currentColor"
        strokeWidth="3"
        className="text-border/80"
      />
      <circle
        cx="12"
        cy="12"
        r={CONTEXT_RING_RADIUS}
        fill="none"
        stroke="currentColor"
        strokeWidth="3"
        strokeLinecap="round"
        strokeDasharray={CONTEXT_RING_CIRCUMFERENCE}
        strokeDashoffset={ringOffset}
        className="text-[color:var(--framer-accent-blue)] transition-[stroke-dashoffset] duration-300 motion-reduce:transition-none"
      />
    </svg>
  );
  const details = (
    <ContextWindowDetails
      contextTokens={contextTokens}
      contextLimit={contextLimit}
      percentageUsed={percentageUsed}
      totalProcessedTokens={totalProcessedTokens}
    />
  );
  const triggerClassName = "inline-flex size-8 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/45";

  if (hasHoverCapablePointer) {
    return (
      <HoverCard>
        <HoverCardTrigger
          render={<button type="button" />}
          delay={120}
          closeDelay={120}
          aria-label={accessibleLabel}
          className={triggerClassName}
        >
          {triggerContent}
        </HoverCardTrigger>
        <HoverCardContent
          align="end"
          side="top"
          sideOffset={8}
          className="w-[min(16.5rem,calc(100vw-1.5rem))] rounded-[var(--radius-lg)] p-3"
        >
          {details}
        </HoverCardContent>
      </HoverCard>
    );
  }

  return (
    <Popover>
      <PopoverTrigger
        aria-label={accessibleLabel}
        className={triggerClassName}
      >
        {triggerContent}
      </PopoverTrigger>
      <PopoverContent
        align="end"
        side="top"
        sideOffset={8}
        className="w-[min(16.5rem,calc(100vw-1.5rem))] rounded-[var(--radius-lg)] p-3"
      >
        {details}
      </PopoverContent>
    </Popover>
  );
}

function useAgentSessionTokenRequest(agentApi: string) {
  const { getAccessToken } = useAccessToken();
  const getAccessTokenRef = useLatestRef(getAccessToken);

  return useCallback(
    async (
      operation: "start-session" | "access-token",
      clientData?: AgentChatClientInput,
    ) => {
      const workOSAccessToken = await getAccessTokenRef.current();
      const headers = setWorkOSAccessTokenHeader(
        new Headers({ "Content-Type": "application/json" }),
        workOSAccessToken,
      );
      const errorMessage = operation === "start-session"
        ? "Could not start the agent chat."
        : "Could not refresh the agent chat token.";
      const result = await fetchJson<{ publicAccessToken?: string }>(agentApi, {
        method: "POST",
        credentials: "same-origin",
        headers,
        body: JSON.stringify({
          operation,
          ...(operation === "start-session" ? { clientData } : {}),
        }),
        errorMessage,
      });

      if (!result.publicAccessToken) {
        throw new Error(errorMessage);
      }

      return result.publicAccessToken;
    },
    [agentApi],
  );
}

type PromptSendResult = "sent" | "failed" | "superseded";

type ThreadChatQueueProps = {
  queuedPrompts: QueuedPrompt[];
  setQueuedPrompts: Dispatch<SetStateAction<QueuedPrompt[]>>;
};

function ExistingSessionThreadChat(props: ThreadChatProps & ThreadChatQueueProps) {
  const agentApi = threadApi(props.projectId, props.threadId, "/agent");
  const requestAgentSessionToken = useAgentSessionTokenRequest(agentApi);
  const [publicAccessToken, setPublicAccessToken] = useState<string>();
  const retryAttemptRef = useRef(0);

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    let wakeRetry: (() => void) | undefined;

    const waitForRetry = (delay: number) => new Promise<void>((resolve) => {
      const settle = () => {
        clearTimeout(retryTimer);
        controller.signal.removeEventListener("abort", settle);
        wakeRetry = undefined;
        resolve();
      };
      const retryTimer = setTimeout(settle, delay);
      wakeRetry = settle;
      controller.signal.addEventListener("abort", settle);
    });

    const loadToken = async (): Promise<void> => {
      try {
        const token = await requestAgentSessionToken("access-token");
        if (!cancelled) {
          retryAttemptRef.current = 0;
          setPublicAccessToken(token);
        }
      } catch (tokenError) {
        if (cancelled) return;
        console.error("Failed to hydrate Trigger.dev chat session", tokenError);
        const delay = triggerSessionReconnectDelayMs(retryAttemptRef.current);
        retryAttemptRef.current += 1;
        await waitForRetry(delay);
        if (!cancelled) await loadToken();
      }
    };

    const retryNow = () => wakeRetry?.();

    void loadToken();
    globalThis.addEventListener?.("online", retryNow);

    return () => {
      cancelled = true;
      controller.abort();
      globalThis.removeEventListener?.("online", retryNow);
    };
  }, [requestAgentSessionToken]);

  return (
    <ThreadChatRuntime
      key={publicAccessToken ?? "waiting-for-session-token"}
      {...props}
      disabled={props.disabled || !publicAccessToken}
      initialSessionToken={publicAccessToken}
      resumeSession={Boolean(publicAccessToken)}
      usingSessionTransport
    />
  );
}

export function ThreadChat(threadChatProps: ThreadChatProps) {
  const [queuedPrompts, setQueuedPrompts] = useState<QueuedPrompt[]>([]);
  const props = { ...threadChatProps, queuedPrompts, setQueuedPrompts };
  const usingSessionTransport = shouldUseTriggerSessionTransport({
    sessionCreatedAt: props.thread?.triggerSessionCreatedAt,
    currentRunId: props.currentRunId,
    currentRunTransport: props.thread?.currentRunTransport,
  });

  if (!usingSessionTransport) {
    return (
      <ThreadChatRuntime
        key="task-transport"
        {...props}
        usingSessionTransport={false}
      />
    );
  }

  return <ExistingSessionThreadChat key="session-transport" {...props} />;
}

function ThreadChatRuntime({
  projectId,
  threadId,
  currentRunId,
  initialMessages,
  lastReplyPersisted,
  initialPrompt,
  initialProvider,
  initialModel,
  initialReasoningEffort,
  disabled,
  modelConnectionIssue,
  diffPanelOpen,
  diffDeepLink,
  demoRecordingExperimentEnabled,
  onDiffPanelOpenChange,
  onDiffCountChange,
  thread,
  gitStatusEnabled,
  variant = "main",
  usingSessionTransport,
  initialSessionToken,
  resumeSession = false,
  queuedPrompts,
  setQueuedPrompts,
}: ThreadChatProps & ThreadChatQueueProps & {
  usingSessionTransport: boolean;
  initialSessionToken?: string;
  resumeSession?: boolean;
}) {
  const activeRunIdRef = useRef(currentRunId);
  const previousRunIdRef = useRef(currentRunId);
  const {
    startedAt: activeRunStartedAt,
    startedAtRef: activeRunStartedAtRef,
    startNewRun,
    ensureRunStarted,
    clearRun,
  } = useActiveRunTimer();
  const resumedRunIdsRef = useRef<Set<string>>(null!);
  resumedRunIdsRef.current ??= new Set<string>();
  const composerDockRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const dock = composerDockRef.current;
    const panel = dock?.parentElement;
    if (!dock || !panel || typeof ResizeObserver === "undefined") return;
    panel.style.setProperty("--composer-dock-height", `${dock.offsetHeight}px`);
    const observer = new ResizeObserver(() => {
      panel.style.setProperty("--composer-dock-height", `${dock.offsetHeight}px`);
    });
    observer.observe(dock);
    return () => observer.disconnect();
  }, []);
  const sessionResumeRequestedRef = useRef(false);
  const sessionStopRequestedRef = useRef(false);
  const sessionTurnCompletedRef = useRef(false);
  const sessionReconnectAttemptRef = useRef(0);
  const sessionReconnectTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const sessionWasLiveRef = useRef(Boolean(thread?.isLive));
  const sessionThreadStateRef = useLatestRef({
    isLive: Boolean(thread?.isLive),
    lastEventId: thread?.triggerSessionLastEventId as string | undefined,
  });
  const hasAutoSubmittedInitialPromptRef = useRef(false);
  const pendingStopRef = useRef<Promise<void> | null>(null);
  const pendingDemoSaveRef = useRef<Promise<boolean> | null>(null);
  const changedFileRequestRef = useRef(0);
  const workspaceDiffRequestRef = useRef(0);
  const [diffPromptContexts, setDiffPromptContexts] = useState<DiffPromptContext[]>([]);
  const [workspaceDiffEntries, setWorkspaceDiffEntries] = useState<ThreadDiffEntry[]>([]);
  const [workspaceDiffLoadingFile, setWorkspaceDiffLoadingFile] = useState<string>();
  const [workspaceDiffError, setWorkspaceDiffError] = useState<Error>();
  const [diffPanelMaximized, setDiffPanelMaximized] = useState(false);
  const [selectedDiffLink, setSelectedDiffLink] = useState<ThreadDiffDeepLink | undefined>();
  const [pullRequestLinkState, setPullRequestLink] = useState<ThreadPullRequestLink & { threadId: string }>();
  const pullRequestLink = pullRequestLinkState?.threadId === threadId ? pullRequestLinkState : undefined;
  const project = useConvexQuery(api.projects.get, variant === "side" ? "skip" : { projectId });
  const [dismissedCiFailureKey, setDismissedCiFailureKey] = useState<string>();
  const composerGitStatusQuery = useThreadGitStatus({
    projectId,
    threadId,
    thread,
    enabled: gitStatusEnabled,
  });
  const addDiffPromptContext = useCallback((context: DiffPromptContext) => {
    setDiffPromptContexts((current) => current.some((item) => item.id === context.id)
      ? current
      : [...current, context]);
  }, []);
  const removeDiffPromptContext = useCallback((id: string) => {
    setDiffPromptContexts((current) => current.filter((context) => context.id !== id));
  }, []);
  const { modelOptions, modelsLoaded } = useModelProviders(true);
  const [selectedModelChoice, setSelectedModelChoice] = useState<string | undefined>(() =>
    initialProvider && initialModel ? agentModelKey({ provider: initialProvider, modelId: initialModel }) : undefined,
  );
  const setAgentModelSelection = useMutation(api.threads.setAgentModelSelection);
  const selectedModel = useMemo(() => {
    const requested = modelOptions.find((option) => option.key === selectedModelChoice)
      ?? (initialModel ? { provider: initialProvider ?? "openai-codex" as const, modelId: initialModel } : undefined);
    return selectAgentModel(modelOptions, requested);
  }, [initialModel, initialProvider, modelOptions, selectedModelChoice]);
  const [selectedReasoningEffortChoice, setSelectedReasoningEffortChoice] = useState<CodexReasoningEffort | undefined>(
    initialReasoningEffort,
  );
  const [pendingDemoEnabled, setPendingDemoEnabled] = useState<boolean | undefined>();
  const [demoSaving, setDemoSaving] = useState(false);
  const imageUploads = usePromptImageUploadManager();
  const selectedReasoningEfforts = useMemo(() => getProjectReasoningEfforts(selectedModel), [selectedModel]);
  const selectedReasoningEffort = selectAgentReasoningEffort(selectedModel, selectedReasoningEffortChoice);
  const setDemoEnabled = useMutation(api.threads.setDemoEnabled);
  const { getAccessToken: getWorkOSAccessToken } = useAccessToken();
  const getWorkOSAccessTokenRef = useLatestRef(getWorkOSAccessToken);

  const handleModelSelectionChange = useCallback((value: string) => {
    const model = modelOptions.find((option) => option.key === value);
    if (!model) return;

    setSelectedModelChoice(value);
    void setAgentModelSelection({
      threadId,
      provider: model.provider,
      model: model.modelId,
    }).catch((selectionError) => {
      console.error("Could not save the thread model selection", selectionError);
    });
  }, [modelOptions, setAgentModelSelection, threadId]);

  useLayoutEffect(() => {
    if (!usingSessionTransport && currentRunId) {
      activeRunIdRef.current = currentRunId;
    }
  });

  const agentApi = threadApi(projectId, threadId, "/agent");

  const getRunStreamApi = useCallback(
    (runId: string) => `${agentApi}/${encodeURIComponent(runId)}/stream`,
    [agentApi],
  );

  const getRunApi = useCallback(
    (runId: string) => `${agentApi}/${encodeURIComponent(runId)}`,
    [agentApi],
  );

  const requestAgentSessionToken = useAgentSessionTokenRequest(agentApi);

  const sessionFetch = useCallback(
    async (url: string, init: RequestInit, context: { endpoint: "in" | "out" }) => {
      if (context.endpoint === "out") {
        return await globalThis.fetch(url, init);
      }

      const workOSAccessToken = await getWorkOSAccessTokenRef.current();
      const headers = new Headers(init.headers);
      headers.set(AGENT_CHAT_OPERATION_HEADER, "append");
      setWorkOSAccessTokenHeader(headers, workOSAccessToken);

      return await globalThis.fetch(agentApi, {
        ...init,
        headers,
        credentials: "same-origin",
      });
    },
    [agentApi],
  );

  const handleSessionTransportEvent = useCallback(
    (event: ChatTransportEvent) => {
      if (event.chatId !== threadId) {
        return;
      }

      if (
        event.type === "message-sent" &&
        (event.source === "submit-message" || event.source === "regenerate-message")
      ) {
        sessionStopRequestedRef.current = false;
        sessionTurnCompletedRef.current = false;
        sessionReconnectAttemptRef.current = 0;
        startNewRun(event.timestamp);
      } else if (event.type === "stream-connected" || event.type === "first-chunk") {
        sessionReconnectAttemptRef.current = 0;
      } else if (event.type === "turn-completed") {
        sessionTurnCompletedRef.current = true;
        sessionReconnectAttemptRef.current = 0;
        if (sessionReconnectTimerRef.current) {
          clearTimeout(sessionReconnectTimerRef.current);
          sessionReconnectTimerRef.current = undefined;
        }
        activeRunIdRef.current = undefined;
        clearRun();
      }
    },
    [clearRun, startNewRun, threadId],
  );

  const sessionClientData = useMemo<AgentChatClientInput>(
    () => ({
      ...(selectedModel ? { provider: selectedModel.provider, model: selectedModel.modelId } : {}),
      ...(selectedReasoningEffort ? { reasoningEffort: selectedReasoningEffort } : {}),
    }),
    [selectedModel, selectedReasoningEffort],
  );

  const sessionTransport = useTriggerChatTransport({
    task: AGENT_CHAT_TASK_ID,
    clientData: sessionClientData,
    sessions: initialSessionToken
      ? {
          [threadId]: triggerSessionHydration(
            initialSessionToken,
            thread?.triggerSessionLastEventId,
          ),
        }
      : undefined,
    accessToken: async () =>
      await requestAgentSessionToken("access-token"),
    startSession: async ({ clientData }) => ({
      publicAccessToken: await requestAgentSessionToken(
        "start-session",
        clientData as AgentChatClientInput,
      ),
    }),
    fetch: sessionFetch,
    onEvent: handleSessionTransportEvent,
  });
  const [sessionReconnectTick, setSessionReconnectTick] = useState(0);

  const handleChatSendMessage = useCallback((response: Response) => {
    const triggerRunId = response.headers.get(TRIGGER_RUN_ID_HEADER);
    if (triggerRunId) {
      activeRunIdRef.current = triggerRunId;
      resumedRunIdsRef.current.add(triggerRunId);
      ensureRunStarted(Date.now());
    }
  }, [ensureRunStarted]);

  const handleChatEnd = useCallback(() => {
    activeRunIdRef.current = undefined;
    clearRun();
  }, [clearRun]);

  const prepareReconnectToStreamRequest = useCallback<PrepareReconnectToStreamRequest>(
    (options) => {
      const runId = activeRunIdRef.current;

      if (!runId) {
        throw new Error("No active Trigger.dev run ID found");
      }

      return {
        ...options,
        api: getRunStreamApi(runId),
      };
    },
    [getRunStreamApi],
  );

  const taskTransport = useMemo(
    () => usingSessionTransport ? undefined : new TriggerChatTransport<UIMessage>({
        api: agentApi,
        onChatSendMessage: handleChatSendMessage,
        onChatEnd: handleChatEnd,
        prepareSendMessagesRequest: async (options) => {
          await getWorkOSAccessToken();

          return {
            api: options.api,
            body: {
              message: options.messages[options.messages.length - 1],
              ...sessionClientData,
            },
            headers: options.headers,
            credentials: options.credentials,
          };
        },
        prepareReconnectToStreamRequest,
      }),
    [
      agentApi,
      handleChatEnd,
      handleChatSendMessage,
      prepareReconnectToStreamRequest,
      getWorkOSAccessToken,
      sessionClientData,
      usingSessionTransport,
    ],
  );
  const selectedTransport = taskTransport ?? sessionTransport;
  const transport = useMemo(
    () => new UIMessageStreamProtocolTransport<UIMessage>(selectedTransport),
    [selectedTransport],
  );

  const { messages, setMessages, sendMessage, resumeStream, status, stop, error, clearError } = useChat<UIMessage>({
    id: threadId,
    messages: initialMessages,
    transport,
    resume: usingSessionTransport && resumeSession,
    experimental_throttle: 50,
    onError: (chatError) => {
      if (!isExpectedStreamAbort(chatError)) {
        console.error("Agent chat stream failed", chatError);
      }
    },
  });
  const serverStreaming = usingSessionTransport
    ? Boolean(thread?.isLive)
    : Boolean(currentRunId);
  const allowPersistedPartRemoval = status === "ready" && !serverStreaming;
  const firstUserTitleMessage = useMemo(
    () => firstUserMessageForTitle(messages),
    [messages],
  );
  const [titleGenerationRetry, setTitleGenerationRetry] = useState({
    threadId,
    attempt: 0,
  });
  const titleGenerationAttempt = titleGenerationRetry.threadId === threadId
    ? titleGenerationRetry.attempt
    : 0;

  useEffect(() => {
    if (
      !shouldRequestThreadMetadata({
        title: thread?.title,
        featureBranch: thread?.featureBranch,
        threadId,
        worktreeStatus: thread?.worktreeStatus,
      })
      || !firstUserTitleMessage
      || titleGenerationAttempt >= MAX_THREAD_TITLE_ATTEMPTS
    ) {
      return;
    }

    const controller = new AbortController();
    const retryTimer = setTimeout(() => {
      void requestGeneratedThreadTitle({
        projectId,
        threadId,
        message: firstUserTitleMessage,
        signal: controller.signal,
      }).catch((titleError) => {
        if (controller.signal.aborted) return;

        console.error("Could not generate the thread title", {
          message: titleError instanceof Error ? titleError.message : String(titleError),
          attempt: titleGenerationAttempt + 1,
        });
        setTitleGenerationRetry({
          threadId,
          attempt: titleError instanceof ThreadTitleRequestError && !titleError.retryable
            ? MAX_THREAD_TITLE_ATTEMPTS
            : titleGenerationAttempt + 1,
        });
      });
    }, threadTitleRetryDelayMs(titleGenerationAttempt));

    return () => {
      clearTimeout(retryTimer);
      controller.abort();
    };
  }, [
    firstUserTitleMessage,
    projectId,
    thread?.title,
    thread?.featureBranch,
    threadId,
    thread?.worktreeStatus,
    titleGenerationAttempt,
  ]);

  useEffect(() => {
    setMessages((currentMessages) => {
      const currentMessagesById = new Map(
        currentMessages.map((message) => [message.id, message])
      );
      const mergedMessages: UIMessage[] = [];
      const mergedMessageIds = new Set<string>();

      for (const persistedMessage of initialMessages) {
        const currentMessage = currentMessagesById.get(persistedMessage.id);

        if (!currentMessage) {
          mergedMessages.push(persistedMessage);
          mergedMessageIds.add(persistedMessage.id);
          continue;
        }

        const nextMetadata = persistedMessage.metadata ?? currentMessage.metadata;
        const nextParts = currentMessage.role === "assistant"
          ? mergePersistedAssistantParts(currentMessage.parts, persistedMessage.parts, {
            allowPersistedRemoval: allowPersistedPartRemoval,
          })
          : persistedMessage.parts.length > currentMessage.parts.length
            ? persistedMessage.parts
            : currentMessage.parts;

        if (nextMetadata === currentMessage.metadata && nextParts === currentMessage.parts) {
          mergedMessages.push(currentMessage);
          mergedMessageIds.add(currentMessage.id);
          continue;
        }

        mergedMessages.push({
          ...currentMessage,
          metadata: nextMetadata,
          parts: nextParts,
        });
        mergedMessageIds.add(currentMessage.id);
      }

      for (const message of currentMessages) {
        if (!mergedMessageIds.has(message.id)) {
          mergedMessages.push(message);
        }
      }

      if (
        mergedMessages.length === currentMessages.length &&
        mergedMessages.every((message, index) => message === currentMessages[index])
      ) {
        return currentMessages;
      }

      return mergedMessages;
    });
  }, [allowPersistedPartRemoval, initialMessages, setMessages]);
  const lastMessage = messages.at(-1);
  const lastPersistedMessage = initialMessages.at(-1);
  const hasPersistedLastAssistantMessage = lastReplyPersisted
    ?? (lastPersistedMessage?.role === "assistant" && lastPersistedMessage.parts.length > 0);
  const worktreePath = thread?.worktreePath;
  const persistedDiffEntries = useMemo(() => extractThreadDiffEntries(messages).map((entry) => ({
    ...entry,
    file: repoRelativePath(entry.file, worktreePath),
  })), [messages, worktreePath]);
  const composerGitStatus = composerGitStatusQuery.data ?? thread?.gitStatus;
  const [diffScopeState, setDiffScopeState] = useState<{ threadId: string; scope: ThreadDiffScope }>();
  const diffScope: ThreadDiffScope = diffScopeState?.threadId === threadId ? diffScopeState.scope : { kind: "branch" };
  const setDiffScope = useCallback((scope: ThreadDiffScope) => setDiffScopeState({ threadId, scope }), [threadId]);
  const { autoRefresh: diffAutoRefresh } = usePierreDiffPreferences();
  const finishedToolCalls = useMemo(() => countFinishedToolCalls(messages), [messages]);
  const threadDiff = useThreadDiff({
    projectId,
    threadId,
    scope: diffScope,
    enabled: gitStatusEnabled && Boolean(composerGitStatus?.isRepo),
    watching: diffPanelOpen,
    autoRefresh: diffAutoRefresh,
    changeKey: `${thread?.gitStatusInvalidatedAt ?? 0}:${finishedToolCalls}`,
  });
  const toolDiffEntries = useMemo(() => [
    ...persistedDiffEntries,
    ...workspaceDiffEntries.filter((workspaceEntry) =>
      !persistedDiffEntries.some((entry) => entry.file === workspaceEntry.file)
    ),
  ], [persistedDiffEntries, workspaceDiffEntries]);
  const scopedDiffEntries = threadDiff.diff?.entries;
  const diffEntries = useMemo(() => {
    if (diffScope.kind !== "branch") return scopedDiffEntries ?? [];
    const branchEntries = scopedDiffEntries ?? [];
    const branchFiles = new Set(branchEntries.map((entry) => entry.file));
    return [...branchEntries, ...toolDiffEntries.filter((toolEntry) => !branchFiles.has(toolEntry.file))];
  }, [diffScope.kind, scopedDiffEntries, toolDiffEntries]);
  const openChangedFile = useCallback((file: ThreadChangedFile) => {
    changedFileRequestRef.current += 1;
    setSelectedDiffLink({
      entryId: file.entry.id,
      file: file.entry.file,
      requestId: changedFileRequestRef.current,
    });
    setDiffScope({ kind: "branch" });
    onDiffPanelOpenChange(true);
  }, [onDiffPanelOpenChange, setDiffScope]);
  const handleSelectChangedFile = useCallback(async (file: ThreadChangedFileSummary) => {
    if (file.changedFile) {
      workspaceDiffRequestRef.current += 1;
      setWorkspaceDiffLoadingFile(undefined);
      openChangedFile(file.changedFile);
      return;
    }

    const requestId = workspaceDiffRequestRef.current + 1;
    workspaceDiffRequestRef.current = requestId;
    setWorkspaceDiffLoadingFile(file.file);
    setWorkspaceDiffError(undefined);

    try {
      const diff = await fetchThreadGitFileDiff({ projectId, threadId, file: file.file });
      if (workspaceDiffRequestRef.current !== requestId) return;

      const latestAssistantMessage = messages.findLast((message) => message.role === "assistant");
      const entry: ThreadDiffEntry = {
        id: `workspace:${diff.file}`,
        messageId: latestAssistantMessage?.id ?? "workspace",
        partIndex: -1,
        turn: messages.length,
        tool: "edit",
        file: diff.file,
        patch: diff.patch,
        additions: file.additions,
        deletions: file.deletions,
        status: diff.status,
        diff: {
          renderer: "pierre",
          patch: diff.patch,
          patchOmitted: diff.patchOmitted,
          status: diff.status,
        },
      };

      setWorkspaceDiffEntries((current) => [
        ...current.filter((candidate) => candidate.id !== entry.id),
        entry,
      ]);
      openChangedFile({ entry, additions: file.additions, deletions: file.deletions });
    } catch (diffError) {
      if (workspaceDiffRequestRef.current !== requestId) return;
      setWorkspaceDiffError(diffError instanceof Error
        ? diffError
        : new Error("Could not open the file diff."));
    } finally {
      if (workspaceDiffRequestRef.current === requestId) {
        setWorkspaceDiffLoadingFile(undefined);
      }
    }
  }, [messages, openChangedFile, projectId, threadId]);
  useEffect(() => {
    onDiffCountChange(diffEntries.length);
  }, [diffEntries.length, onDiffCountChange]);

  useEffect(() => {
    const isLive = Boolean(thread?.isLive);

    if (!isLive) {
      sessionResumeRequestedRef.current = false;
      sessionStopRequestedRef.current = false;
      sessionTurnCompletedRef.current = false;
      sessionReconnectAttemptRef.current = 0;
      if (sessionReconnectTimerRef.current) {
        clearTimeout(sessionReconnectTimerRef.current);
        sessionReconnectTimerRef.current = undefined;
      }
    } else if (!sessionWasLiveRef.current) {
      sessionTurnCompletedRef.current = false;
      sessionReconnectAttemptRef.current = 0;
    }

    sessionWasLiveRef.current = isLive;
  }, [thread?.isLive]);

  useEffect(() => {
    if (
      !usingSessionTransport ||
      !resumeSession ||
      !thread?.isLive ||
      (status !== "ready" && status !== "error") ||
      sessionResumeRequestedRef.current ||
      sessionStopRequestedRef.current ||
      sessionTurnCompletedRef.current ||
      sessionReconnectTimerRef.current
    ) {
      return;
    }

    let cancelled = false;
    const delay = triggerSessionReconnectDelayMs(
      sessionReconnectAttemptRef.current,
    );
    sessionReconnectAttemptRef.current += 1;
    sessionReconnectTimerRef.current = setTimeout(() => {
      sessionReconnectTimerRef.current = undefined;
      sessionResumeRequestedRef.current = true;

      if (status === "error") {
        const currentSession = sessionTransport.getSession(threadId);
        if (currentSession) {
          sessionTransport.setSession(threadId, {
            ...currentSession,
            lastEventId: thread?.triggerSessionLastEventId,
            isStreaming: true,
          });
        }
        setMessages((currentMessages) =>
          restorePersistedAssistantTail(currentMessages, initialMessages)
        );
        clearError();
      }

      const currentSession = sessionTransport.getSession(threadId);
      if (currentSession) {
        sessionTransport.setSession(threadId, {
          ...currentSession,
          isStreaming: true,
        });
      }

      void runTriggerSessionReconnectAttempt({
        resume: resumeStream,
        isSessionLive: () => sessionThreadStateRef.current.isLive,
        isTurnCompleted: () => sessionTurnCompletedRef.current,
      }).then(({ error: resumeError, shouldRetry }) => {
        sessionResumeRequestedRef.current = false;

        if (cancelled) {
          return;
        }

        if (resumeError) {
          console.error("Failed to resume Trigger.dev chat session", resumeError);
        }

        if (shouldRetry) {
          clearError();
          setSessionReconnectTick((tick) => tick + 1);
        }
      });
    }, delay);

    return () => {
      cancelled = true;
      if (sessionReconnectTimerRef.current) {
        clearTimeout(sessionReconnectTimerRef.current);
        sessionReconnectTimerRef.current = undefined;
      }
    };
  }, [
    clearError,
    resumeSession,
    resumeStream,
    initialMessages,
    sessionReconnectTick,
    sessionTransport,
    setMessages,
    status,
    thread?.triggerSessionLastEventId,
    thread?.isLive,
    threadId,
    usingSessionTransport,
  ]);

  useEffect(() => {
    if (
      usingSessionTransport ||
      !currentRunId ||
      (status !== "ready" && status !== "error") ||
      resumedRunIdsRef.current.has(currentRunId)
    ) {
      return;
    }

    resumedRunIdsRef.current.add(currentRunId);

    if (hasPersistedLastAssistantMessage) {
      activeRunIdRef.current = undefined;
      return;
    }

    void resumeStream();
  }, [
    currentRunId,
    hasPersistedLastAssistantMessage,
    resumeStream,
    status,
    usingSessionTransport,
  ]);

  const busy = status === "submitted" || status === "streaming";
  const idle = status === "ready" || status === "error";
  const ready = idle && !disabled && !serverStreaming;
  useEffect(() => {
    const previousRunId = previousRunIdRef.current;
    previousRunIdRef.current = currentRunId;

    if (serverStreaming || busy) {
      if (!usingSessionTransport && currentRunId && previousRunId && currentRunId !== previousRunId) {
        startNewRun(Date.now());
      } else {
        ensureRunStarted(Date.now());
      }
      return;
    }

    if (usingSessionTransport || !activeRunIdRef.current) {
      clearRun();
    }
  }, [busy, clearRun, currentRunId, ensureRunStarted, serverStreaming, startNewRun, usingSessionTransport]);

  const stopGeneration = useCallback(() => {
    const runId = activeRunIdRef.current;
    const assistantMessage = busy ? messages.findLast((message) => message.role === "assistant") : undefined;
    const runStartedAt = activeRunStartedAtRef.current;
    const runCompletedAt = Date.now();
    const assistantMetadata =
      assistantMessage && runStartedAt !== undefined
        ? withAssistantRunMetadata(assistantMessage.metadata, {
            startedAt: runStartedAt,
            completedAt: runCompletedAt,
            durationSeconds: Math.max(0, Math.round((runCompletedAt - runStartedAt) / 1000)),
          })
        : assistantMessage?.metadata;

    if (usingSessionTransport) {
      sessionStopRequestedRef.current = true;
    }
    const sessionStop = usingSessionTransport
      ? sessionTransport.stopGeneration(threadId)
      : null;

    try {
      stop();
    } catch (stopError) {
      if (!isExpectedStreamAbort(stopError)) {
        throw stopError;
      }
    }

    clearError();
    clearRun();

    if (assistantMessage && assistantMetadata !== assistantMessage.metadata) {
      setMessages((currentMessages) =>
        currentMessages.map((message) =>
          message.id === assistantMessage.id
            ? { ...message, metadata: assistantMetadata }
            : message
        )
      );
    }

    if (sessionStop) {
      const stopPromise = sessionStop
        .then(() => undefined)
        .catch((stopError) => {
          console.error("Failed to stop Trigger.dev chat session", stopError);
        })
        .finally(() => {
          if (pendingStopRef.current === stopPromise) {
            pendingStopRef.current = null;
          }
        });

      pendingStopRef.current = stopPromise;
      return;
    }

    if (!runId) {
      return;
    }

    activeRunIdRef.current = undefined;

    const stopPromise = fetch(getRunApi(runId), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        assistantMessage: assistantMessage
          ? {
              id: assistantMessage.id,
              parts: assistantMessage.parts,
              metadata: assistantMetadata,
            }
          : undefined,
      }),
    })
      .then((response) => {
        if (!response.ok) {
          throw new Error(`Failed to cancel Trigger.dev run: ${response.status}`);
        }
      })
      .catch((cancelError) => {
        console.error("Failed to cancel Trigger.dev run", cancelError);
      })
      .finally(() => {
        if (pendingStopRef.current === stopPromise) {
          pendingStopRef.current = null;
        }
      });

    pendingStopRef.current = stopPromise;
  }, [
    busy,
    clearError,
    getRunApi,
    messages,
    sessionTransport,
    clearRun,
    setMessages,
    stop,
    threadId,
    usingSessionTransport,
  ]);
  const toggleDemoEnabled = useCallback(async () => {
    const optimisticDemoEnabled = pendingDemoEnabled ?? Boolean(thread?.demoEnabled);

    if (!demoRecordingExperimentEnabled && !optimisticDemoEnabled) {
      return;
    }

    const nextDemoEnabled = !optimisticDemoEnabled;
    setPendingDemoEnabled(nextDemoEnabled);
    setDemoSaving(true);

    const savePromise = setDemoEnabled({ threadId, demoEnabled: nextDemoEnabled })
      .then(() => true)
      .catch((toggleError) => {
        setPendingDemoEnabled(undefined);
        console.error("Failed to update demo mode", toggleError);
        return false;
      });
    pendingDemoSaveRef.current = savePromise;

    try {
      await savePromise;
    } finally {
      if (pendingDemoSaveRef.current === savePromise) {
        pendingDemoSaveRef.current = null;
      }
      setDemoSaving(false);
    }
  }, [demoRecordingExperimentEnabled, pendingDemoEnabled, setDemoEnabled, thread?.demoEnabled, threadId]);
  const activeAssistantMessageId = (busy || serverStreaming) && lastMessage?.role === "assistant"
    ? lastMessage.id
    : undefined;
  const activeComputerActivityKey = useMemo(
    () => activeThreadComputerActivityKey(messages, activeAssistantMessageId),
    [activeAssistantMessageId, messages],
  );
  const awaitingAgentResponse = status === "submitted" && !activeAssistantMessageId;
  const subAgentActivity = useMemo(
    () => latestSubAgentActivity(messages),
    [messages],
  );
  const currentContextUsage = useMemo(() => {
    const latestAssistantWithUsage = messages.findLast((message) =>
      message.role === "assistant" && getAssistantContextUsage(message.metadata) !== null
    );

    return getAssistantContextUsage(latestAssistantWithUsage?.metadata) ?? {
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
    };
  }, [messages]);
  const threadTotalProcessedTokens = useMemo(() => {
    return messages.reduce((total, message) => {
      if (message.role !== "assistant") {
        return total;
      }

      return total + (getAssistantRunUsage(message.metadata)?.totalTokens ?? 0);
    }, 0);
  }, [messages]);
  const selectedModelContextLimit = getAgentContextLimit(selectedModel);

  useEffect(() => {
    if (
      selectedModelChoice &&
      modelsLoaded &&
      !modelOptions.some((option) => option.key === selectedModelChoice)
    ) {
      setSelectedModelChoice(undefined);
    }
  }, [modelsLoaded, modelOptions, selectedModelChoice]);

  const sendingPromptRef = useRef(false);
  const [sendingPrompt, setSendingPrompt] = useState(false);

  const preparePrompt = useCallback(async (
    nextMessage: string,
    files: PromptInputMessage["files"],
    accept: () => boolean,
  ): Promise<PromptSendResult> => {
    if ((!nextMessage && files.length === 0) || disabled || serverStreaming) {
      return "failed";
    }

    if (pendingStopRef.current) {
      await pendingStopRef.current;
    }

    const pendingDemoSave = pendingDemoSaveRef.current;
    if (pendingDemoSave && !(await pendingDemoSave)) {
      return "failed";
    }

    if (status !== "ready" && status !== "error") {
      return "failed";
    }

    const hasFiles = files.length > 0;

    const uploadedFiles = hasFiles ? await imageUploads.resolveMessageImages(files) : [];

    if (uploadedFiles.length === 0 && !nextMessage) {
      return "failed";
    }

    if (!accept()) {
      return "superseded";
    }

    clearError();
    startNewRun(Date.now());
    if (uploadedFiles.length === 0) {
      await sendMessage({ text: nextMessage });
    } else if (nextMessage) {
      await sendMessage({ text: nextMessage, files: uploadedFiles });
    } else {
      await sendMessage({ files: uploadedFiles });
    }
    return "sent";
  }, [clearError, disabled, imageUploads, sendMessage, serverStreaming, startNewRun, status]);

  const sendPrompt = useCallback(async (
    text: string,
    files: PromptInputMessage["files"],
    contexts: DiffPromptContext[],
    accept: () => boolean = () => true,
  ): Promise<PromptSendResult> => {
    if (sendingPromptRef.current) return "failed";
    sendingPromptRef.current = true;
    setSendingPrompt(true);
    let accepted = false;

    try {
      return await preparePrompt(appendDiffPromptContexts(text, contexts), files, () => {
        if (!accept()) return false;
        accepted = true;
        const sentContexts = new Set(contexts);
        setDiffPromptContexts((current) => current.filter((context) => !sentContexts.has(context)));
        return true;
      });
    } catch (sendError) {
      if (accepted) throw sendError;
      return "failed";
    } finally {
      sendingPromptRef.current = false;
      setSendingPrompt(false);
    }
  }, [preparePrompt]);

  const submitMessage = useCallback(async (message: string | PromptInputMessage) => {
    const text = typeof message === "string" ? message : message.text;
    const files = typeof message === "string" ? [] : message.files;
    await sendPrompt(text, files, diffPromptContexts);
  }, [diffPromptContexts, sendPrompt]);

  const runActive = busy || serverStreaming || sendingPrompt;
  const [pausedPromptId, setPausedPromptId] = useState<string>();
  const queuedPromptsRef = useLatestRef(queuedPrompts);
  const serverStreamingRef = useLatestRef(serverStreaming);

  const handleComposerSubmit = useCallback((message: PromptInputMessage, event: FormEvent<HTMLFormElement>) => {
    if (!message.text.trim() && message.files.length === 0 && diffPromptContexts.length === 0) {
      return;
    }

    const interrupt = isInterruptSubmit(event);
    const prompt = { id: crypto.randomUUID(), text: message.text, files: message.files, contexts: diffPromptContexts };
    setQueuedPrompts((current) => interrupt ? [prompt, ...current] : [...current, prompt]);
    setDiffPromptContexts([]);
    setPausedPromptId(undefined);
    if (interrupt && (busy || serverStreaming)) stopGeneration();
    if (status === "error" && !busy) clearError();
  }, [busy, clearError, diffPromptContexts, serverStreaming, setQueuedPrompts, status, stopGeneration]);

  const removeQueuedPrompt = useCallback((id: string) => {
    setQueuedPrompts((current) => current.filter((prompt) => prompt.id !== id));
  }, [setQueuedPrompts]);

  const editQueuedPrompt = useCallback((prompt: QueuedPrompt) => {
    setDiffPromptContexts((current) => [
      ...prompt.contexts,
      ...current.filter((context) => !prompt.contexts.some((restored) => restored.id === context.id)),
    ]);
    removeQueuedPrompt(prompt.id);
  }, [removeQueuedPrompt]);

  const dispatchQueuedPrompt = useCallback(async (prompt: QueuedPrompt) => {
    const result = await sendPrompt(prompt.text, prompt.files, prompt.contexts, () => {
      if (serverStreamingRef.current || queuedPromptsRef.current[0]?.id !== prompt.id) return false;
      removeQueuedPrompt(prompt.id);
      return true;
    }).catch(() => "sent" as const);
    if (result === "failed") setPausedPromptId(prompt.id);
  }, [removeQueuedPrompt, sendPrompt]);

  const sendQueuedPromptNow = useCallback((id: string) => {
    const prompt = queuedPrompts.find((item) => item.id === id);
    if (!prompt) return;

    setPausedPromptId(undefined);
    setQueuedPrompts((current) => [prompt, ...current.filter((item) => item.id !== id)]);
    if (busy || serverStreaming) {
      stopGeneration();
    } else if (status === "error") {
      clearError();
    }
  }, [busy, clearError, queuedPrompts, serverStreaming, setQueuedPrompts, status, stopGeneration]);

  const nextQueuedPrompt = queuedPrompts[0];
  useLayoutEffect(() => {
    if (status !== "ready" || runActive || disabled || !nextQueuedPrompt || nextQueuedPrompt.id === pausedPromptId) return;
    void dispatchQueuedPrompt(nextQueuedPrompt);
  }, [disabled, dispatchQueuedPrompt, nextQueuedPrompt, pausedPromptId, runActive, status]);

  useLayoutEffect(() => {
    if (hasAutoSubmittedInitialPromptRef.current || !ready) {
      return;
    }

    const handoff = readThreadPromptHandoff(threadId);
    const fallbackPrompt = initialPrompt ?? "";

    if (!handoff && !fallbackPrompt) {
      return;
    }

    if (messages.length > 0) {
      hasAutoSubmittedInitialPromptRef.current = true;
      return;
    }

    hasAutoSubmittedInitialPromptRef.current = true;
    if (!consumeThreadPromptHandoff(threadId, handoff, fallbackPrompt)) {
      return;
    }

    void submitMessage(
      handoff
        ? handoff.files.length > 0
          ? { text: handoff.text, files: handoff.files }
          : handoff.text
        : fallbackPrompt,
    );
  }, [initialPrompt, messages.length, ready, submitMessage, threadId]);

  const handleFixPullRequestChecks = useCallback((pullRequestNumber: number, checkNames: string[]) => {
    void submitMessage(buildFixCiPrompt(pullRequestNumber, checkNames));
  }, [submitMessage]);

  const optimisticDemoEnabled = pendingDemoEnabled ?? Boolean(thread?.demoEnabled);
  const showMaximizedDiffPanel = diffPanelOpen && diffPanelMaximized;
  const activePullRequest = composerGitStatus?.pullRequest;
  const activePullRequestNumber = thread?.pullRequestNumber ?? activePullRequest?.number;
  const openPullRequest = activePullRequest?.state === "open" ? activePullRequest : undefined;
  const livePullRequestChecksQuery = useProjectPullRequestChecks(
    projectId,
    openPullRequest?.number,
    openPullRequest?.headSha,
    Boolean(openPullRequest?.headSha),
  );
  const resolvedPullRequestChecks = livePullRequestChecksQuery.data
    ? summarizePullRequestChecks(livePullRequestChecksQuery.data)
    : activePullRequest?.checks;
  const livePullRequest = activePullRequest
    ? { ...activePullRequest, checks: resolvedPullRequestChecks }
    : undefined;
  const activeCiFailureKey = livePullRequest?.state === "open" && livePullRequest.checks && livePullRequest.checks.failed > 0
    ? `${livePullRequest.number}:${livePullRequest.checks.headSha}:${livePullRequest.checks.failedNames.join(",")}`
    : undefined;
  const showCiFailurePanel = Boolean(activeCiFailureKey && activeCiFailureKey !== dismissedCiFailureKey && livePullRequest);
  const checkedOutBranch = resolveThreadBranchLabel({
    status: composerGitStatus,
    expectedBranch: thread?.featureBranch,
    invalidatedAt: thread?.gitStatusInvalidatedAt,
    readFailed: composerGitStatusQuery.isError,
  });
  const openMarkdownLink = useCallback((href: string) => {
    if (!project || window.matchMedia("(max-width: 1023px)").matches) return false;
    const number = repositoryPullRequestNumber(href, { owner: project.repoOwner, name: project.repoName });
    if (number === undefined) return false;
    setPullRequestLink({ number, requestId: Date.now(), threadId });
    onDiffPanelOpenChange(true);
    return true;
  }, [onDiffPanelOpenChange, project, threadId]);
  const recordingPlaybackBasePath = threadApi(projectId, threadId);
  const sideThread = variant === "side";
  const pilotStart = Boolean(thread?.pilot) && messages.length === 0 && !awaitingAgentResponse && !runActive;

  return (
    <section
      className="relative flex h-full min-h-0 w-full min-w-0 flex-1 flex-col overflow-hidden lg:flex-row"
    >
      <div
        id={sideThread ? undefined : "thread-chat-panel"}
        className={cn(
          "relative h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden transition-opacity duration-200 ease-out motion-reduce:transition-none",
          diffPanelOpen ? "hidden lg:flex" : "flex",
          showMaximizedDiffPanel && "lg:pointer-events-none lg:opacity-0",
        )}
        aria-hidden={showMaximizedDiffPanel || undefined}
      >
        <div className="relative min-h-0 min-w-0 flex-1 overflow-hidden">
          <MarkdownLinkHandlerContext value={openMarkdownLink}>
          <ThreadMessages
            messages={messages}
            ready={ready}
            error={error ?? workspaceDiffError}
            initialPrompt={initialPrompt}
            awaitingAgentResponse={awaitingAgentResponse}
            activeAssistantMessageId={activeAssistantMessageId}
            activeRunStartedAt={activeRunStartedAt}
            recordingPlaybackBasePath={recordingPlaybackBasePath}
            onSubmitMessage={submitMessage}
            diffEntries={toolDiffEntries}
            workspaceChangedFiles={composerGitStatus?.hasWorkingTreeChanges
              ? composerGitStatus.changedFiles
              : []}
            workspaceDiffLoadingFile={workspaceDiffLoadingFile}
            onSelectChangedFile={sideThread ? undefined : handleSelectChangedFile}
            emptyState={sideThread ? <SideThreadEmptyState /> : pilotStart ? <></> : undefined}
          />
          </MarkdownLinkHandlerContext>
          {sideThread ? null : (
            <ThreadComputerPreview
              key={threadId}
              projectId={projectId}
              threadId={threadId}
              activityKey={activeComputerActivityKey}
            />
          )}
        </div>

        <div
          ref={composerDockRef}
          className={cn(
            "pointer-events-none absolute z-20 min-w-0 px-3 pb-[max(0.5rem,env(safe-area-inset-bottom))] pt-10 sm:px-4 sm:pb-[max(0.75rem,env(safe-area-inset-bottom))]",
            pilotStart ? "inset-x-0 top-1/2 -translate-y-1/2" : "autopr-composer-dock inset-x-0 bottom-0",
            !sideThread && "sm:px-8",
          )}
        >
          <div className="pointer-events-auto mx-auto w-full min-w-0 max-w-3xl">
            <AgentRunIssuePanel issue={thread?.agentRunIssue ?? thread?.workflowIssue} />
            {thread?.driveFullAt ? <ThreadDriveFullPanel threadId={threadId} /> : null}
            {showCiFailurePanel && livePullRequest ? (
              <PullRequestCiFailurePanel
                pullRequest={livePullRequest}
                disabled={!ready || runActive}
                onFix={() => {
                  void submitMessage(buildFixCiPrompt(livePullRequest.number, livePullRequest.checks?.failedNames ?? []))
                    .then(() => setDismissedCiFailureKey(activeCiFailureKey))
                    .catch(() => undefined);
                }}
                onDismiss={() => setDismissedCiFailureKey(activeCiFailureKey)}
              />
            ) : null}
            <PromptInputProvider>
              {subAgentActivity ? (
                <ThreadSubAgentActivityPanel
                  key={subAgentActivity.messageId}
                  activity={subAgentActivity}
                />
              ) : null}
              <ThreadQueuedMessages
                queue={queuedPrompts}
                runActive={runActive}
                pausedPromptId={pausedPromptId}
                held={status === "error"}
                sendDisabled={disabled}
                onSendNow={sendQueuedPromptNow}
                onEdit={editQueuedPrompt}
                onDiscard={removeQueuedPrompt}
              />
              <PromptInput
                className="autopr-chat-composer relative z-10 min-w-0 max-w-full"
                accept="image/*"
                multiple
                onSubmit={handleComposerSubmit}
              >
                <ModelConnectionNotice
                  issue={modelConnectionIssue}
                  className="rounded-t-[var(--radius-xxl)] border-b-border/40 bg-transparent px-3.5"
                />
                <PromptInputHeader className="autopr-composer-attachments">
                  <DiffPromptContextChips
                    contexts={diffPromptContexts}
                    onRemove={removeDiffPromptContext}
                  />
                  <PromptImageAttachments
                    disabled={disabled}
                    manager={imageUploads}
                  />
                </PromptInputHeader>
                <PromptInputBody>
                  <ThreadChatTextarea
                    disabled={disabled}
                    runActive={runActive}
                    projectId={projectId}
                    idlePlaceholder={pilotStart ? "Tell the Pilot its purpose" : undefined}
                  />
                </PromptInputBody>
                <PromptInputFooter className="min-w-0 gap-1 px-2.5 pb-2.5">
                  <PromptInputTools className="min-w-0 flex-1 gap-1">
                    <PromptAddMenu disabled={disabled}>
                      {demoRecordingExperimentEnabled ? (
                        <DropdownMenuCheckboxItem
                          checked={optimisticDemoEnabled}
                          disabled={demoSaving}
                          onCheckedChange={() => void toggleDemoEnabled()}
                          className="rounded-[var(--radius-md)] py-2 text-sm"
                        >
                          <Video className="size-4 text-muted-foreground" aria-hidden="true" />
                          Record demo
                        </DropdownMenuCheckboxItem>
                      ) : null}
                    </PromptAddMenu>
                    <AgentModelPicker
                      models={modelOptions}
                      value={selectedModel ? agentModelKey(selectedModel) : ""}
                      onValueChange={handleModelSelectionChange}
                      compact
                      triggerClassName={promptControlTriggerClassName}
                      disabled={!ready || modelOptions.length === 0}
                      reasoning={{
                        efforts: selectedReasoningEfforts,
                        value: selectedReasoningEffort,
                        onValueChange: setSelectedReasoningEffortChoice,
                      }}
                    />
                  </PromptInputTools>
                  <PromptInputSubmit
                    className="size-8 shrink-0 rounded-[10px]"
                    disabled={disabled && !busy}
                    onStop={stopGeneration}
                    status={status === "error" ? "ready" : status}
                  />
                </PromptInputFooter>
              </PromptInput>
              <div className="flex min-w-0 items-center gap-2 px-1 pt-1.5">
                {sideThread ? null : (
                  <ComposerEnvironmentStatus
                    branch={checkedOutBranch}
                    expectedBranch={thread?.featureBranch}
                    isFetching={composerGitStatusQuery.isFetching}
                    readFailed={composerGitStatusQuery.isError}
                    onRefresh={() => void composerGitStatusQuery.refetch()}
                  />
                )}
                <span className="min-w-0 flex-1" />
                <ThreadContextWindowIndicator
                  usage={currentContextUsage}
                  totalProcessedTokens={threadTotalProcessedTokens}
                  contextLimit={selectedModelContextLimit}
                />
              </div>
            </PromptInputProvider>
          </div>
        </div>
      </div>
      {sideThread ? null : <ThreadDiffPanel
        entries={diffEntries}
        open={diffPanelOpen}
        onOpenChange={onDiffPanelOpenChange}
        diff={threadDiff}
        diffScope={diffScope}
        onDiffScopeChange={setDiffScope}
        projectId={projectId}
        threadId={threadId}
        pullRequestNumber={activePullRequestNumber}
        maximized={showMaximizedDiffPanel}
        onMaximizedChange={setDiffPanelMaximized}
        onAddPromptContext={addDiffPromptContext}
        onFixPullRequestChecks={handleFixPullRequestChecks}
        fixPullRequestChecksDisabled={!ready || runActive}
        deepLink={diffDeepLink ?? selectedDiffLink}
        pullRequestLink={pullRequestLink}
      />}
    </section>
  );
}
