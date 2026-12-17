import { isPromptAttachment } from "@autopr/shared/prompt-file-part";
import { cn } from "@autopr/ui/lib/utils";
import { GitBranch, GitCompareArrows, MessageSquare } from "lucide-react";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";

import {
  Message,
  MessageContent,
  MessageGroup,
} from "#/components/ai-elements/message-primitives";
import {
  PromptInput,
  PromptInputBody,
  PromptInputProvider,
  PromptInputSubmit,
  PromptInputTextarea,
} from "#/components/ai-elements/prompt-input";
import { MobileSidebarTrigger } from "#/components/mobile-sidebar-trigger";
import {
  AwaitingAgentIndicator,
  type PromptAttachmentPreview,
  USER_MESSAGE_BUBBLE_CLASS,
  UserMessageCopyButton,
  UserPromptAttachments,
} from "#/components/thread/thread-message-primitives";

const ignore = () => undefined;

export function ThreadHeaderTitle({ title, subtitle, icon }: { title: string; subtitle?: string; icon?: ReactNode }) {
  return (
    <>
      <p className="truncate text-[15px] font-medium leading-5 text-foreground lg:inline-flex lg:h-8 lg:min-w-24 lg:max-w-[26rem] lg:items-center lg:gap-2 lg:rounded-[8px] lg:bg-foreground/[0.08] lg:px-2.5 lg:text-[13px]">
        {icon ?? <MessageSquare className="hidden size-3.5 shrink-0 opacity-70 lg:block" aria-hidden="true" />}
        <span className="min-w-0 truncate">{title}</span>
      </p>
      {subtitle ? (
        <p className="mt-0.5 flex min-w-0 items-center gap-1 text-muted-foreground lg:hidden">
          <GitBranch className="size-3 shrink-0 opacity-70" aria-hidden="true" />
          <span className="min-w-0 truncate font-mono text-[11px] leading-4">{subtitle}</span>
        </p>
      ) : null}
    </>
  );
}

export function ThreadHeaderBar({ children }: { children: ReactNode }) {
  return (
    <header className="relative z-10 flex h-14 shrink-0 items-center bg-[color:var(--project-panel)] pl-1.5 md:pl-0 lg:h-12 lg:border-b lg:border-[color:var(--project-strong-line)]">
      <MobileSidebarTrigger />
      {children}
    </header>
  );
}

export function ThreadViewTabs({
  changesOpen,
  changesCount,
  disabled,
  onChangesOpenChange,
}: {
  changesOpen: boolean;
  changesCount?: string;
  disabled?: boolean;
  onChangesOpenChange: (open: boolean) => void;
}) {
  return (
    <nav
      aria-label="Thread view"
      className="shrink-0 border-b border-[color:var(--project-strong-line)] bg-[color:var(--project-panel)] px-3 pb-2.5 lg:hidden"
    >
      <div className="relative grid h-9 grid-cols-2 rounded-[11px] bg-[color:var(--project-panel-soft)] p-[3px]">
        <span
          aria-hidden="true"
          className={cn(
            "thread-view-tab-indicator absolute inset-y-[3px] left-[3px] w-[calc(50%-3px)] rounded-[8px] transition-transform duration-300 ease-[var(--ease-ui-snappy)] motion-reduce:transition-none",
            changesOpen && "translate-x-full",
          )}
        />
        <button
          type="button"
          aria-controls={disabled ? undefined : "thread-chat-panel"}
          aria-pressed={!changesOpen}
          disabled={disabled}
          onClick={() => onChangesOpenChange(false)}
          className={cn(threadViewTabClassName, !changesOpen ? "text-foreground" : "text-muted-foreground")}
        >
          <MessageSquare className="size-3.5" aria-hidden="true" />
          Chat
        </button>
        <button
          type="button"
          aria-controls={disabled ? undefined : "thread-changes-panel"}
          aria-pressed={changesOpen}
          disabled={disabled}
          onClick={() => onChangesOpenChange(true)}
          className={cn(threadViewTabClassName, changesOpen ? "text-foreground" : "text-muted-foreground")}
        >
          <GitCompareArrows className="size-3.5" aria-hidden="true" />
          Changes
          {changesCount ? (
            <span className="min-w-4.5 rounded-full bg-primary px-1.5 text-center font-mono text-[10px] leading-4 tabular-nums text-primary-foreground">
              {changesCount}
            </span>
          ) : null}
        </button>
      </div>
    </nav>
  );
}

const threadViewTabClassName =
  "relative inline-flex min-w-0 items-center justify-center gap-1.5 rounded-[8px] text-[13px] font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-[color:var(--cohere-form-focus)] disabled:opacity-60";

