import type { GitChangedFile } from "@autopr/backend/convex/lib/gitStatus";
import { isAutopilotWakeMetadata } from "@autopr/backend/convex/lib/autopilot";
import { pilotMessageOf } from "@autopr/shared/pilot";
import { subagentLabel, subagentMessageOf } from "@autopr/shared/subagent";
import { CrewReportCard } from "#/components/pilot/crew-report-card";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@autopr/ui/components/collapsible";
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogTrigger,
} from "@autopr/ui/components/dialog";
import { cn } from "@autopr/ui/lib/utils";
import {
  getToolName,
  isFileUIPart,
  isReasoningUIPart,
  isTextUIPart,
  isToolUIPart,
} from "@autopr/shared/ui-message-parts";
import type { UIMessage } from "ai";
import { Check, ChevronDown, Copy } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";

import {
  Conversation,
  ConversationContent,
  ConversationEmptyState,
  ConversationLoadEarlier,
  ConversationMessage,
  ConversationMessageNavigation,
  ConversationScrollButton,
} from "#/components/ai-elements/conversation";
import {
  Message,
  MessageAction,
  MessageActions,
  MessageContent,
  MessageFooter,
  MessageGroup,
  MessageHeader,
  MessageResponse,
} from "#/components/ai-elements/message";
import { Reasoning, ReasoningContent, ReasoningTrigger } from "#/components/ai-elements/reasoning";
import { Shimmer } from "#/components/ai-elements/shimmer";
import {
  contextTokensFromUsage,
  formatRunCost,
  formatTokens,
  formatRunDuration,
  getAssistantRunCost,
  getAssistantRunUsage,
  readAssistantRunMetadata,
} from "@autopr/shared/assistant-message-metadata";
import type { EarlierMessages } from "#/lib/thread-messages-query";
import { readMachineToolPart } from "@autopr/shared/machine-tool-parts";
import { fileSizeOf, isPromptAttachment, isVideo } from "@autopr/shared/prompt-file-part";
import { VideoAttachmentPreview } from "#/components/thread/video-attachment";
import {
  Tool,
  ToolContent,
  ToolHeader,
  ToolInput,
  ToolOutput,
  ExploreToolRow,
} from "#/components/ai-elements/tool";
import type { ToolPart } from "#/lib/tool-parts";
import { useUserPreferences } from "#/lib/user-preferences";
import { COMPACTION_PART } from "@autopr/shared/assistant-parts";
import { toolKind } from "@autopr/shared/tool-parts";
import { ThreadChangedFiles } from "./thread-changed-files";
import { SubagentReportCard, subagentRefOf } from "./thread-subagents";
import {
  changedFilesForMessage,
  mergeChangedFilesWithWorkspace,
  type ThreadChangedFileSummary,
} from "#/lib/thread-diff";
import type { ThreadDiffEntry } from "@autopr/shared/thread-diff";

function isCompactionNotice(part: UIMessage["parts"][number]) {
  return part.type === COMPACTION_PART;
}

function getPartState(part: object) {
  return "state" in part ? part.state : undefined;
}

function getToolState(part: object): ToolPart["state"] {
  const state = getPartState(part);
  if (
    state === "approval-requested" ||
    state === "approval-responded" ||
    state === "input-available" ||
    state === "input-streaming" ||
    state === "output-available" ||
    state === "output-denied" ||
    state === "output-error"
  ) {
    return state;
  }

  return "output-available";
}

function getTextParts(parts: UIMessage["parts"]) {
  const textParts: string[] = [];
  for (const part of parts) {
    if (!isTextUIPart(part)) {
      continue;
    }

    const text = part.text.trim();
    if (text) {
      textParts.push(text);
    }
  }
  return textParts.join("\n\n");
}

function useElapsedSeconds(startedAt: number | undefined) {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (startedAt === undefined) {
      return;
    }

    const interval = window.setInterval(() => setNow(Date.now()), 1000);

    return () => window.clearInterval(interval);
  }, [startedAt]);

  return startedAt === undefined
    ? undefined
    : Math.max(0, Math.floor((now - startedAt) / 1000));
}

function UserMessageCopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  const timeoutRef = useRef<number>(0);

  const copyMessage = useCallback(async () => {
    if (!text) {
      return;
    }

    try {
      await navigator.clipboard.writeText(text);
    } catch {
      return;
    }

    setCopied(true);
    window.clearTimeout(timeoutRef.current);
    timeoutRef.current = window.setTimeout(() => setCopied(false), 1600);
  }, [text]);

  useEffect(
    () => () => {
      window.clearTimeout(timeoutRef.current);
    },
    []
  );

  const Icon = copied ? Check : Copy;

  return (
    <MessageFooter className="mt-1 p-0 opacity-0 transition-opacity duration-150 group-hover/user-message:opacity-100 focus-within:opacity-100">
      <MessageActions>
        <MessageAction
          aria-label={copied ? "Copied message" : "Copy message"}
          className="size-6 disabled:cursor-not-allowed disabled:opacity-30"
          disabled={!text}
          label={copied ? "Copied message" : "Copy message"}
          onClick={() => void copyMessage()}
          tooltip={copied ? "Copied" : "Copy message"}
        >
          <Icon className="size-3.5" aria-hidden="true" />
        </MessageAction>
      </MessageActions>
    </MessageFooter>
  );
}

function ImageAttachmentPreview({
  alt,
  className,
  src,
}: {
  alt: string;
  className?: string;
  src: string;
}) {
  return (
    <Dialog>
      <DialogTrigger
        render={
          <button
            type="button"
            className={cn(
              "block overflow-hidden rounded-[var(--radius-lg)] border border-border/50 bg-muted/30 transition hover:border-border/70 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring/40",
              className
            )}
            aria-label="Open image preview"
          />
        }
      >
        <img
          alt={alt}
          className="h-20 w-28 object-cover sm:h-24 sm:w-36"
          src={src}
        />
      </DialogTrigger>
      <DialogContent className="max-h-[calc(100vh-2rem)] max-w-[calc(100vw-2rem)] gap-0 overflow-hidden rounded-[var(--radius-xl)] border-border/60 bg-background p-0 sm:max-w-[calc(100vw-2rem)]" showCloseButton>
        <DialogTitle className="sr-only">{alt}</DialogTitle>
        <div className="max-h-[calc(100vh-2rem)] overflow-auto bg-muted/30 p-2">
          <img
            alt={alt}
            className="mx-auto max-h-[calc(100vh-3rem)] w-auto max-w-full object-contain"
            src={src}
          />
        </div>
      </DialogContent>
    </Dialog>
  );
}

