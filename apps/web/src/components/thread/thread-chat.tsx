import { api } from "@autopr/backend/convex/_generated/api";
import type { Doc } from "@autopr/backend/convex/_generated/dataModel";
import type { GithubPullRequestSummary } from "@autopr/backend/convex/lib/gitStatus";
import { activeRun } from "@autopr/shared/thread-run";
import { useMediaQuery } from "@autopr/ui/hooks/use-media-query";
import { cn } from "@autopr/ui/lib/utils";
import { useNavigate } from "@tanstack/react-router";
import { useMutation } from "convex/react";
import type { ChatStatus, UIMessage } from "ai";
import { CircleAlert, GitBranch, Sailboat, Split, X } from "@autopr/ui/components/icons";
import {
  type Dispatch,
  lazy,
  type ReactNode,
  type RefObject,
  type SetStateAction,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { FileTypeIcon } from "#/lib/file-type-icon";

import {
  PromptInput,
  PromptInputBody,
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
import { PROMPT_ATTACHMENT_ACCEPT } from "@autopr/shared/prompt-file-part";
import { DriveFullNotice } from "#/components/settings/drive-full-notice";
import { useSkillPicker } from "#/components/skill-picker";
import { AgentModelPicker } from "#/components/agent-model-picker";
import type { ThreadSideThreadLink } from "#/components/thread/thread-diff-panel";
import { MarkdownLinkHandlerContext } from "#/components/ai-elements/markdown-components";
import { ThreadMessages } from "#/components/thread/thread-messages";
import { ThreadSelectionToolbar } from "#/components/thread/thread-selection-toolbar";
import {
  findSubagent,
  subagentLink,
  ThreadSubagentsPanel,
  useThreadSubagents,
  type OpenSubagent,
  type ThreadSubagent,
  type ThreadSubagentLink,
} from "#/components/thread/thread-subagents";
import {
  isExpectedStreamAbort,
  useActiveRun,
  useRunTimerSync,
  useStopGeneration,
  useTaskRunResume,
  useThreadChatTransport,
} from "#/components/thread/use-thread-chat-run";
import { ComposerContextUsage, ComposerPlanUsage } from "#/components/thread/composer-usage";
import { useDeferredChat } from "#/components/thread/use-deferred-chat";
import {
  useMergePersistedMessages,
  useThreadTitleGeneration,
} from "#/components/thread/use-thread-chat-messages";
import { useThreadModelSelection } from "#/components/thread/use-thread-chat-settings";
import { usePullRequestLinkHandler, useThreadChatDiff } from "#/components/thread/use-thread-chat-diff";
import {
  useDiffPromptContexts,
  useInitialPromptAutoSubmit,
  usePromptQueue,
  usePromptSender,
} from "#/components/thread/use-thread-chat-prompts";
import {
  formatDiffPromptContextLabel,
  type DiffPromptContext,
  type ThreadChangedFileSummary,
  type ThreadDiffDeepLink,
} from "#/lib/thread-diff";
import type { ThreadDiffEntry } from "@autopr/shared/thread-diff";
import { CHATGPT_LIMIT_MESSAGE, CHATGPT_USAGE_URL } from "#/lib/chatgpt-usage";
import { displayAgentError } from "#/lib/agent-run-issue";
import { appendQuote, composerQuote, type ComposerInsert } from "#/lib/composer-quote";
import { useLatestRef } from "#/lib/use-latest-ref";
import { type EarlierMessages, useStreamingReply } from "#/lib/thread-messages-query";
import { composerEnterAction, midRunPlaceholder } from "#/lib/composer-keys";
import { savedChanges, type SavedThread, withSavedMessages } from "#/lib/saved-data";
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
  loading?: boolean;
  saved?: SavedThread;
  historyLoaded?: boolean;
  currentRunId?: string;
  initialMessages: UIMessage[];
  earlierMessages?: EarlierMessages;
  lastReplyPersisted?: boolean;
  initialPrompt?: string;
  initialProvider?: string;
  initialModel?: string;
  initialReasoningEffort?: string;
  disabled: boolean;
  modelConnectionIssue?: ModelConnectionIssue;
  diffPanelOpen: boolean;
  diffDeepLink?: ThreadDiffDeepLink;
  sideThreadLink?: ThreadSideThreadLink;
  onOpenSideThread?: (sideThreadId: string, draft?: ComposerInsert) => void;
  composerDraft?: ComposerInsert;
  onDiffPanelOpenChange: (open: boolean) => void;
  onDiffCountChange: (count: number, estimated: boolean) => void;
  thread?: Doc<"threads"> | null;
  gitStatusEnabled: boolean;
  variant?: "main" | "side";
};

const ThreadDiffPanel = lazy(() =>
  import("./thread-diff-panel").then((module) => ({ default: module.ThreadDiffPanel })),
);

const promptControlTriggerClassName =
  "max-w-[min(15rem,62vw)] shrink-0 text-[12.5px]";

function insertNewline(textarea: HTMLTextAreaElement, setInput: (value: string) => void) {
  const { selectionStart, selectionEnd, value } = textarea;
  setInput(`${value.slice(0, selectionStart)}\n${value.slice(selectionEnd)}`);
  requestAnimationFrame(() => textarea.setSelectionRange(selectionStart + 1, selectionStart + 1));
}

function useComposerInsert(
  insert: ComposerInsert | undefined,
  text: ReturnType<typeof usePromptInputText>,
  textareaRef: RefObject<HTMLTextAreaElement | null>,
) {
  const textRef = useLatestRef(text);
  const appliedInsertIdRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!insert || appliedInsertIdRef.current === insert.id) return;
    appliedInsertIdRef.current = insert.id;
    const next = appendQuote(textRef.current.value, insert.text);
    textRef.current.setInput(next);
    requestAnimationFrame(() => {
      const textarea = textareaRef.current;
      if (!textarea) return;
      textarea.focus({ preventScroll: true });
      textarea.setSelectionRange(next.length, next.length);
      textarea.scrollTop = textarea.scrollHeight;
    });
  }, [insert, textRef, textareaRef]);
}

