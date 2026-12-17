import { cn } from "@autopr/ui/lib/utils";
import { GitBranch, GitCompareArrows, MessageSquare } from "lucide-react";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";

import {
  PromptInput,
  PromptInputBody,
  PromptInputProvider,
  PromptInputSubmit,
  PromptInputTextarea,
} from "#/components/ai-elements/prompt-input";
import { MobileSidebarTrigger } from "#/components/mobile-sidebar-trigger";
import { ThreadMessages } from "#/components/thread/thread-messages";

const NO_MESSAGES: never[] = [];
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

export function ThreadStartPreview({ prompt, header }: { prompt?: string; header?: string }) {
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
          <ThreadMessages
            messages={NO_MESSAGES}
            ready={false}
            initialPrompt={prompt}
            awaitingAgentResponse={Boolean(prompt)}
            emptyState={prompt ? undefined : <></>}
            activeRunStartedAt={startedAt}
            onSubmitMessage={ignore}
            diffEntries={NO_MESSAGES}
            workspaceChangedFiles={NO_MESSAGES}
            onSelectChangedFile={ignore}
          />
        </div>
        <div ref={dockRef} inert={!prompt} className="autopr-composer-dock pointer-events-none absolute inset-x-0 bottom-0 z-20 min-w-0 px-(--chat-gutter) pb-[max(0.5rem,env(safe-area-inset-bottom))] pt-10 sm:pb-[max(0.75rem,env(safe-area-inset-bottom))]">
          <div className="mx-auto w-full min-w-0 max-w-4xl">
            <PromptInputProvider>
              <PromptInput className="autopr-chat-composer relative z-10 min-w-0 max-w-full" onSubmit={ignore}>
                <PromptInputBody className="flex w-full min-w-0 items-end">
                  <div className="relative min-w-0 flex-1">
                    <PromptInputTextarea
                      disabled={Boolean(prompt)}
                      placeholder="Ask anything, or describe the next change"
                      rows={1}
                      aria-label="Follow-up prompt"
                      className="autopr-composer-textarea max-h-50 resize-none py-2.5 pr-2 pl-4 text-[14px] leading-relaxed"
                    />
                  </div>
                  <div className="flex shrink-0 items-center gap-1 py-1.5 pr-1.5">
                    <span aria-hidden="true" className="size-8" />
                    <PromptInputSubmit className="size-8 shrink-0 rounded-lg" status={prompt ? "submitted" : "ready"} disabled={Boolean(prompt)} />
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