function ExploreToolGroup({
  defaultOpen = false,
  messageId,
  tools,
  summaryParts,
  anyStreaming,
  onOpenSubagent,
}: {
  defaultOpen?: boolean;
  messageId: string;
  tools: { part: ToolPart; stableKey: string }[];
  summaryParts: string[];
  anyStreaming: boolean;
  onOpenSubagent?: ((ref: string) => void) | undefined;
}) {
  const [isOpen, setIsOpen] = useState(defaultOpen);

  return (
    <div className="my-1.5 w-full min-w-0 font-mono text-xs leading-tight text-muted-foreground/50">
      <button
        type="button"
        onClick={() => setIsOpen((prev) => !prev)}
        className="group/explore flex w-full cursor-pointer items-center gap-1.5 py-0.5 text-left outline-none focus-visible:ring-1 focus-visible:ring-ring"
      >
        <span className="font-medium text-muted-foreground/70">{anyStreaming ? "Exploring" : "Explored"}</span>
        <span className="text-muted-foreground/40">
          {summaryParts.join(", ")}
        </span>
        {anyStreaming ? (
          <span className="ml-auto size-1.5 animate-pulse rounded-full bg-primary/60" />
        ) : null}
      </button>
      {isOpen ? (
        <div className="ml-4 border-l border-border/20 pl-2.5">
          {tools.map((t) => {
            const slug = getToolName(t.part);
            const subagentRef = onOpenSubagent && t.part.state === "output-available"
              ? subagentRefOf(slug, t.part.input, t.part.output)
              : undefined;
            return (
              <ExploreToolRow
                key={`${messageId}-explore-row-${t.stableKey}`}
                slug={slug}
                input={t.part.input}
                state={getToolState(t.part)}
                onOpen={subagentRef && onOpenSubagent ? () => onOpenSubagent(subagentRef) : undefined}
              />
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

function AwaitingAgentIndicator({ startedAt }: { startedAt?: number }) {
  const elapsedSeconds = useElapsedSeconds(startedAt);

  return (
    <output aria-live="polite" aria-label="Agent is thinking">
      <div className="mx-auto w-full max-w-4xl px-4 py-2.5">
        <div className="flex items-center gap-1.5 text-[13px]">
          <Shimmer as="span" duration={1.4}>Thinking</Shimmer>
          {elapsedSeconds !== undefined ? (
            <span className="tabular-nums text-muted-foreground/60">{formatRunDuration(elapsedSeconds)}</span>
          ) : null}
        </div>
      </div>
    </output>
  );
}

function useRunDurationSeconds(active: boolean, startedAt: number | undefined, metadata: unknown) {
  const elapsedSeconds = useElapsedSeconds(active ? startedAt : undefined);
  const [clientRun, setClientRun] = useState<{ startedAt?: number; durationSeconds?: number }>({});

  if (active && startedAt !== undefined && clientRun.startedAt !== startedAt) {
    setClientRun({ startedAt });
  }

  if (!active && clientRun.startedAt !== undefined && clientRun.durationSeconds === undefined) {
    setClientRun({ ...clientRun, durationSeconds: Math.max(0, Math.round((Date.now() - clientRun.startedAt) / 1000)) });
  }

  const persistedRun = readAssistantRunMetadata(metadata);
  return active ? elapsedSeconds : persistedRun?.durationSeconds ?? clientRun.durationSeconds;
}

function runLabel(active: boolean, durationSeconds: number | undefined) {
  const verb = active ? "Working" : "Worked";
  return durationSeconds === undefined ? verb : `${verb} for ${formatRunDuration(durationSeconds)}`;
}

function runUsageLabel(metadata: unknown) {
  const tokenUsage = getAssistantRunUsage(metadata);
  const runCost = getAssistantRunCost(metadata);
  return [
    ...(tokenUsage ? [`${formatTokens(contextTokensFromUsage(tokenUsage))} tokens`] : []),
    ...(runCost && runCost.total > 0 ? [formatRunCost(runCost.total)] : []),
  ].join(" · ") || undefined;
}

function AssistantRunTimerRow({
  active,
  children,
  detailsCount,
  detailsOpen = false,
  metadata,
  startedAt,
}: {
  active: boolean;
  children?: ReactNode;
  detailsCount?: number;
  detailsOpen?: boolean;
  metadata: unknown;
  startedAt?: number;
}) {
  const durationSeconds = useRunDurationSeconds(active, startedAt, metadata);
  const usage = runUsageLabel(metadata);
  const hasSteps = (detailsCount ?? 0) > 0;

  if (durationSeconds === undefined && !hasSteps && !usage) {
    return null;
  }

  const label = runLabel(active, durationSeconds);

  if (!hasSteps && !usage) {
    return (
      <p className="mb-5 mt-1 w-full text-center text-[13px] font-normal tabular-nums text-muted-foreground/75">
        {label}
      </p>
    );
  }

  return (
    <Collapsible className="group mb-5 mt-1 w-full" defaultOpen={detailsOpen}>
      <CollapsibleTrigger
        title={usage}
        className="group/run flex w-full cursor-pointer items-center justify-center text-[13px] font-normal tabular-nums text-muted-foreground/75 outline-none transition-colors hover:text-foreground/85 focus-visible:ring-1 focus-visible:ring-ring/40"
      >
        <span className="relative">
          {label}
          <ChevronDown
            className="absolute left-full top-1/2 ml-1.5 size-3.5 -translate-y-1/2 opacity-0 transition-[opacity,rotate] duration-200 group-hover/run:opacity-60 group-focus-visible/run:opacity-60 group-data-panel-open/run:rotate-180 group-data-panel-open/run:opacity-60 pointer-coarse:opacity-60"
            aria-hidden="true"
          />
        </span>
        <span className="sr-only">Toggle run details</span>
      </CollapsibleTrigger>
      <CollapsibleContent className="overflow-hidden pt-3 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:slide-out-to-top-1 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:slide-in-from-top-1">
        {usage ? <p className="mb-1 text-center text-xs font-normal tabular-nums text-muted-foreground/75">{usage}</p> : null}
        {hasSteps ? (
          <div className="space-y-1.5 border-l border-border/25 pl-3">
            {children}
          </div>
        ) : null}
      </CollapsibleContent>
    </Collapsible>
  );
}

const OLDER_MESSAGES_AT_ONCE = 4;

const latestTurnStart = (messages: UIMessage[]) =>
  Math.max(0, messages.findLastIndex((message) => message.role === "user"));

function useShownMessages(messages: UIMessage[], earlierMessages: EarlierMessages | undefined) {
  const [firstShownId, setFirstShownId] = useState(() => messages[latestTurnStart(messages)]?.id);
  const firstShown = messages.findIndex((message) => message.id === firstShownId);
  const hidden = firstShownId === undefined ? 0 : firstShown === -1 ? latestTurnStart(messages) : firstShown;
  const shown = useMemo(() => hidden === 0 ? messages : messages.slice(hidden), [hidden, messages]);
  const nextShownId = messages[Math.max(0, hidden - OLDER_MESSAGES_AT_ONCE)]?.id;
  const showOlder = useCallback(() => setFirstShownId(nextShownId), [nextShownId]);
  const earlier = useMemo(
    () => hidden > 0 ? { more: true, loading: false, failed: false, load: showOlder } : earlierMessages,
    [earlierMessages, hidden, showOlder],
  );
  return { shown, earlier };
}

export function ThreadMessages({
  messages: allMessages,
  earlierMessages: unloadedMessages,
  ready,
  error,
  initialPrompt,
  awaitingAgentResponse,
  activeAssistantMessageId,
  activeRunStartedAt,
  onSubmitMessage,
  diffEntries,
  workspaceChangedFiles,
  workspaceDiffLoadingFile,
  onSelectChangedFile,
  onOpenSubagent,
  runDetailsOpen,
  emptyState,
}: {
  messages: UIMessage[];
  earlierMessages?: EarlierMessages;
  ready: boolean;
  error?: Error;
  initialPrompt?: string;
  awaitingAgentResponse: boolean;
  activeAssistantMessageId?: string;
  activeRunStartedAt?: number;
  onSubmitMessage: (text: string) => void;
  diffEntries: ThreadDiffEntry[];
  workspaceChangedFiles: GitChangedFile[];
  workspaceDiffLoadingFile?: string;
  onSelectChangedFile?: (file: ThreadChangedFileSummary) => void;
  onOpenSubagent?: ((ref: string) => void) | undefined;
  runDetailsOpen?: boolean;
  emptyState?: ReactNode;
}) {
  const { scrollMessagesToTop } = useUserPreferences().preferences;
  const { shown: messages, earlier: earlierMessages } = useShownMessages(allMessages, unloadedMessages);
  const displayedMessages = useMemo<UIMessage[]>(
    () => messages.length === 0 && initialPrompt
      ? [{ id: "thread-start-prompt", role: "user", parts: [{ type: "text", text: initialPrompt }] }]
      : messages,
    [initialPrompt, messages],
  );
  const keyedMessages = useMemo(() => {
    const keyCounts = new Map<string, number>();
    return displayedMessages.map((message) => {
      const count = keyCounts.get(message.id) ?? 0;
      keyCounts.set(message.id, count + 1);
      return { message, messageKey: count === 0 ? message.id : `${message.id}-${count}` };
    });
  }, [displayedMessages]);
  const [openedAtMessageId] = useState(() => displayedMessages.at(-1)?.id);
  const lastSettledIndex = Math.max(0, displayedMessages.findIndex((message) => message.id === openedAtMessageId));
  const userMessageNavigation: Array<{ id: string; preview: string }> = [];
  for (const message of messages) {
    if (message.role === "user") {
      const text = getTextParts(message.parts).replace(/\s+/g, " ").trim();
      userMessageNavigation.push({
        id: message.id,
        preview: text || "Message with an attachment",
      });
    }
  }

  const latestAssistantMessageId = messages.findLast((message) => message.role === "assistant")?.id;

  return (
  <Conversation autoScroll={!scrollMessagesToTop} className="minimal-scrollbar h-full min-h-0">
    <ConversationContent firstMessageId={displayedMessages[0]?.id} followEnd={!scrollMessagesToTop} className="px-(--chat-gutter) pb-[var(--composer-dock-height,10.5rem)]">
    {displayedMessages !== messages
      ? <div aria-hidden="true" className="h-16 shrink-0" />
      : null}
    {keyedMessages.length === 0 && emptyState ? emptyState : keyedMessages.length === 0 ? (
      <ConversationEmptyState className="mx-auto max-w-4xl items-start px-4 py-10 text-left">
        <div className="max-w-xl">
          <p className="text-[11px] font-medium uppercase tracking-[0.16em] text-muted-foreground">
            Repository thread
          </p>
          <h2 className="mt-2 text-lg font-medium leading-snug text-foreground sm:text-xl">
            Ask the agent to inspect, run, edit, or explain this repository.
          </h2>
        </div>
        <div className="grid w-full gap-2.5 sm:grid-cols-3">
          {[
            "Summarize the repository structure and the likely entry points.",
            "Run the test or typecheck command you find, then report failures.",
            "Find the main TODOs or risky areas before we change anything.",
          ].map((suggestion) => (
            <button
              key={suggestion}
              type="button"
              disabled={!ready}
              onClick={() => void onSubmitMessage(suggestion)}
              className="min-h-[72px] rounded-sm border border-border bg-[color:var(--project-panel-soft)] p-3.5 text-left text-sm leading-relaxed text-foreground transition hover:border-[color:var(--project-selected-strong)] hover:bg-[color:var(--project-selected)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[color:var(--cohere-form-focus)] disabled:cursor-not-allowed disabled:opacity-40"
            >
              {suggestion}
            </button>
          ))}
        </div>
      </ConversationEmptyState>
    ) : null}
  
    {keyedMessages.map(({ message, messageKey }, messageIndex) => {
      const filteredParts = message.parts.filter(Boolean).map(readMachineToolPart);
      type GroupedItem =
        | { kind: "single"; part: (typeof filteredParts)[number]; stableKey: string }
        | { kind: "explore-group"; tools: { part: ToolPart; stableKey: string }[] };
  
      const grouped: GroupedItem[] = [];
      const partKeyCounts = new Map<string, number>();
      for (const part of filteredParts) {
        const keyBase = isToolUIPart(part)
          ? `${part.type}-${part.type === "dynamic-tool" ? part.toolName : "tool"}-${"toolCallId" in part ? part.toolCallId : "pending"}`
          : isTextUIPart(part)
            ? `text-${part.text.slice(0, 32)}`
            : isReasoningUIPart(part)
              ? `reasoning-${part.text.slice(0, 32)}`
              : part.type;
        const keyCount = partKeyCounts.get(keyBase) ?? 0;
        partKeyCounts.set(keyBase, keyCount + 1);
        const stableKey = `${keyBase}-${keyCount}`;
        if (isToolUIPart(part) && toolKind(getToolName(part)) === "other") {
          const last = grouped[grouped.length - 1];
          if (last && last.kind === "explore-group") {
            last.tools.push({ part, stableKey });
          } else {
            grouped.push({ kind: "explore-group", tools: [{ part, stableKey }] });
          }
        } else {
          grouped.push({ kind: "single", part, stableKey });
        }
      }
  
      const isUser = message.role === "user";
      const pilotMessage = isUser ? pilotMessageOf(message.metadata) : undefined;
      const crewReport = pilotMessage?.kind === "crew_report" && pilotMessage.reports.length > 0 ? pilotMessage.reports : undefined;
      const subagentMessage = isUser ? subagentMessageOf(message.metadata) : undefined;
      const subagentReport = subagentMessage?.kind === "report" && subagentMessage.reports.length > 0 ? subagentMessage.reports : undefined;
      const messageChangedFiles = !isUser && message.id !== activeAssistantMessageId
        ? changedFilesForMessage(diffEntries, message.id)
        : [];
      const changedFiles = mergeChangedFilesWithWorkspace(
        messageChangedFiles,
        !isUser && message.id === latestAssistantMessageId && message.id !== activeAssistantMessageId
          ? workspaceChangedFiles
          : [],
      );
      const messageText = isUser ? getTextParts(message.parts) : "";
      const isImageFileItem = (item: GroupedItem) =>
        item.kind === "single" && isFileUIPart(item.part) && isPromptAttachment(item.part.mediaType);
      const imageFileItems = isUser ? grouped.filter(isImageFileItem) : [];
      const displayGrouped = isUser
        ? grouped.filter((item) => !isImageFileItem(item))
        : grouped;
      const isRunStepItem = (item: GroupedItem) => {
        if (item.kind === "explore-group") {
          return true;
        }

        const { part } = item;
        return isReasoningUIPart(part) || isCompactionNotice(part) || isToolUIPart(part);
      };
      const isTextItem = (item: GroupedItem) => item.kind === "single" && isTextUIPart(item.part) && item.part.text.trim() !== "";
      const replyStartIndex = displayGrouped.slice(0, displayGrouped.findLastIndex(isTextItem)).findLastIndex(isRunStepItem) + 1;
      const isRunDetailItem = (item: GroupedItem, index: number) =>
        isRunStepItem(item) || (index < replyStartIndex && isTextItem(item));
      const runDetailItems = displayGrouped.filter(isRunDetailItem);
      const mainDisplayGrouped = displayGrouped.filter((item, index) => !isRunDetailItem(item, index));
      const renderGroupedItem = (item: GroupedItem, location: "main" | "run-details") => {
        const keyScope = `${message.id}-${location}`;

        if (item.kind === "explore-group") {
          const { tools } = item;
          const counts: Record<string, number> = {};
          for (const t of tools) {
            const label = getToolName(t.part).replace(/_/g, " ");
            counts[label] = (counts[label] ?? 0) + 1;
          }
          const summaryParts = Object.entries(counts).map(
            ([name, count]) => `${count} ${count === 1 ? name : name + "s"}`
          );
          const anyStreaming = tools.some((t) => {
            const s = getToolState(t.part);
            return s === "input-streaming" || s === "input-available";
          });

          return (
            <ExploreToolGroup
              key={`${keyScope}-explore-${tools[0].stableKey}`}
              messageId={message.id}
              tools={tools}
              summaryParts={summaryParts}
              anyStreaming={anyStreaming}
              defaultOpen={location === "run-details"}
              onOpenSubagent={onOpenSubagent}
            />
          );
        }

        const { part, stableKey } = item;

        if (isReasoningUIPart(part)) {
          const partState = getPartState(part);
          return (
            <Reasoning
              key={`${keyScope}-reasoning-${stableKey}`}
              defaultOpen={location === "run-details" ? true : undefined}
              isStreaming={partState === "streaming"}
            >
              <ReasoningTrigger />
              <ReasoningContent>{part.text}</ReasoningContent>
            </Reasoning>
          );
        }

        if (isTextUIPart(part)) {
          const partState = getPartState(part);
          const response = (
            <MessageResponse
              key={`${keyScope}-text-${stableKey}`}
              className={cn(location === "run-details" && "!text-muted-foreground")}
              isAnimating={partState === "streaming"}
            >
              {part.text}
            </MessageResponse>
          );
          return isUser ? response : (
            <div key={`${keyScope}-text-${stableKey}`} data-quote-source="">
              {response}
            </div>
          );
        }

        if (isFileUIPart(part)) {
          if (part.mediaType.startsWith("image/")) {
            return (
              <ImageAttachmentPreview
                key={`${keyScope}-file-${stableKey}`}
                alt={part.filename ?? "Attached image"}
                className="ml-auto mt-3 h-20 w-28 sm:h-24 sm:w-36"
                src={part.url}
              />
            );
          }

          return (
            <a
              key={`${keyScope}-file-${stableKey}`}
              className="w-fit max-w-full truncate border border-border bg-muted px-2.5 py-1.5 font-mono text-xs text-muted-foreground hover:text-foreground"
              href={part.url}
              rel="noreferrer"
              target="_blank"
            >
              {part.filename ?? part.mediaType}
            </a>
          );
        }

        if (isToolUIPart(part)) {
          const partState = getToolState(part);
          const { input, output, errorText } = part;
          const toolSlug = getToolName(part);

          const defaultToolOpen = partState !== "output-available";

          return (
            <Tool
              key={`${keyScope}-tool-${stableKey}`}
              className={cn(
                toolKind(toolSlug) !== "other" &&
                  "my-1.5 overflow-hidden rounded-lg border border-border/70 bg-card text-muted-foreground shadow-none",
              )}
              data-tool={toolKind(toolSlug)}
              defaultOpen={defaultToolOpen}
            >
              <ToolHeader input={input} state={partState} slug={toolSlug} />
              <ToolContent>
                {input !== undefined ? (
                  <ToolInput
                    input={input}
                    state={partState}
                    slug={toolSlug}
                  />
                ) : null}
                <ToolOutput
                  errorText={errorText}
                  output={output}
                  slug={toolSlug}
                />
              </ToolContent>
            </Tool>
          );
        }

        if (part.type === "step-start") {
          return null;
        }

        if (isCompactionNotice(part)) {
          return (
            <div
              key={`${keyScope}-part-${stableKey}`}
              className="my-2 flex items-center gap-3 text-xs text-muted-foreground"
              data-part="compaction"
            >
              <span className="h-px flex-1 bg-border/60" />
              Earlier steps summarized to free up context
              <span className="h-px flex-1 bg-border/60" />
            </div>
          );
        }

        return (
          <div
            key={`${keyScope}-part-${stableKey}`}
            className="rounded-md border border-dashed border-border/50 px-3 py-2 font-mono text-xs text-muted-foreground"
          >
            {part.type}
          </div>
        );
      };
  
      return (
        <ConversationMessage
          key={messageKey}
          messageId={message.id}
          className={cn(messageIndex === 0 && displayedMessages === messages && "mt-auto")}
          scrollAnchor={isUser && scrollMessagesToTop}
        >
          <MessageGroup className="gap-0">
            <Message
              from={message.role}
              align={crewReport ? "start" : undefined}
              className={cn(
                "mx-auto w-full min-w-0 max-w-4xl px-4",
                isUser ? "py-2.5" : "py-3.5",
                messageIndex <= lastSettledIndex && "animate-none!",
              )}
            >
              <MessageContent
                className={cn(
                  "gap-1.5 overflow-visible",
                  isUser && "group/user-message relative",
                )}
              >
                {isUser && isAutopilotWakeMetadata(message.metadata) ? (
                  <p className="text-[11px] text-muted-foreground">Sent automatically by Autopr autopilot</p>
                ) : null}
                {isUser && pilotMessage && !crewReport ? (
                  <p className="text-[11px] text-muted-foreground">
                    {pilotMessage.kind === "crew_report" ? "Sent automatically by the crew" : `From Pilot ${pilotMessage.name}`.trim()}
                  </p>
                ) : null}
                {subagentMessage?.kind === "from_parent" ? (
                  <p className="text-[11px] text-muted-foreground">
                    From the parent thread to {subagentLabel(subagentMessage.path)}
                  </p>
                ) : null}
                {imageFileItems.length > 0 ? (
                  <div className="flex max-w-full flex-row-reverse flex-wrap gap-2">
                    {imageFileItems.map((item) => {
                      if (item.kind !== "single" || !isFileUIPart(item.part)) {
                        return null;
                      }

                      if (isVideo(item.part.mediaType)) {
                        return (
                          <VideoAttachmentPreview
                            key={`${message.id}-floating-file-${item.stableKey}`}
                            filename={item.part.filename ?? "Video"}
                            mediaType={item.part.mediaType}
                            url={item.part.url}
                            size={fileSizeOf(item.part)}
                          />
                        );
                      }

                      return (
                        <ImageAttachmentPreview
                          key={`${message.id}-floating-file-${item.stableKey}`}
                          alt={item.part.filename ?? "Attached image"}
                          className="h-20 w-28 sm:h-24 sm:w-36"
                          src={item.part.url}
                        />
                      );
                    })}
                  </div>
                ) : null}
                {subagentReport ? (
                  <SubagentReportCard
                    reports={subagentReport}
                    onOpen={onOpenSubagent ? (report) => onOpenSubagent(report.path) : undefined}
                  >
                    {mainDisplayGrouped.map((item) => renderGroupedItem(item, "main"))}
                  </SubagentReportCard>
                ) : crewReport ? (
                  <CrewReportCard reports={crewReport}>
                    {mainDisplayGrouped.map((item) => renderGroupedItem(item, "main"))}
                  </CrewReportCard>
                ) : !isUser || mainDisplayGrouped.length > 0 ? (
                  <div
                    className={cn(
                      "min-w-0 max-w-full",
                      isUser
                        ? "rounded-[var(--radius-xl)] bg-foreground/[0.06] px-3.5 py-2.5 text-[14px] leading-[1.65] text-foreground [overflow-wrap:anywhere]"
                        : "w-full",
                    )}
                  >
                    {!isUser ? (
                      <MessageHeader className="block max-w-none p-0 text-inherit">
                        <AssistantRunTimerRow
                          active={message.id === activeAssistantMessageId}
                          detailsCount={runDetailItems.length}
                          detailsOpen={runDetailsOpen}
                          metadata={message.metadata}
                          startedAt={activeRunStartedAt}
                        >
                          {runDetailItems.map((item) => renderGroupedItem(item, "run-details"))}
                        </AssistantRunTimerRow>
                      </MessageHeader>
                    ) : null}
                    {mainDisplayGrouped.map((item) => renderGroupedItem(item, "main"))}
                    {!isUser && onSelectChangedFile ? (
                      <ThreadChangedFiles
                        files={changedFiles}
                        loadingFile={workspaceDiffLoadingFile}
                        onSelect={onSelectChangedFile}
                      />
                    ) : null}
                  </div>
                ) : null}
                {isUser ? <UserMessageCopyButton text={messageText} /> : null}
              </MessageContent>
            </Message>
          </MessageGroup>
        </ConversationMessage>
      );
    })}
  
    {error ? (
      <div className="w-full min-w-0 max-w-full" role="alert">
        <div className="mx-auto w-full min-w-0 max-w-4xl px-4 py-3">
          <div className="rounded-[var(--radius-lg)] border border-destructive/25 bg-destructive/5 px-3.5 py-2.5">
            <p className="break-words text-[13px] text-destructive [overflow-wrap:anywhere]">{error.message}</p>
          </div>
        </div>
      </div>
    ) : null}
  
    {awaitingAgentResponse || displayedMessages !== messages ? <AwaitingAgentIndicator startedAt={activeRunStartedAt} /> : null}
    <div className="h-8 shrink-0" />
    {earlierMessages?.more ? (
      <ConversationLoadEarlier
        loading={earlierMessages.loading}
        failed={earlierMessages.failed}
        onLoad={earlierMessages.load}
      />
    ) : null}
    </ConversationContent>
    <ConversationMessageNavigation messages={userMessageNavigation} />
    <ConversationScrollButton className="bottom-[calc(var(--composer-dock-height,10.5rem)+0.5rem)]" />
  </Conversation>
  );
}