function ThreadChatTextarea({
  disabled,
  runActive,
  projectId,
  insert,
  idlePlaceholder = "Ask anything, or describe the next change",
}: {
  disabled: boolean;
  runActive: boolean;
  projectId: string;
  insert?: ComposerInsert;
  idlePlaceholder?: string;
}) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const interruptButtonRef = useRef<HTMLButtonElement>(null);
  const text = usePromptInputText();
  useComposerInsert(insert, text, textareaRef);
  const skillPicker = useSkillPicker({ projectId, value: text.value, onValueChange: text.setInput, textareaRef });
  const { preferences } = useUserPreferences();

  return (
    <div className="relative min-w-0 flex-1">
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
        className="autopr-composer-textarea max-h-50 resize-none py-2.5 pr-2 pl-4 text-[length:calc(14px*var(--chat-text-scale))] leading-relaxed"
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
  const label = branch ?? (isFetching ? expectedBranch : "Unknown branch");
  const description = mismatch
    ? `The sandbox has ${branch} checked out; this thread expects ${expectedBranch}.`
    : readFailed
      ? `Could not verify the sandbox checkout. Last known branch: ${label}.`
      : label ? `Boat sandbox checkout: ${label}.` : "Boat sandbox.";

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
      <span className="hidden shrink-0 @lg/composer:block">Boat</span>
      {label ? (
        <>
          <span className="hidden shrink-0 text-muted-foreground/45 @lg/composer:block" aria-hidden="true">·</span>
          <span className={cn("inline-flex min-w-0 items-center gap-1", warning && "text-amber-600 dark:text-amber-400")}>
            {warning ? (
              <CircleAlert className="size-3.5 shrink-0" aria-hidden="true" />
            ) : (
              <GitBranch className="size-3.5 shrink-0 opacity-70" aria-hidden="true" />
            )}
            <span className="min-w-0 truncate font-mono text-[11.5px]">{label}</span>
          </span>
        </>
      ) : null}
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
      className="inline-flex h-7 max-w-full items-center gap-1 rounded-[var(--radius-pill)] border border-[color:color-mix(in_srgb,var(--framer-accent-blue)_24%,transparent)] bg-[color:color-mix(in_srgb,var(--framer-accent-blue)_10%,transparent)] pl-2.5 pr-1 text-[color:var(--primary-text)] dark:text-[color:var(--framer-accent-blue)]"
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
      {message.includes(CHATGPT_LIMIT_MESSAGE) ? (
        <a href={CHATGPT_USAGE_URL} target="_blank" rel="noreferrer" className="text-foreground underline">Manage usage</a>
      ) : null}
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

type ThreadChatQueueProps = {
  queuedPrompts: QueuedPrompt[];
  setQueuedPrompts: Dispatch<SetStateAction<QueuedPrompt[]>>;
};

export function ThreadChat(threadChatProps: ThreadChatProps) {
  const [queuedPrompts, setQueuedPrompts] = useState<QueuedPrompt[]>([]);
  const notLiveYet = threadChatProps.loading ? { disabled: true, currentRunId: undefined, thread: undefined } : {};
  return <ThreadChatRuntime {...threadChatProps} {...notLiveYet} queuedPrompts={queuedPrompts} setQueuedPrompts={setQueuedPrompts} />;
}

type ThreadChatRuntimeProps = ThreadChatProps & ThreadChatQueueProps;

type ThreadDoc = Doc<"threads"> | null | undefined;
type ThreadGitStatusQuery = ReturnType<typeof useThreadGitStatus>;
type ComposerGitStatus = ThreadGitStatusQuery["data"];
type ModelSelection = ReturnType<typeof useThreadModelSelection>;
type PromptQueue = ReturnType<typeof usePromptQueue>;
type SubmitMessage = (message: string | PromptInputMessage) => Promise<void>;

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
        "[--chat-gutter:0.75rem]",
        sideThread ? "sm:[--chat-gutter:1rem]" : "sm:[--chat-gutter:2rem]",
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
  sideThread,
  pilotStart,
  messages,
  earlierMessages,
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
  onOpenSubagent,
  onForkReply,
  forkedFrom,
  openMarkdownLink,
  onCite,
  onAskInSideThread,
}: {
  sideThread: boolean;
  pilotStart: boolean;
  messages: UIMessage[];
  earlierMessages?: EarlierMessages;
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
  onOpenSubagent?: (ref: string) => void;
  onForkReply?: (messageId: string) => Promise<unknown>;
  forkedFrom?: { projectId: string; threadId: string; messageId: string };
  openMarkdownLink: (href: string) => boolean;
  onCite: (text: string) => void;
  onAskInSideThread?: (text: string) => void;
}) {
  const paneRef = useRef<HTMLDivElement>(null);
  return (
    <div ref={paneRef} className="relative min-h-0 min-w-0 flex-1 overflow-hidden">
      <ThreadSelectionToolbar containerRef={paneRef} onCite={onCite} onAskInSideThread={onAskInSideThread} />
      <MarkdownLinkHandlerContext value={openMarkdownLink}>
      <ThreadMessages
        messages={messages}
        earlierMessages={earlierMessages}
        ready={ready}
        error={chatError ?? workspaceDiffError}
        initialPrompt={initialPrompt}
        awaitingAgentResponse={awaitingAgentResponse}
        activeAssistantMessageId={activeAssistantMessageId}
        activeRunStartedAt={activeRunStartedAt}
        onSubmitMessage={onSubmitMessage}
        diffEntries={diffEntries}
        workspaceChangedFiles={composerGitStatus?.hasWorkingTreeChanges
          ? composerGitStatus.changedFiles
          : []}
        workspaceDiffLoadingFile={workspaceDiffLoadingFile}
        onSelectChangedFile={sideThread ? undefined : onSelectChangedFile}
        onOpenSubagent={onOpenSubagent}
        onForkReply={onForkReply}
        forkedFrom={forkedFrom}
        emptyState={sideThread ? <SideThreadEmptyState /> : pilotStart ? <></> : undefined}
      />
      </MarkdownLinkHandlerContext>
    </div>
  );
}