export function ThreadStartPreview({
  prompt,
  attachments,
  header,
}: {
  prompt?: string;
  attachments?: readonly PromptAttachmentPreview[];
  header?: string;
}) {
  const [startedAt] = useState(() => Date.now());
  const dockRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const dock = dockRef.current;
    const panel = dock?.parentElement;
    if (!dock || !panel || typeof ResizeObserver === "undefined") return;
    panel.style.setProperty("--composer-dock-height", `${dock.offsetHeight}px`);
    const observer = new ResizeObserver(() => {
      panel.style.setProperty("--composer-dock-height", `${dock.offsetHeight}px`);
    });
    observer.observe(dock);
    return () => observer.disconnect();
  }, []);

  const promptAttachments = attachments?.filter((item) => isPromptAttachment(item.mediaType)) ?? [];
  const otherAttachments = attachments?.filter((item) => !isPromptAttachment(item.mediaType)) ?? [];
  const trimmedPrompt = prompt?.trim() ?? "";
  const hasPrompt = Boolean(prompt || promptAttachments.length > 0 || otherAttachments.length > 0);
  const paragraphs = prompt ? prompt.split(/\n{2,}/) : [];

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      {header ? (
        <ThreadHeaderBar>
          <div className="min-w-0 flex-1 px-1.5 md:pl-3 lg:flex lg:items-center lg:gap-1 lg:pl-2.5">
            <ThreadHeaderTitle title={header} />
          </div>
        </ThreadHeaderBar>
      ) : null}
      {header ? <ThreadViewTabs changesOpen={false} disabled onChangesOpenChange={ignore} /> : null}
      <section aria-busy="true" className="relative flex min-h-0 w-full min-w-0 flex-1 flex-col overflow-hidden [--chat-gutter:0.75rem] sm:[--chat-gutter:2rem]">
        <div className="relative min-h-0 min-w-0 flex-1 overflow-hidden">
          <div className="minimal-scrollbar relative flex h-full min-h-0 w-full min-w-0 flex-1 overflow-hidden">
            <div
              data-slot="conversation-viewport"
              className="h-full w-full min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain"
            >
              <div className="relative flex min-h-full w-full min-w-0 max-w-full flex-col gap-0 px-(--chat-gutter) pb-[var(--composer-dock-height,10.5rem)]">
                {hasPrompt ? (
                  <>
                    <div aria-hidden="true" className="h-16 shrink-0" />
                    <div data-message-id="thread-start-prompt" className="w-full min-w-0 max-w-full">
                      <MessageGroup className="gap-0">
                        <Message
                          from="user"
                          className="mx-auto w-full min-w-0 max-w-4xl px-4 py-2.5 animate-none!"
                        >
                          <MessageContent className="gap-1.5 overflow-visible group/user-message relative">
                            <UserPromptAttachments attachments={promptAttachments} />
                            {prompt || otherAttachments.length > 0 ? (
                              <div className={cn("min-w-0 max-w-full", USER_MESSAGE_BUBBLE_CLASS)}>
                                {prompt ? (
                                  <div className="w-full min-w-0 text-[14px] leading-[1.7] text-foreground/85 [&>*+*]:mt-5.5 [&>*:first-child]:mt-0 [&>*:last-child]:mb-0">
                                    {paragraphs.map((paragraph, index) => (
                                      <p key={index} className="my-0 whitespace-pre-wrap text-[14px] leading-[1.7]">
                                        {paragraph}
                                      </p>
                                    ))}
                                  </div>
                                ) : null}
                                {otherAttachments.map((file, index) => (
                                  <a
                                    key={file.id ?? `${file.url}-${index}`}
                                    className="w-fit max-w-full truncate border border-border bg-muted px-2.5 py-1.5 font-mono text-xs text-muted-foreground hover:text-foreground"
                                    href={file.url}
                                    rel="noreferrer"
                                    target="_blank"
                                  >
                                    {file.filename ?? file.mediaType}
                                  </a>
                                ))}
                              </div>
                            ) : null}
                            <UserMessageCopyButton text={trimmedPrompt} />
                          </MessageContent>
                        </Message>
                      </MessageGroup>
                    </div>
                    <AwaitingAgentIndicator startedAt={startedAt} />
                  </>
                ) : null}
                <div className="h-8 shrink-0" />
              </div>
            </div>
          </div>
        </div>
        <div ref={dockRef} inert={!hasPrompt} className="autopr-composer-dock pointer-events-none absolute inset-x-0 bottom-0 z-20 min-w-0 px-(--chat-gutter) pb-[max(0.5rem,env(safe-area-inset-bottom))] pt-10 sm:pb-[max(0.75rem,env(safe-area-inset-bottom))]">
          <div className="mx-auto w-full min-w-0 max-w-4xl">
            <PromptInputProvider>
              <PromptInput className="autopr-chat-composer relative z-10 min-w-0 max-w-full" onSubmit={ignore}>
                <PromptInputBody className="flex w-full min-w-0 items-end">
                  <div className="relative min-w-0 flex-1">
                    <PromptInputTextarea
                      disabled={hasPrompt}
                      placeholder="Ask anything, or describe the next change"
                      rows={1}
                      aria-label="Follow-up prompt"
                      className="autopr-composer-textarea max-h-50 resize-none py-2.5 pr-2 pl-4 text-[14px] leading-relaxed"
                    />
                  </div>
                  <div className="flex shrink-0 items-center gap-1 py-1.5 pr-1.5">
                    <span aria-hidden="true" className="size-8" />
                    <PromptInputSubmit className="size-8 shrink-0 rounded-lg" status={hasPrompt ? "submitted" : "ready"} disabled={hasPrompt} />
                  </div>
                </PromptInputBody>
              </PromptInput>
              <div className="flex h-8.5 min-w-0 items-center px-1.5 pt-1.5" />
            </PromptInputProvider>
          </div>
        </div>
      </section>
    </div>
  );
}
