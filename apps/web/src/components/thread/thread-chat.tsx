import { threadApi } from "@autopr/shared/web-api";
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
import { useNavigate } from "@tanstack/react-router";
import { useMutation } from "convex/react";
import type { ChatStatus, UIMessage } from "ai";
import { CircleAlert, GitBranch, Loader2, Sailboat, Split, Video, X } from "lucide-react";
import {
  type Dispatch,
  type ReactNode,
  type SetStateAction,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { FileTypeIcon } from "#/lib/file-type-icon";
import {
  shouldUseTriggerSessionTransport,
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
  type PromptImageUploadManager,
} from "#/components/thread/prompt-image-uploads";
import { ModelConnectionNotice } from "#/components/model-connection-notice";
import { DriveFullNotice } from "#/components/settings/settings-drive";
import { useSkillPicker } from "#/components/skill-picker";
import { AgentModelPicker } from "#/components/agent-model-picker";
import { ThreadDiffPanel } from "#/components/thread/thread-diff-panel";
import { MarkdownLinkHandlerContext } from "#/components/ai-elements/markdown-components";
import { activeThreadComputerActivityKey } from "#/components/thread/thread-computer-activity";
import { ThreadComputerPreview } from "#/components/thread/thread-computer-preview";
import { ThreadMessages } from "#/components/thread/thread-messages";
import {
  latestSubAgentActivity,
  ThreadSubAgentActivityPanel,
} from "#/components/thread/thread-sub-agent-activity";
import {
  isExpectedStreamAbort,
  useActiveRun,
  useAgentSessionTokenRequest,
  useRunTimerSync,
  useSessionRunRefs,
  useStopGeneration,
  useTaskRunResume,
  useThreadChatTransport,
  useTriggerSessionReconnect,
} from "#/components/thread/use-thread-chat-session";
import {
  useMergePersistedMessages,
  useThreadTitleGeneration,
  useThreadTokenUsage,
} from "#/components/thread/use-thread-chat-messages";
import { useDemoRecordingToggle, useThreadModelSelection } from "#/components/thread/use-thread-chat-settings";
import { usePullRequestLinkHandler, useThreadChatDiff } from "#/components/thread/use-thread-chat-diff";
import {
  useDiffPromptContexts,
  useInitialPromptAutoSubmit,
  usePromptQueue,
  usePromptSender,
} from "#/components/thread/use-thread-chat-prompts";
import type { CodexReasoningEffort } from "@autopr/backend/convex/lib/codexModels";
import type { AgentProvider } from "@autopr/backend/convex/lib/projectSettings";
import {
  formatDiffPromptContextLabel,
  type DiffPromptContext,
  type ThreadChangedFileSummary,
  type ThreadDiffDeepLink,
} from "#/lib/thread-diff";
import type { ThreadDiffEntry } from "@autopr/shared/thread-diff";
import {
  contextTokensFromUsage,
  formatTokens,
  type TokenUsage,
} from "@autopr/shared/assistant-message-metadata";
import { displayAgentError } from "#/lib/agent-run-issue";
import { composerEnterAction, midRunPlaceholder } from "#/lib/composer-keys";
import { useUserPreferences } from "#/lib/user-preferences";
import { useProjectPullRequestChecks } from "#/lib/project-pull-requests";
import { buildFixCiPrompt, summarizePullRequestChecks } from "#/lib/pull-request-ci";
import type { ModelConnectionIssue } from "#/lib/model-providers";
import {
  resolveThreadBranchLabel,
  useThreadGitStatus,
} from "#/lib/thread-git-status-query";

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

const promptControlTriggerClassName =
  "max-w-[min(15rem,58vw)] sm:max-w-[12rem]";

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
type ThreadChatRuntimeProps = ThreadChatProps & ThreadChatQueueProps & {
  usingSessionTransport: boolean;
  initialSessionToken?: string;
  resumeSession?: boolean;
};

type ThreadDoc = Doc<"threads"> | null | undefined;
type ThreadGitStatusQuery = ReturnType<typeof useThreadGitStatus>;
type ComposerGitStatus = ThreadGitStatusQuery["data"];
type ModelSelection = ReturnType<typeof useThreadModelSelection>;
type DemoRecordingToggle = ReturnType<typeof useDemoRecordingToggle>;
type PromptQueue = ReturnType<typeof usePromptQueue>;
type SubmitMessage = (message: string | PromptInputMessage) => Promise<void>;

function isServerStreaming(usingSessionTransport: boolean, isLive: boolean | undefined, currentRunId: string | undefined) {
  return usingSessionTransport
    ? Boolean(isLive)
    : Boolean(currentRunId);
}

function hasPersistedLastAssistantReply(lastReplyPersisted: boolean | undefined, initialMessages: UIMessage[]) {
  const lastPersistedMessage = initialMessages.at(-1);
  return lastReplyPersisted
    ?? (lastPersistedMessage?.role === "assistant" && lastPersistedMessage.parts.length > 0);
}

function chatRunState(status: ChatStatus, disabled: boolean, serverStreaming: boolean) {
  const busy = status === "submitted" || status === "streaming";
  const idle = status === "ready" || status === "error";
  return { busy, ready: idle && !disabled && !serverStreaming };
}

function threadChatActivity({
  messages,
  status,
  busy,
  serverStreaming,
  runActive,
  pilot,
}: {
  messages: UIMessage[];
  status: ChatStatus;
  busy: boolean;
  serverStreaming: boolean;
  runActive: boolean;
  pilot: boolean;
}) {
  const lastMessage = messages.at(-1);
  const activeAssistantMessageId = (busy || serverStreaming) && lastMessage?.role === "assistant"
    ? lastMessage.id
    : undefined;
  const awaitingAgentResponse = status === "submitted" && !activeAssistantMessageId;
  return {
    activeAssistantMessageId,
    awaitingAgentResponse,
    pilotStart: pilot && messages.length === 0 && !awaitingAgentResponse && !runActive,
  };
}

function ciFailureKey(pullRequest: GithubPullRequestSummary | undefined) {
  return pullRequest?.state === "open" && pullRequest.checks && pullRequest.checks.failed > 0
    ? `${pullRequest.number}:${pullRequest.checks.headSha}:${pullRequest.checks.failedNames.join(",")}`
    : undefined;
}

function useComposerDockHeight() {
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
  return composerDockRef;
}

function PullRequestCiFailureNotice({
  projectId,
  pullRequest,
  disabled,
  onSubmitMessage,
}: {
  projectId: string;
  pullRequest?: GithubPullRequestSummary;
  disabled: boolean;
  onSubmitMessage: SubmitMessage;
}) {
  const [dismissedCiFailureKey, setDismissedCiFailureKey] = useState<string>();
  const openPullRequest = pullRequest?.state === "open" ? pullRequest : undefined;
  const livePullRequestChecksQuery = useProjectPullRequestChecks(
    projectId,
    openPullRequest?.number,
    openPullRequest?.headSha,
    Boolean(openPullRequest?.headSha),
  );
  const resolvedPullRequestChecks = livePullRequestChecksQuery.data
    ? summarizePullRequestChecks(livePullRequestChecksQuery.data)
    : pullRequest?.checks;
  const livePullRequest = pullRequest
    ? { ...pullRequest, checks: resolvedPullRequestChecks }
    : undefined;
  const activeCiFailureKey = ciFailureKey(livePullRequest);

  if (!activeCiFailureKey || activeCiFailureKey === dismissedCiFailureKey || !livePullRequest) {
    return null;
  }

  return (
    <PullRequestCiFailurePanel
      pullRequest={livePullRequest}
      disabled={disabled}
      onFix={() => {
        void onSubmitMessage(buildFixCiPrompt(livePullRequest.number, livePullRequest.checks?.failedNames ?? []))
          .then(() => setDismissedCiFailureKey(activeCiFailureKey))
          .catch(() => undefined);
      }}
      onDismiss={() => setDismissedCiFailureKey(activeCiFailureKey)}
    />
  );
}

function ThreadChatPanel({
  sideThread,
  diffPanelOpen,
  maximized,
  children,
}: {
  sideThread: boolean;
  diffPanelOpen: boolean;
  maximized: boolean;
  children: ReactNode;
}) {
  return (
    <div
      id={sideThread ? undefined : "thread-chat-panel"}
      className={cn(
        "relative h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden transition-opacity duration-200 ease-out motion-reduce:transition-none",
        diffPanelOpen ? "hidden lg:flex" : "flex",
        maximized && "lg:pointer-events-none lg:opacity-0",
      )}
      aria-hidden={maximized || undefined}
    >
      {children}
    </div>
  );
}

function ThreadChatMessagesPane({
  projectId,
  threadId,
  sideThread,
  pilotStart,
  messages,
  ready,
  chatError,
  workspaceDiffError,
  initialPrompt,
  awaitingAgentResponse,
  activeAssistantMessageId,
  activeRunStartedAt,
  onSubmitMessage,
  diffEntries,
  composerGitStatus,
  workspaceDiffLoadingFile,
  onSelectChangedFile,
  openMarkdownLink,
}: {
  projectId: string;
  threadId: string;
  sideThread: boolean;
  pilotStart: boolean;
  messages: UIMessage[];
  ready: boolean;
  chatError?: Error;
  workspaceDiffError?: Error;
  initialPrompt?: string;
  awaitingAgentResponse: boolean;
  activeAssistantMessageId?: string;
  activeRunStartedAt?: number;
  onSubmitMessage: SubmitMessage;
  diffEntries: ThreadDiffEntry[];
  composerGitStatus: ComposerGitStatus;
  workspaceDiffLoadingFile?: string;
  onSelectChangedFile: (file: ThreadChangedFileSummary) => Promise<void>;
  openMarkdownLink: (href: string) => boolean;
}) {
  const activeComputerActivityKey = useMemo(
    () => activeThreadComputerActivityKey(messages, activeAssistantMessageId),
    [activeAssistantMessageId, messages],
  );
  const recordingPlaybackBasePath = threadApi(projectId, threadId);

  return (
    <div className="relative min-h-0 min-w-0 flex-1 overflow-hidden">
      <MarkdownLinkHandlerContext value={openMarkdownLink}>
      <ThreadMessages
        messages={messages}
        ready={ready}
        error={chatError ?? workspaceDiffError}
        initialPrompt={initialPrompt}
        awaitingAgentResponse={awaitingAgentResponse}
        activeAssistantMessageId={activeAssistantMessageId}
        activeRunStartedAt={activeRunStartedAt}
        recordingPlaybackBasePath={recordingPlaybackBasePath}
        onSubmitMessage={onSubmitMessage}
        diffEntries={diffEntries}
        workspaceChangedFiles={composerGitStatus?.hasWorkingTreeChanges
          ? composerGitStatus.changedFiles
          : []}
        workspaceDiffLoadingFile={workspaceDiffLoadingFile}
        onSelectChangedFile={sideThread ? undefined : onSelectChangedFile}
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
  );
}

function ThreadChatPromptInput({
  projectId,
  disabled,
  ready,
  busy,
  status,
  runActive,
  pilotStart,
  modelConnectionIssue,
  diffPromptContexts,
  onRemoveDiffPromptContext,
  imageUploads,
  demoRecordingExperimentEnabled,
  demo,
  model,
  onSubmit,
  onStop,
}: {
  projectId: string;
  disabled: boolean;
  ready: boolean;
  busy: boolean;
  status: ChatStatus;
  runActive: boolean;
  pilotStart: boolean;
  modelConnectionIssue?: ModelConnectionIssue;
  diffPromptContexts: DiffPromptContext[];
  onRemoveDiffPromptContext: (id: string) => void;
  imageUploads: PromptImageUploadManager;
  demoRecordingExperimentEnabled: boolean;
  demo: DemoRecordingToggle;
  model: ModelSelection;
  onSubmit: PromptQueue["handleComposerSubmit"];
  onStop: () => void;
}) {
  return (
    <PromptInput
      className="autopr-chat-composer relative z-10 min-w-0 max-w-full"
      accept="image/*"
      multiple
      onSubmit={onSubmit}
    >
      <ModelConnectionNotice
        issue={modelConnectionIssue}
        className="rounded-t-[var(--radius-xxl)] border-b-border/40 bg-transparent px-3.5"
      />
      <PromptInputHeader className="autopr-composer-attachments">
        <DiffPromptContextChips
          contexts={diffPromptContexts}
          onRemove={onRemoveDiffPromptContext}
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
                checked={demo.optimisticDemoEnabled}
                disabled={demo.demoSaving}
                onCheckedChange={() => void demo.toggleDemoEnabled()}
                className="rounded-[var(--radius-md)] py-2 text-sm"
              >
                <Video className="size-4 text-muted-foreground" aria-hidden="true" />
                Record demo
              </DropdownMenuCheckboxItem>
            ) : null}
          </PromptAddMenu>
          <AgentModelPicker
            models={model.modelOptions}
            value={model.selectedModelKey}
            onValueChange={model.handleModelSelectionChange}
            compact
            triggerClassName={promptControlTriggerClassName}
            disabled={!ready || model.modelOptions.length === 0}
            reasoning={{
              efforts: model.selectedReasoningEfforts,
              value: model.selectedReasoningEffort,
              onValueChange: model.setSelectedReasoningEffortChoice,
            }}
          />
        </PromptInputTools>
        <PromptInputSubmit
          className="size-8 shrink-0 rounded-[10px]"
          disabled={disabled && !busy}
          onStop={onStop}
          status={status === "error" ? "ready" : status}
        />
      </PromptInputFooter>
    </PromptInput>
  );
}

