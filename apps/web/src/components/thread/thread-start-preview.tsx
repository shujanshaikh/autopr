import { MessageSquare } from "lucide-react";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";

import {
  PromptInput,
  PromptInputBody,
  PromptInputFooter,
  PromptInputProvider,
  PromptInputSubmit,
  PromptInputTextarea,
} from "#/components/ai-elements/prompt-input";
import { ThreadMessages } from "#/components/thread/thread-messages";

const NO_MESSAGES: never[] = [];
const ignore = () => undefined;

export function ThreadHeaderTitle({ title, icon }: { title: string; icon?: ReactNode }) {
  return (
    <p className="truncate text-sm font-medium text-foreground lg:hidden xl:inline-flex xl:h-8 xl:min-w-24 xl:max-w-[22rem] xl:shrink-[100] xl:items-center xl:gap-2 xl:rounded-[8px] xl:bg-[color:var(--project-panel-soft)] xl:px-2.5 xl:text-[13px] xl:font-normal">
      {icon ?? <MessageSquare className="hidden size-3.5 shrink-0 opacity-70 xl:block" aria-hidden="true" />}
      <span className="min-w-0 truncate">{title}</span>
    </p>
  );
}

export function ThreadHeaderBar({ children }: { children: ReactNode }) {
  return (
    <header className="relative z-10 flex h-12 shrink-0 items-center border-b border-[color:var(--project-strong-line)] bg-[color:var(--project-panel)]">
      {children}
    </header>
  );
}

export function ThreadStartPreview({ prompt, header }: { prompt: string; header?: string }) {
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
          <div className="min-w-0 flex-1 pl-14 pr-2 lg:flex lg:items-center lg:gap-1 lg:pl-2.5">
            <ThreadHeaderTitle title={header} />
          </div>
        </ThreadHeaderBar>
      ) : null}
      {header ? <div aria-hidden="true" className="h-12 shrink-0 border-b border-[color:var(--project-strong-line)] bg-[color:var(--project-panel)] lg:hidden" /> : null}
      <section aria-busy="true" className="relative flex min-h-0 w-full min-w-0 flex-1 flex-col overflow-hidden">
        <div className="relative min-h-0 min-w-0 flex-1 overflow-hidden">
          <ThreadMessages
            messages={NO_MESSAGES}
            ready={false}
            initialPrompt={prompt}
            awaitingAgentResponse
            activeRunStartedAt={startedAt}
            onSubmitMessage={ignore}
            diffEntries={NO_MESSAGES}
            workspaceChangedFiles={NO_MESSAGES}
            onSelectChangedFile={ignore}
          />
        </div>
        <div ref={dockRef} className="autopr-composer-dock pointer-events-none absolute inset-x-0 bottom-0 z-20 min-w-0 px-4 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-10 sm:px-8">
          <div className="mx-auto w-full min-w-0 max-w-3xl">
            <PromptInputProvider>
              <PromptInput className="autopr-chat-composer relative z-10 min-w-0 max-w-full" onSubmit={ignore}>
                <PromptInputBody>
                  <div className="relative w-full min-w-0">
                    <PromptInputTextarea
                      disabled
                      placeholder="Ask anything, or describe the next change"
                      rows={1}
                      aria-label="Follow-up prompt"
                      className="autopr-composer-textarea max-h-50 resize-none px-4 py-3 text-[14px] leading-relaxed"
                    />
                  </div>
                </PromptInputBody>
                <PromptInputFooter className="min-w-0 gap-1 px-2.5 pb-2.5">
                  <span className="min-w-0 flex-1" />
                  <PromptInputSubmit className="size-8 shrink-0 rounded-[10px]" status="submitted" disabled />
                </PromptInputFooter>
              </PromptInput>
              <div className="flex h-8.5 min-w-0 items-center px-1.5 pt-1.5" />
            </PromptInputProvider>
          </div>
        </div>
      </section>
    </div>
  );
}
