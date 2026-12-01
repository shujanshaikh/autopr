import type { GitChangedFile } from "@autopr/backend/convex/lib/gitStatus";
import { isAutopilotWakeMetadata } from "@autopr/backend/convex/lib/autopilot";
import { pilotMessageOf } from "@autopr/shared/pilot";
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
import { getToolName, isFileUIPart, isReasoningUIPart, isTextUIPart, isToolUIPart, type UIMessage } from "ai";
import { Bot, Check, ChevronDown, Copy } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";

import {
  Conversation,
  ConversationContent,
  ConversationEmptyState,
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
import { toLegacyToolPart } from "@autopr/shared/sandbox-tool-parts";
import {
  Tool,
  ToolContent,
  ToolHeader,
  ToolInput,
  ToolOutput,
  ToolRecordingOutput,
  ExploreToolRow,
} from "#/components/ai-elements/tool";
import { isComputerRecordingTool, type ToolPart } from "#/lib/tool-parts";
import { useUserPreferences } from "#/lib/user-preferences";
import { isContentDetailsOutput, isExploreTool, PLAN_TOOL_NAME } from "@autopr/shared/tool-parts";
import { ThreadChangedFiles } from "./thread-changed-files";
import {
  changedFilesForMessage,
  mergeChangedFilesWithWorkspace,
  type ThreadChangedFileSummary,
} from "#/lib/thread-diff";
import type { ThreadDiffEntry } from "@autopr/shared/thread-diff";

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
}: {
  defaultOpen?: boolean;
  messageId: string;
  tools: { part: ToolPart; stableKey: string }[];
  summaryParts: string[];
  anyStreaming: boolean;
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
            return (
              <ExploreToolRow
                key={`${messageId}-explore-row-${t.stableKey}`}
                slug={getToolName(t.part)}
                input={t.part.input}
                state={getToolState(t.part)}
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
      <div className="mx-auto max-w-[680px] px-6 py-2.5 sm:px-8">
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

function AssistantRunSummary({ active, durationSeconds, metadata }: { active: boolean; durationSeconds?: number; metadata: unknown }) {
  const tokenUsage = getAssistantRunUsage(metadata);
  const tokenCount = tokenUsage ? contextTokensFromUsage(tokenUsage) : undefined;
  const runCost = getAssistantRunCost(metadata);

  return (
    <>
      <span className="tabular-nums">
        {durationSeconds === undefined
          ? active ? "Working" : "Worked"
          : `${active ? "Working" : "Worked"} for ${formatRunDuration(durationSeconds)}`}
      </span>
      {tokenCount !== undefined ? (
        <>
          <span aria-hidden="true" className="h-3 w-px bg-border/70" />
          <span className="tabular-nums">{formatTokens(tokenCount)} tokens</span>
        </>
      ) : null}
      {runCost && runCost.total > 0 ? (
        <>
          <span aria-hidden="true" className="h-3 w-px bg-border/70" />
          <span className="tabular-nums">{formatRunCost(runCost.total)}</span>
        </>
      ) : null}
    </>
  );
}

function AssistantRunTimerRow({
  active,
  children,
  detailsCount,
  metadata,
  startedAt,
}: {
  active: boolean;
  children?: ReactNode;
  detailsCount?: number;
  metadata: unknown;
  startedAt?: number;
}) {
  const durationSeconds = useRunDurationSeconds(active, startedAt, metadata);
  const hasDetails = (detailsCount ?? 0) > 0;

  if (durationSeconds === undefined && !hasDetails) {
    return null;
  }

  const summary = <AssistantRunSummary active={active} durationSeconds={durationSeconds} metadata={metadata} />;

  if (!hasDetails) {
    return (
      <div className="mb-2.5 flex w-full flex-wrap items-center gap-x-2 gap-y-1 text-xs font-medium text-muted-foreground/75">
        {summary}
      </div>
    );
  }

  return (
    <Collapsible className="group mb-2.5 w-full" defaultOpen={false}>
      <CollapsibleTrigger className="flex w-full cursor-pointer flex-wrap items-center gap-x-2 gap-y-1 text-left text-xs font-medium text-muted-foreground/75 outline-none transition-colors hover:text-foreground/85 focus-visible:ring-1 focus-visible:ring-ring/40">
        <ChevronDown
          className="size-3.5 shrink-0 text-muted-foreground/60 transition-transform duration-200 group-data-[state=open]:rotate-180"
          aria-hidden="true"
        />
        {summary}
        <span className="sr-only">Toggle run details</span>
      </CollapsibleTrigger>
      <CollapsibleContent className="overflow-hidden pt-2 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:slide-out-to-top-1 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:slide-in-from-top-1">
        <div className="space-y-1.5 border-l border-border/25 pl-3">
          {children}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

export function ThreadMessages({
  messages,
  ready,
  error,
  initialPrompt,
  awaitingAgentResponse,
  activeAssistantMessageId,
  activeRunStartedAt,
  recordingPlaybackBasePath,
  onSubmitMessage,
  diffEntries,
  workspaceChangedFiles,
  workspaceDiffLoadingFile,
  onSelectChangedFile,
  emptyState,
}: {
  messages: UIMessage[];
  ready: boolean;
  error?: Error;
  initialPrompt?: string;
  awaitingAgentResponse: boolean;
  activeAssistantMessageId?: string;
  activeRunStartedAt?: number;
  recordingPlaybackBasePath?: string;
  onSubmitMessage: (text: string) => void;
  diffEntries: ThreadDiffEntry[];
  workspaceChangedFiles: GitChangedFile[];
  workspaceDiffLoadingFile?: string;
  onSelectChangedFile?: (file: ThreadChangedFileSummary) => void;
  emptyState?: ReactNode;
}) {
  const { scrollMessagesToTop } = useUserPreferences().preferences;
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
    <ConversationContent className="pb-[var(--composer-dock-height,10.5rem)]">
    {displayedMessages !== messages
      ? <div aria-hidden="true" className="h-16 shrink-0" />
      : keyedMessages.length > 0 ? <div aria-hidden="true" className="min-h-0 flex-1" /> : null}
    {keyedMessages.length === 0 && emptyState ? emptyState : keyedMessages.length === 0 ? (
      <ConversationEmptyState className="mx-auto max-w-[680px] items-start px-6 py-10 text-left sm:px-8" icon={<Bot className="size-6 text-muted-foreground" />}>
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
  
    {keyedMessages.map(({ message, messageKey }) => {
      const filteredParts = message.parts.filter(Boolean).map(toLegacyToolPart);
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
        if (isToolUIPart(part) && isExploreTool(part.type, getToolName(part))) {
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
        item.kind === "single" && isFileUIPart(item.part) && item.part.mediaType.startsWith("image/");
      const isComputerRecordingItem = (item: GroupedItem) => {
        if (item.kind !== "single" || !isToolUIPart(item.part)) {
          return false;
        }

        return getToolName(item.part) === "computer"
          && isComputerRecordingTool(item.part.input, item.part.output, getToolState(item.part));
      };
      const imageFileItems = isUser ? grouped.filter(isImageFileItem) : [];
      const displayGrouped = isUser
        ? grouped.filter((item) => !isImageFileItem(item))
        : grouped;
      const recordingItems = !isUser ? displayGrouped.filter(isComputerRecordingItem) : [];
      const isVisibleRunDetailItem = (item: GroupedItem) => {
        if (isComputerRecordingItem(item)) {
          return false;
        }

        if (item.kind === "explore-group") {
          return true;
        }

        const { part } = item;
        if (isReasoningUIPart(part)) {
          return true;
        }
        if (!isToolUIPart(part)) {
          return false;
        }

        const toolName = getToolName(part);
        if (toolName === PLAN_TOOL_NAME) {
          return false;
        }
        return toolName !== "computer"
          || isComputerRecordingTool(part.input, part.output, getToolState(part));
      };
      const runDetailItems = !isUser ? displayGrouped.filter(isVisibleRunDetailItem) : [];
      const mainDisplayGrouped =
        runDetailItems.length > 0 || recordingItems.length > 0
          ? displayGrouped.filter(
              (item) => !isVisibleRunDetailItem(item) && !isComputerRecordingItem(item)
            )
          : displayGrouped;
      const renderRecordingItem = (item: GroupedItem) => {
        if (item.kind !== "single" || !isToolUIPart(item.part)) {
          return null;
        }

        const output = "output" in item.part ? item.part.output : undefined;

        return (
          <ToolRecordingOutput
            key={`${message.id}-recording-${item.stableKey}`}
            className="mb-2"
            output={output}
            recordingPlaybackBasePath={recordingPlaybackBasePath}
          />
        );
      };
      const renderGroupedItem = (item: GroupedItem, location: "main" | "run-details") => {
        const keyScope = `${message.id}-${location}`;

        if (item.kind === "explore-group") {
          const { tools } = item;
          const counts: Record<string, number> = {};
          for (const t of tools) {
            const slug = getToolName(t.part);
            const label = slug === "find" ? "glob" : slug;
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
          return (
            <MessageResponse key={`${keyScope}-text-${stableKey}`} isAnimating={partState === "streaming"}>
              {part.text}
            </MessageResponse>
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

          if (
            toolSlug === "computer" &&
            !isComputerRecordingTool(input, output, partState)
          ) {
            return null;
          }
          const defaultToolOpen = partState !== "output-available";

          if (toolSlug === PLAN_TOOL_NAME) {
            return (
              <Tool key={`${keyScope}-tool-${stableKey}`} className="my-1.5" data-tool={toolSlug} defaultOpen={defaultToolOpen}>
                <ToolHeader input={input} output={output} state={partState} slug={toolSlug} />
                <ToolContent>
                  <MessageResponse className="mt-2 border-l border-border/70 pl-3">
                    {isContentDetailsOutput(output) ? output.content : ""}
                  </MessageResponse>
                </ToolContent>
              </Tool>
            );
          }

          return (
            <Tool
              key={`${keyScope}-tool-${stableKey}`}
              className={cn(
                (toolSlug === "bash" || toolSlug === "edit" || toolSlug === "write") &&
                  "my-1.5 overflow-hidden rounded-lg border border-border/70 bg-card text-muted-foreground shadow-none",
              )}
              data-tool={toolSlug}
              defaultOpen={defaultToolOpen}
            >
              <ToolHeader input={input} output={output} state={partState} slug={toolSlug} />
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
                  recordingPlaybackBasePath={recordingPlaybackBasePath}
                  slug={toolSlug}
                />
              </ToolContent>
            </Tool>
          );
        }

        if (part.type === "step-start") {
          return null;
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
          scrollAnchor={isUser && scrollMessagesToTop}
        >
          <MessageGroup className="gap-0">
            <Message
              from={message.role}
              align={crewReport ? "start" : undefined}
              className={cn(
                "mx-auto w-full min-w-0 max-w-[680px] px-6 py-3 sm:px-8",
                isUser ? "py-2.5" : "py-3.5",
                messageKey === keyedMessages[0]?.messageKey && "animate-none!",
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
                {imageFileItems.length > 0 ? (
                  <div className="flex max-w-full flex-row-reverse flex-wrap gap-2">
                    {imageFileItems.map((item) => {
                      if (item.kind !== "single" || !isFileUIPart(item.part)) {
                        return null;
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
                {crewReport ? (
                  <CrewReportCard reports={crewReport}>
                    {mainDisplayGrouped.map((item) => renderGroupedItem(item, "main"))}
                  </CrewReportCard>
                ) : !isUser || mainDisplayGrouped.length > 0 ? (
                  <div
                    className={cn(
                      "min-w-0 max-w-full",
                      isUser
                        ? "rounded-[var(--radius-xxl)] border border-border/45 bg-muted/45 px-3.5 py-2.5 text-[14px] leading-[1.65] text-foreground [overflow-wrap:anywhere] dark:bg-muted/30"
                        : "w-full",
                    )}
                  >
                    {!isUser ? (
                      <MessageHeader className="block max-w-none p-0 text-inherit">
                        <AssistantRunTimerRow
                          active={message.id === activeAssistantMessageId}
                          detailsCount={runDetailItems.length}
                          metadata={message.metadata}
                          startedAt={activeRunStartedAt}
                        >
                          {runDetailItems.map((item) => renderGroupedItem(item, "run-details"))}
                        </AssistantRunTimerRow>
                      </MessageHeader>
                    ) : null}
                    {!isUser ? recordingItems.map(renderRecordingItem) : null}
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
        <div className="mx-auto w-full min-w-0 max-w-[680px] px-6 py-3 sm:px-8">
          <div className="rounded-[var(--radius-lg)] border border-destructive/25 bg-destructive/5 px-3.5 py-2.5">
            <p className="break-words text-[13px] text-destructive [overflow-wrap:anywhere]">{error.message}</p>
          </div>
        </div>
      </div>
    ) : null}
  
    {awaitingAgentResponse || displayedMessages !== messages ? <AwaitingAgentIndicator startedAt={activeRunStartedAt} /> : null}
    <div className="h-8 shrink-0" />
    </ConversationContent>
    <ConversationMessageNavigation messages={userMessageNavigation} />
    <ConversationScrollButton className="bottom-[calc(var(--composer-dock-height,10.5rem)+0.5rem)]" />
  </Conversation>
  );
}