function ThreadChatComposerStatus({
  sideThread,
  thread,
  composerGitStatusQuery,
  composerGitStatus,
  messages,
  contextLimit,
}: {
  sideThread: boolean;
  thread: ThreadDoc;
  composerGitStatusQuery: ThreadGitStatusQuery;
  composerGitStatus: ComposerGitStatus;
  messages: UIMessage[];
  contextLimit: number;
}) {
  const { currentContextUsage, threadTotalProcessedTokens } = useThreadTokenUsage(messages);
  const checkedOutBranch = resolveThreadBranchLabel({
    status: composerGitStatus,
    expectedBranch: thread?.featureBranch,
    invalidatedAt: thread?.gitStatusInvalidatedAt,
    readFailed: composerGitStatusQuery.isError,
  });

  return (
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
        contextLimit={contextLimit}
      />
    </div>
  );
}

function ThreadChatComposerDock({
  projectId,
  threadId,
  thread,
  sideThread,
  pilotStart,
  messages,
  status,
  busy,
  ready,
  runActive,
  disabled,
  actionsDisabled,
  composerGitStatusQuery,
  composerGitStatus,
  modelConnectionIssue,
  submitMessage,
  stopGeneration,
  queuedPrompts,
  queue,
  diffPromptContexts,
  removeDiffPromptContext,
  imageUploads,
  demoRecordingExperimentEnabled,
  demo,
  model,
}: {
  projectId: string;
  threadId: string;
  thread: ThreadDoc;
  sideThread: boolean;
  pilotStart: boolean;
  messages: UIMessage[];
  status: ChatStatus;
  busy: boolean;
  ready: boolean;
  runActive: boolean;
  disabled: boolean;
  actionsDisabled: boolean;
  composerGitStatusQuery: ThreadGitStatusQuery;
  composerGitStatus: ComposerGitStatus;
  modelConnectionIssue?: ModelConnectionIssue;
  submitMessage: SubmitMessage;
  stopGeneration: () => void;
  queuedPrompts: QueuedPrompt[];
  queue: PromptQueue;
  diffPromptContexts: DiffPromptContext[];
  removeDiffPromptContext: (id: string) => void;
  imageUploads: PromptImageUploadManager;
  demoRecordingExperimentEnabled: boolean;
  demo: DemoRecordingToggle;
  model: ModelSelection;
}) {
  const composerDockRef = useComposerDockHeight();
  const subAgentActivity = useMemo(
    () => latestSubAgentActivity(messages),
    [messages],
  );

  return (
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
        <PullRequestCiFailureNotice
          projectId={projectId}
          pullRequest={composerGitStatus?.pullRequest}
          disabled={actionsDisabled}
          onSubmitMessage={submitMessage}
        />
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
            pausedPromptId={queue.pausedPromptId}
            held={status === "error"}
            sendDisabled={disabled}
            onSendNow={queue.sendQueuedPromptNow}
            onEdit={queue.editQueuedPrompt}
            onDiscard={queue.removeQueuedPrompt}
          />
          <ThreadChatPromptInput
            projectId={projectId}
            disabled={disabled}
            ready={ready}
            busy={busy}
            status={status}
            runActive={runActive}
            pilotStart={pilotStart}
            modelConnectionIssue={modelConnectionIssue}
            diffPromptContexts={diffPromptContexts}
            onRemoveDiffPromptContext={removeDiffPromptContext}
            imageUploads={imageUploads}
            demoRecordingExperimentEnabled={demoRecordingExperimentEnabled}
            demo={demo}
            model={model}
            onSubmit={queue.handleComposerSubmit}
            onStop={stopGeneration}
          />
          <ThreadChatComposerStatus
            sideThread={sideThread}
            thread={thread}
            composerGitStatusQuery={composerGitStatusQuery}
            composerGitStatus={composerGitStatus}
            messages={messages}
            contextLimit={model.selectedModelContextLimit}
          />
        </PromptInputProvider>
      </div>
    </div>
  );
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
}: ThreadChatRuntimeProps) {
  const sideThread = variant === "side";
  const run = useActiveRun(currentRunId, usingSessionTransport);
  const session = useSessionRunRefs(thread);
  const { diffPromptContexts, setDiffPromptContexts, addDiffPromptContext, removeDiffPromptContext } = useDiffPromptContexts();
  const [diffPanelMaximized, setDiffPanelMaximized] = useState(false);
  const { pullRequestLink, openMarkdownLink } = usePullRequestLinkHandler({
    projectId,
    threadId,
    sideThread,
    onDiffPanelOpenChange,
  });
  const composerGitStatusQuery = useThreadGitStatus({
    projectId,
    threadId,
    thread,
    enabled: gitStatusEnabled,
  });
  const model = useThreadModelSelection({ threadId, initialProvider, initialModel, initialReasoningEffort });
  const demo = useDemoRecordingToggle({
    threadId,
    demoEnabled: thread?.demoEnabled,
    demoRecordingExperimentEnabled,
  });
  const imageUploads = usePromptImageUploadManager();
  const { transport, sessionTransport, getRunApi } = useThreadChatTransport({
    projectId,
    threadId,
    lastEventId: thread?.triggerSessionLastEventId,
    initialSessionToken,
    usingSessionTransport,
    sessionClientData: model.sessionClientData,
    run,
    session,
  });

  const chat = useChat<UIMessage>({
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
  const { messages, setMessages, sendMessage, resumeStream, status, error, clearError } = chat;
  const serverStreaming = isServerStreaming(usingSessionTransport, thread?.isLive, currentRunId);
  useThreadTitleGeneration({
    projectId,
    threadId,
    title: thread?.title,
    featureBranch: thread?.featureBranch,
    worktreeStatus: thread?.worktreeStatus,
    messages,
  });
  useMergePersistedMessages(initialMessages, status === "ready" && !serverStreaming, setMessages);
  const composerGitStatus = composerGitStatusQuery.data ?? thread?.gitStatus;
  const diff = useThreadChatDiff({
    projectId,
    threadId,
    messages,
    worktreePath: thread?.worktreePath,
    gitStatusInvalidatedAt: thread?.gitStatusInvalidatedAt,
    diffEnabled: gitStatusEnabled && Boolean(composerGitStatus?.isRepo),
    diffPanelOpen,
    onDiffPanelOpenChange,
    onDiffCountChange,
  });
  useTriggerSessionReconnect({
    threadId,
    isLive: thread?.isLive,
    lastEventId: thread?.triggerSessionLastEventId,
    usingSessionTransport,
    resumeSession,
    status,
    initialMessages,
    sessionTransport,
    chat,
    session,
  });
  useTaskRunResume({
    currentRunId,
    usingSessionTransport,
    status,
    hasPersistedLastAssistantMessage: hasPersistedLastAssistantReply(lastReplyPersisted, initialMessages),
    resumeStream,
    run,
  });

  const { busy, ready } = chatRunState(status, disabled, serverStreaming);
  useRunTimerSync({ currentRunId, serverStreaming, busy, usingSessionTransport, run });
  const { stopGeneration, pendingStopRef } = useStopGeneration({
    threadId,
    busy,
    usingSessionTransport,
    sessionTransport,
    getRunApi,
    chat,
    run,
    session,
  });
  const { sendPrompt, sendingPrompt, submitMessage } = usePromptSender({
    disabled,
    serverStreaming,
    status,
    imageUploads,
    clearError,
    sendMessage,
    startNewRun: run.startNewRun,
    pendingStopRef,
    pendingDemoSaveRef: demo.pendingDemoSaveRef,
    diffPromptContexts,
    setDiffPromptContexts,
  });
  const runActive = busy || serverStreaming || sendingPrompt;
  const queue = usePromptQueue({
    queuedPrompts,
    setQueuedPrompts,
    diffPromptContexts,
    setDiffPromptContexts,
    sendPrompt,
    stopGeneration,
    clearError,
    status,
    busy,
    serverStreaming,
    runActive,
    disabled,
  });
  useInitialPromptAutoSubmit({ threadId, initialPrompt, ready, messageCount: messages.length, submitMessage });

  const handleFixPullRequestChecks = useCallback((pullRequestNumber: number, checkNames: string[]) => {
    void submitMessage(buildFixCiPrompt(pullRequestNumber, checkNames));
  }, [submitMessage]);

  const { activeAssistantMessageId, awaitingAgentResponse, pilotStart } = threadChatActivity({
    messages,
    status,
    busy,
    serverStreaming,
    runActive,
    pilot: Boolean(thread?.pilot),
  });
  const actionsDisabled = !ready || runActive;
  const showMaximizedDiffPanel = diffPanelOpen && diffPanelMaximized;

  return (
    <section
      className="relative flex h-full min-h-0 w-full min-w-0 flex-1 flex-col overflow-hidden lg:flex-row"
    >
      <ThreadChatPanel sideThread={sideThread} diffPanelOpen={diffPanelOpen} maximized={showMaximizedDiffPanel}>
        <ThreadChatMessagesPane
          projectId={projectId}
          threadId={threadId}
          sideThread={sideThread}
          pilotStart={pilotStart}
          messages={messages}
          ready={ready}
          chatError={error}
          workspaceDiffError={diff.workspaceDiffError}
          initialPrompt={initialPrompt}
          awaitingAgentResponse={awaitingAgentResponse}
          activeAssistantMessageId={activeAssistantMessageId}
          activeRunStartedAt={run.startedAt}
          onSubmitMessage={submitMessage}
          diffEntries={diff.toolDiffEntries}
          composerGitStatus={composerGitStatus}
          workspaceDiffLoadingFile={diff.workspaceDiffLoadingFile}
          onSelectChangedFile={diff.handleSelectChangedFile}
          openMarkdownLink={openMarkdownLink}
        />
        <ThreadChatComposerDock
          projectId={projectId}
          threadId={threadId}
          thread={thread}
          sideThread={sideThread}
          pilotStart={pilotStart}
          messages={messages}
          status={status}
          busy={busy}
          ready={ready}
          runActive={runActive}
          disabled={disabled}
          actionsDisabled={actionsDisabled}
          composerGitStatusQuery={composerGitStatusQuery}
          composerGitStatus={composerGitStatus}
          modelConnectionIssue={modelConnectionIssue}
          submitMessage={submitMessage}
          stopGeneration={stopGeneration}
          queuedPrompts={queuedPrompts}
          queue={queue}
          diffPromptContexts={diffPromptContexts}
          removeDiffPromptContext={removeDiffPromptContext}
          imageUploads={imageUploads}
          demoRecordingExperimentEnabled={demoRecordingExperimentEnabled}
          demo={demo}
          model={model}
        />
      </ThreadChatPanel>
      {sideThread ? null : <ThreadDiffPanel
        entries={diff.diffEntries}
        open={diffPanelOpen}
        onOpenChange={onDiffPanelOpenChange}
        diff={diff.threadDiff}
        diffScope={diff.diffScope}
        onDiffScopeChange={diff.setDiffScope}
        projectId={projectId}
        threadId={threadId}
        pullRequestNumber={thread?.pullRequestNumber ?? composerGitStatus?.pullRequest?.number}
        maximized={showMaximizedDiffPanel}
        onMaximizedChange={setDiffPanelMaximized}
        onAddPromptContext={addDiffPromptContext}
        onFixPullRequestChecks={handleFixPullRequestChecks}
        fixPullRequestChecksDisabled={actionsDisabled}
        deepLink={diffDeepLink ?? diff.selectedDiffLink}
        pullRequestLink={pullRequestLink}
      />}
    </section>
  );
}
