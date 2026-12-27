import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@autopr/ui/components/tooltip";
import { cn } from "@autopr/ui/lib/utils";
import {
  MessageScroller,
  useMessageScroller,
  useMessageScrollerVisibility,
} from "@shadcn/react/message-scroller";
import { ArrowDown } from "@autopr/ui/components/icons";
import type { ComponentProps, ReactNode, RefObject } from "react";
import { Component, startTransition, useCallback, useEffect, useLayoutEffect, useMemo, useRef } from "react";

export type ConversationProps = ComponentProps<typeof MessageScroller.Root> & {
  autoScroll?: boolean;
};

export const Conversation = ({
  className,
  children,
  autoScroll,
  ...props
}: ConversationProps) => (
  <MessageScroller.Provider autoScroll={autoScroll} defaultScrollPosition="end">
    <MessageScroller.Root
      className={cn("relative flex w-full min-h-0 min-w-0 flex-1 overflow-hidden", className)}
      {...props}
    >
      {children}
    </MessageScroller.Root>
  </MessageScroller.Provider>
);

type ReadingPosition = { message: HTMLElement; top: number; atEnd: boolean };

type KeepPlaceOnPrependProps = {
  firstMessageId: string | undefined;
  viewportRef: RefObject<HTMLDivElement | null>;
  followEnd: () => boolean;
};

class KeepPlaceOnPrepend extends Component<KeepPlaceOnPrependProps> {
  override getSnapshotBeforeUpdate(previous: KeepPlaceOnPrependProps): ReadingPosition | null {
    const viewport = this.props.viewportRef.current;
    if (!viewport || previous.firstMessageId === this.props.firstMessageId) return null;
    const viewportTop = viewport.getBoundingClientRect().top;
    const atEnd = !viewport.dataset.scrollable?.includes("end");
    for (const message of viewport.querySelectorAll<HTMLElement>("[data-message-id]")) {
      const { top, bottom } = message.getBoundingClientRect();
      if (bottom > viewportTop) return { message, top, atEnd };
    }
    return null;
  }

  override componentDidUpdate(_props: unknown, _state: unknown, position: ReadingPosition | null) {
    const viewport = this.props.viewportRef.current;
    if (!viewport || !position?.message.isConnected) return;
    if (!position.atEnd || !this.props.followEnd()) {
      viewport.scrollTop += position.message.getBoundingClientRect().top - position.top;
    }
    viewport.dispatchEvent(new Event("scroll"));
  }

  override render() {
    return null;
  }
}

export type ConversationContentProps = ComponentProps<
  typeof MessageScroller.Content
> & {
  firstMessageId?: string;
  followEnd?: boolean;
  loadEarlier?: ReactNode;
};

export const ConversationContent = ({
  className,
  firstMessageId,
  followEnd = false,
  loadEarlier,
  ...props
}: ConversationContentProps) => {
  const viewportRef = useRef<HTMLDivElement>(null);
  const { scrollToEnd } = useMessageScroller();
  return (
  <MessageScroller.Viewport
    ref={viewportRef}
    data-slot="conversation-viewport"
    className={cn(
      "relative h-full w-full min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain",
      followEnd && "[&:not([data-scrollable~=end])]:[overflow-anchor:none]",
    )}
  >
    <MessageScroller.Content
      className={cn("relative flex min-h-full w-full min-w-0 max-w-full flex-col gap-0", className)}
      {...props}
    />
    {loadEarlier}
    <KeepPlaceOnPrepend
      firstMessageId={firstMessageId}
      viewportRef={viewportRef}
      followEnd={() => followEnd && scrollToEnd()}
    />
  </MessageScroller.Viewport>
  );
};

export type ConversationMessageProps = ComponentProps<
  typeof MessageScroller.Item
>;

export const ConversationMessage = ({
  className,
  ...props
}: ConversationMessageProps) => (
  <MessageScroller.Item className={cn("w-full min-w-0 max-w-full", className)} {...props} />
);

const LOAD_EARLIER_MARGIN = "4000px 0px 0px 0px";

export type ConversationLoadEarlierProps = {
  loading: boolean;
  waiting?: boolean;
  failed: boolean;
  onLoad: () => void;
};

export const ConversationLoadEarlier = ({ loading, waiting, failed, onLoad }: ConversationLoadEarlierProps) => {
  const ref = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const viewport = ref.current?.closest('[data-slot="conversation-viewport"]');
    if (viewport && !loading && !failed && viewport.scrollHeight <= viewport.clientHeight) onLoad();
  }, [failed, loading, onLoad]);

  useEffect(() => {
    const marker = ref.current;
    if (!marker || loading || failed || typeof IntersectionObserver === "undefined") return;
    const viewport = marker.closest('[data-slot="conversation-viewport"]');
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) startTransition(onLoad);
      },
      { root: viewport, rootMargin: LOAD_EARLIER_MARGIN },
    );
    observer.observe(marker);
    return () => observer.disconnect();
  }, [failed, loading, onLoad]);

  return (
    <div ref={ref} className="pointer-events-none absolute inset-x-0 top-0 z-10 flex h-10 items-center justify-center text-xs text-muted-foreground">
      {failed ? (
        <button
          type="button"
          onClick={onLoad}
          className="pointer-events-auto rounded-full bg-[color:var(--project-panel-soft,var(--popover))] px-3 py-1 outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/45"
        >
          Could not load earlier messages. Try again
        </button>
      ) : waiting ? (
        <span
          role="status"
          className="rounded-full bg-[color:var(--project-panel-soft,var(--popover))] px-3 py-1 [animation:message-enter_280ms_400ms_both]"
        >
          Loading earlier messages
        </span>
      ) : null}
    </div>
  );
};