function ThreadChatPromptInput({
  projectId,
  disabled,
  busy,
  status,
  runActive,
  serverStreaming,
  pilotStart,
  modelConnectionIssue,
  diffPromptContexts,
  onRemoveDiffPromptContext,
  imageUploads,
  composerInsert,
  onSubmit,
  onStop,
}: {
  projectId: string;
  disabled: boolean;
  busy: boolean;
  status: ChatStatus;
  runActive: boolean;
  serverStreaming: boolean;
  pilotStart: boolean;
  modelConnectionIssue?: ModelConnectionIssue;
  diffPromptContexts: DiffPromptContext[];
  onRemoveDiffPromptContext: (id: string) => void;
  imageUploads: PromptImageUploadManager;
  composerInsert?: ComposerInsert;
  onSubmit: PromptQueue["handleComposerSubmit"];
  onStop: () => void;
}) {
  return (
    <PromptInput
      className="autopr-chat-composer relative z-10 min-w-0 max-w-full"
      accept={PROMPT_ATTACHMENT_ACCEPT}
      multiple
      onSubmit={onSubmit}
    >
      <ModelConnectionNotice
        issue={modelConnectionIssue}
        className="rounded-t-[var(--radius-xl)] border-b-border/40 bg-transparent px-3.5"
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
      <PromptInputBody className="flex w-full min-w-0 items-end">
        <ThreadChatTextarea
          disabled={disabled}
          runActive={runActive}
          projectId={projectId}
          insert={composerInsert}
          idlePlaceholder={pilotStart ? "Tell the Pilot its purpose" : undefined}
        />
        <PromptInputTools className="shrink-0 gap-1 py-1.5 pr-1.5">
          <PromptAddMenu disabled={disabled} />
          <PromptInputSubmit
            className="size-8 shrink-0 rounded-lg"
            disabled={disabled && !busy && !serverStreaming}
            onStop={onStop}
            status={serverStreaming && (status === "ready" || status === "error") ? "streaming" : status === "error" ? "ready" : status}
          />
        </PromptInputTools>
      </PromptInputBody>
    </PromptInput>
  );
}

function ThreadChatModelPicker({ ready, model }: { ready: boolean; model: ModelSelection }) {
  return (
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
  );
}

function ThreadChatComposerStatus({
  model,
  messages,
  sideThread,
  thread,
  savedBranch,
  composerGitStatusQuery,
  composerGitStatus,
  modelPicker,
}: {
  model: ModelSelection;
  messages: UIMessage[];
  modelPicker: ReactNode;
  sideThread: boolean;
  thread: ThreadDoc;
  savedBranch?: string;
  composerGitStatusQuery: ThreadGitStatusQuery;
  composerGitStatus: ComposerGitStatus;
}) {
  const checkedOutBranch = resolveThreadBranchLabel({
    status: composerGitStatus,
    expectedBranch: thread?.featureBranch,
    invalidatedAt: thread?.gitStatusInvalidatedAt,
    readFailed: composerGitStatusQuery.isError,
  });

  return (
    <div className="@container/composer flex min-w-0 items-center gap-1 px-1 pt-1.5">
      {modelPicker}
      {model.selectedModel?.chatgpt ? <ComposerPlanUsage /> : null}
      {sideThread ? null : (
        <ComposerEnvironmentStatus
          branch={savedBranch ?? checkedOutBranch}
          expectedBranch={thread?.featureBranch}
          isFetching={composerGitStatusQuery.isFetching}
          readFailed={composerGitStatusQuery.isError}
          onRefresh={() => void composerGitStatusQuery.refetch()}
        />
      )}
      <ComposerContextUsage messages={messages} />
    </div>
  );
}