export type ConversationEmptyStateProps = ComponentProps<"div">;

export const ConversationEmptyState = ({
  className,
  ...props
}: ConversationEmptyStateProps) => (
  <div
    className={cn(
      "flex size-full flex-col items-center justify-center gap-3 p-8 text-center",
      className
    )}
    {...props}
  />
);

export type ConversationScrollButtonProps = Omit<
  ComponentProps<typeof MessageScroller.Button>,
  "children" | "direction" | "render"
>;

export const ConversationScrollButton = ({
  className,
  ...props
}: ConversationScrollButtonProps) => {
  return (
    <MessageScroller.Button
      behavior="smooth"
      direction="end"
      className={cn(
        "absolute bottom-4 left-[50%] z-10 inline-flex h-8 translate-x-[-50%] items-center gap-1.5 whitespace-nowrap rounded-[10px] border border-[color:color-mix(in_srgb,var(--foreground)_10%,transparent)] bg-[color:var(--project-panel-soft,var(--popover))] px-3 text-[13px] font-normal text-foreground/85 shadow-[0_8px_24px_-12px_rgb(0_0_0/0.45)] transition outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/45 data-[active=false]:pointer-events-none data-[active=false]:opacity-0",
        className
      )}
      {...props}
    >
      <ArrowDown className="size-3.5" aria-hidden="true" />
      Scroll to end
    </MessageScroller.Button>
  );
};

export type ConversationMessageNavigationProps = ComponentProps<"nav"> & {
  messages: Array<{ id: string; preview: string }>;
};

export const ConversationMessageNavigation = ({
  className,
  messages,
  ...props
}: ConversationMessageNavigationProps) => {
  const { scrollToMessage } = useMessageScroller();
  const { currentAnchorId, visibleMessageIds } = useMessageScrollerVisibility();
  const messageIds = useMemo(() => messages.map(({ id }) => id), [messages]);
  const visibleMessageIdSet = useMemo(() => new Set(visibleMessageIds), [visibleMessageIds]);
  const currentIndex = useMemo(() => {
    const anchorIndex = currentAnchorId ? messageIds.indexOf(currentAnchorId) : -1;
    if (anchorIndex >= 0) {
      return anchorIndex;
    }

    const firstVisibleIndex = messageIds.findIndex((id) => visibleMessageIdSet.has(id));
    return firstVisibleIndex >= 0 ? firstVisibleIndex : messageIds.length - 1;
  }, [currentAnchorId, messageIds, visibleMessageIdSet]);
  const goToMessage = useCallback(
    (index: number) => {
      const messageId = messageIds[index];
      if (messageId) {
        scrollToMessage(messageId, { align: "start", behavior: "smooth" });
      }
    },
    [messageIds, scrollToMessage],
  );

  if (messageIds.length < 2) {
    return null;
  }

  return (
    <nav
      aria-label="Navigate user messages"
      className={cn(
        "absolute left-1.5 top-1/2 z-10 flex max-h-1/2 -translate-y-1/2 flex-col items-start overflow-y-auto py-1 sm:left-2",
        className,
      )}
      {...props}
    >
      {messages.map(({ id: messageId, preview }, index) => {
        const isCurrent = index === currentIndex;

        return (
          <Tooltip key={messageId}>
            <TooltipTrigger
              render={
                <button
                  aria-current={isCurrent ? "step" : undefined}
                  aria-label={`Go to user message ${index + 1} of ${messageIds.length}: ${preview}`}
                  className="group flex h-3 w-8 items-center rounded-sm outline-none focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background"
                  onClick={() => goToMessage(index)}
                  type="button"
                >
                  <span
                    className={cn(
                      "h-0.5 w-2.5 rounded-full bg-muted-foreground/35 transition-colors duration-150 motion-reduce:transition-none group-hover:bg-muted-foreground/70",
                      isCurrent && "bg-foreground/80",
                    )}
                  />
                </button>
              }
            />
            <TooltipContent
              align="center"
              className="max-w-72 rounded-[var(--radius-md)] px-2.5 py-2 text-[11px] leading-relaxed"
              side="right"
              sideOffset={7}
            >
              <span className="line-clamp-4 [overflow-wrap:anywhere]">{preview}</span>
            </TooltipContent>
          </Tooltip>
        );
      })}
    </nav>
  );
};