function ThreadChatComposerDock({
  projectId,
  threadId,
  thread,
  savedBranch,
  sideThread,
  messages,
  pilotStart,
  status,
  busy,
  ready,
  runActive,
  serverStreaming,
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
  model,
  composerInsert,
  subagents,
  onOpenSubagent,
}: {
  projectId: string;
  threadId: string;
  thread: ThreadDoc;
  savedBranch?: string;
  sideThread: boolean;
  messages: UIMessage[];
  pilotStart: boolean;
  status: ChatStatus;
  busy: boolean;
  ready: boolean;
  runActive: boolean;
  serverStreaming: boolean;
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
  model: ModelSelection;
  composerInsert?: ComposerInsert;
  subagents?: ReadonlyArray<ThreadSubagent> | undefined;
  onOpenSubagent?: OpenSubagent;
}) {
  const composerDockRef = useComposerDockHeight();

  return (
    <div
      ref={composerDockRef}
      className={cn(
        "pointer-events-none absolute z-20 min-w-0 px-(--chat-gutter) pb-[max(0.5rem,env(safe-area-inset-bottom))] pt-10 sm:pb-[max(0.75rem,env(safe-area-inset-bottom))]",
        pilotStart ? "inset-x-0 top-1/2 -translate-y-1/2" : "autopr-composer-dock inset-x-0 bottom-0",
      )}
    >
      <div className="pointer-events-auto mx-auto w-full min-w-0 max-w-4xl">
        <AgentRunIssuePanel issue={thread?.lastRun?.issue} />
        {thread?.driveFullAt ? <ThreadDriveFullPanel threadId={threadId} /> : null}
        <PullRequestCiFailureNotice
          projectId={projectId}
          pullRequest={composerGitStatus?.pullRequest}
          disabled={actionsDisabled}
          onSubmitMessage={submitMessage}
        />
        <PromptInputProvider>
          {subagents && subagents.length > 0 ? (
            <ThreadSubagentsPanel subagents={subagents} onOpen={onOpenSubagent} />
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
            busy={busy}
            status={status}
            runActive={runActive}
            serverStreaming={serverStreaming}
            pilotStart={pilotStart}
            modelConnectionIssue={modelConnectionIssue}
            diffPromptContexts={diffPromptContexts}
            onRemoveDiffPromptContext={removeDiffPromptContext}
            imageUploads={imageUploads}
            composerInsert={composerInsert}
            onSubmit={queue.handleComposerSubmit}
            onStop={stopGeneration}
          />
          <ThreadChatComposerStatus
            model={model}
            messages={messages}
            modelPicker={<ThreadChatModelPicker ready={ready} model={model} />}
            sideThread={sideThread}
            thread={thread}
            savedBranch={savedBranch}
            composerGitStatusQuery={composerGitStatusQuery}
            composerGitStatus={composerGitStatus}
          />
        </PromptInputProvider>
      </div>
    </div>
  );
}

function useSelectionQuote({
  threadId,
  sideThread,
  thread,
  composerDraft,
  onOpenSideThread,
}: {
  threadId: string;
  sideThread: boolean;
  thread: ThreadDoc;
  composerDraft?: ComposerInsert;
  onOpenSideThread?: (sideThreadId: string, draft?: ComposerInsert) => void;
}) {
  const [composerInsert, setComposerInsert] = useState(composerDraft);
  const [seenComposerDraft, setSeenComposerDraft] = useState(composerDraft);
  if (composerDraft !== seenComposerDraft) {
    setSeenComposerDraft(composerDraft);
    if (composerDraft) setComposerInsert(composerDraft);
  }
  const createSideThread = useMutation(api.threads.createSideThread);
  const sidePanelHidden = useMediaQuery("(max-width: 1023px)");

  const cite = useCallback((text: string) => setComposerInsert(composerQuote(text)), []);
  const askInSideThread = useCallback((text: string) => {
    if (!onOpenSideThread) return;
    void createSideThread({ parentThreadId: threadId }).then(
      (sideThreadId) => onOpenSideThread(sideThreadId, composerQuote(text)),
      (error) => console.error("Could not start a side thread", error),
    );
  }, [createSideThread, onOpenSideThread, threadId]);

  const canAskInSideThread = !sideThread && !sidePanelHidden && Boolean(thread) && Boolean(onOpenSideThread);
  return { composerInsert, cite, askInSideThread: canAskInSideThread ? askInSideThread : undefined };
}

function ThreadChatRuntime({
  projectId,
  threadId,
  loading = false,
  saved,
  historyLoaded = false,
  currentRunId,
  initialMessages,
  earlierMessages,
  lastReplyPersisted,
  initialPrompt,
  initialProvider,
  initialModel,
  initialReasoningEffort,
  disabled,
  modelConnectionIssue,
  diffPanelOpen,
  diffDeepLink,
  sideThreadLink,
  onOpenSideThread,
  composerDraft,
  onDiffPanelOpenChange,
  onDiffCountChange,
  thread,
  gitStatusEnabled,
  variant = "main",
  queuedPrompts,
  setQueuedPrompts,
}: ThreadChatRuntimeProps) {
  const sideThread = variant === "side";
  const [panelOpened, setPanelOpened] = useState(diffPanelOpen);
  if (diffPanelOpen && !panelOpened) setPanelOpened(true);
  const run = useActiveRun(currentRunId);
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
  const model = useThreadModelSelection({ threadId, loading, initialProvider, initialModel, initialReasoningEffort });
  const imageUploads = usePromptImageUploadManager();
  const { transport, getRunApi } = useThreadChatTransport({
    projectId,
    threadId,
    clientData: model.clientData,
    run,
  });

  const chat = useDeferredChat<UIMessage>({
    id: loading ? `${threadId}:loading` : threadId,
    messages: initialMessages,
    transport,
    onError: (chatError) => {
      if (!isExpectedStreamAbort(chatError)) {
        console.error("Agent chat stream failed", chatError);
      }
    },
  });
  const { messages, setMessages, sendMessage, resumeStream, status, error, clearError } = chat;
  const { shownMessages, savedDiffEntries, waitingForEarlier } = useMemo(() => {
    const shown = withSavedMessages(saved?.messages, messages, historyLoaded ? initialMessages : undefined);
    return {
      shownMessages: shown.messages,
      savedDiffEntries: savedChanges(shown.saved),
      waitingForEarlier: saved?.more === true && shown.saved.length > 0 && !historyLoaded,
    };
  }, [historyLoaded, initialMessages, messages, saved]);
  const shownEarlier = useMemo(
    () => earlierMessages && waitingForEarlier ? { ...earlierMessages, more: true, loading: true, waiting: true } : earlierMessages,
    [earlierMessages, waitingForEarlier],
  );
  const shownThread = thread ?? saved?.thread;
  const serverStreaming = Boolean(currentRunId);
  useThreadTitleGeneration({
    projectId,
    threadId,
    title: thread?.title,
    featureBranch: thread?.featureBranch,
    worktreeStatus: thread?.worktreeStatus,
    messages,
    startUnloaded: earlierMessages?.more ?? false,
  });
  useMergePersistedMessages(initialMessages, status === "ready" && !serverStreaming, setMessages);
  useStreamingReply(threadId, status === "streaming" ? activeRun(thread)?.assistantMessageId : undefined, messages);
  const composerGitStatus = composerGitStatusQuery.data ?? thread?.gitStatus;
  const workspaceChangedFiles = composerGitStatus?.hasWorkingTreeChanges
    ? composerGitStatus.changedFiles
    : undefined;
  const diff = useThreadChatDiff({
    projectId,
    threadId,
    messages,
    worktreePath: thread?.worktreePath,
    gitStatusInvalidatedAt: thread?.gitStatusInvalidatedAt,
    workspaceChangedFiles,
    diffEnabled: diffPanelOpen && gitStatusEnabled && Boolean(composerGitStatus?.isRepo),
    diffPanelOpen,
    onDiffPanelOpenChange,
    onDiffCountChange,
  });
  useTaskRunResume({
    currentRunId,
    status,
    hasPersistedLastAssistantMessage: hasPersistedLastAssistantReply(lastReplyPersisted, initialMessages),
    runningAssistantMessageId: activeRun(thread)?.assistantMessageId,
    resumeStream,
    setMessages,
    run,
  });

  const { busy, ready } = chatRunState(status, disabled, serverStreaming);
  useRunTimerSync({ currentRunId, serverStreaming, busy, run });
  const { stopGeneration, pendingStopRef } = useStopGeneration({
    busy,
    getRunApi,
    chat,
    run,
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
  useInitialPromptAutoSubmit({ threadId, initialPrompt, ready, messageCount: messages.length, submitMessage, holdPrompt: queue.holdPrompt });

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
  const quote = useSelectionQuote({ threadId, sideThread, thread, composerDraft, onOpenSideThread });
  const [openedSubagent, setOpenedSubagent] = useState<ThreadSubagentLink>();
  const panelTabsHidden = useMediaQuery("(max-width: 1023px)");
  const navigate = useNavigate();
  const onOpenSubagent = useCallback((subagent: ThreadSubagentLink) => {
    if (sideThread || panelTabsHidden) {
      void navigate({ to: "/project/$projectId/thread/$threadId", params: { projectId, threadId: subagent.threadId } });
      return;
    }
    setOpenedSubagent({ ...subagent });
    onDiffPanelOpenChange(true);
  }, [navigate, onDiffPanelOpenChange, panelTabsHidden, projectId, sideThread]);
  const subagents = useThreadSubagents(threadId, !shownThread?.pilot);
  const openChanges = useCallback(async () => onDiffPanelOpenChange(true), [onDiffPanelOpenChange]);
  const onOpenSubagentRef = useCallback((ref: string) => {
    const subagent = findSubagent(subagents, ref);
    if (subagent) onOpenSubagent(subagentLink(subagent));
  }, [onOpenSubagent, subagents]);
  const forkThread = useMutation(api.threads.fork);
  const onForkReply = useCallback(async (messageId: string) => {
    const forkId = await forkThread({ threadId, messageId });
    await navigate({ to: "/project/$projectId/thread/$threadId", params: { projectId, threadId: forkId } });
  }, [forkThread, navigate, projectId, threadId]);
  const forkable = thread && !thread.pilot && !thread.parentThreadId && thread.subagent?.placement !== "shared";

  const loadingPanel = diffPanelOpen ? (
    <aside
      id="thread-changes-panel"
      aria-label="Loading workspace panel"
      aria-busy="true"
      className="flex-1 bg-background lg:w-[calc(100%-420px)] lg:flex-none lg:border-l lg:border-border/70"
    />
  ) : null;

  return (
    <section
      className="relative flex h-full min-h-0 w-full min-w-0 flex-1 flex-col overflow-hidden lg:flex-row"
    >
      <ThreadChatPanel sideThread={sideThread} diffPanelOpen={diffPanelOpen} maximized={showMaximizedDiffPanel}>
        <ThreadChatMessagesPane
          sideThread={sideThread}
          pilotStart={pilotStart}
          messages={shownMessages}
          earlierMessages={shownEarlier}
          ready={ready}
          chatError={error}
          workspaceDiffError={diff.workspaceDiffError}
          initialPrompt={initialPrompt}
          awaitingAgentResponse={awaitingAgentResponse}
          activeAssistantMessageId={activeAssistantMessageId}
          activeRunStartedAt={run.startedAt}
          onSubmitMessage={submitMessage}
          diffEntries={savedDiffEntries.length > 0 ? [...savedDiffEntries, ...diff.toolDiffEntries] : diff.toolDiffEntries}
          composerGitStatus={composerGitStatus}
          workspaceDiffLoadingFile={diff.workspaceDiffLoadingFile}
          onSelectChangedFile={loading ? openChanges : diff.handleSelectChangedFile}
          onOpenSubagent={onOpenSubagentRef}
          onForkReply={forkable ? onForkReply : undefined}
          forkedFrom={shownThread?.forkedFrom && { projectId, ...shownThread.forkedFrom }}
          openMarkdownLink={openMarkdownLink}
          onCite={quote.cite}
          onAskInSideThread={quote.askInSideThread}
        />
        <ThreadChatComposerDock
          projectId={projectId}
          threadId={threadId}
          thread={thread}
          savedBranch={thread ? undefined : saved?.thread.branchLabel}
          sideThread={sideThread}
          messages={shownMessages}
          pilotStart={pilotStart}
          status={status}
          busy={busy}
          ready={ready}
          runActive={runActive}
          serverStreaming={serverStreaming}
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
          model={model}
          composerInsert={quote.composerInsert}
          subagents={subagents}
          onOpenSubagent={onOpenSubagent}
        />
      </ThreadChatPanel>
      {sideThread || !panelOpened ? null : loading ? loadingPanel : (
        <Suspense fallback={loadingPanel}>
          <ThreadDiffPanel
            entries={diff.diffEntries}
            open={diffPanelOpen}
            agentRunning={runActive}
            onOpenChange={onDiffPanelOpenChange}
            diff={diff.threadDiff}
            diffScope={diff.diffScope}
            onDiffScopeChange={diff.setDiffScope}
            workspaceChangeKey={diff.workspaceChangeKey}
            projectId={projectId}
            threadId={threadId}
            pullRequestNumber={thread?.pullRequest?.number ?? composerGitStatus?.pullRequest?.number}
            maximized={showMaximizedDiffPanel}
            onMaximizedChange={setDiffPanelMaximized}
            onAddPromptContext={addDiffPromptContext}
            onFixPullRequestChecks={handleFixPullRequestChecks}
            fixPullRequestChecksDisabled={actionsDisabled}
            deepLink={diffDeepLink ?? diff.selectedDiffLink}
            pullRequestLink={pullRequestLink}
            sideThreadLink={sideThreadLink}
            subagentLink={openedSubagent}
          />
        </Suspense>
      )}
    </section>
  );
}
