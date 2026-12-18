import { cn } from "@autopr/ui/lib/utils";
import type { ComponentProps } from "react";
import { memo } from "react";
import { Streamdown } from "streamdown";

import { markdownComponents } from "./markdown-components";
import { DiagramStreamingContext, MERMAID_FENCE, useMermaidOptions } from "./mermaid-theme";
import { useStreamdownPlugins } from "./streamdown-plugins";

export {
  Message,
  MessageAction,
  MessageActions,
  MessageContent,
  MessageFooter,
  MessageGroup,
  MessageHeader,
  type MessageActionProps,
  type MessageActionsProps,
  type MessageContentProps,
  type MessageFooterProps,
  type MessageGroupProps,
  type MessageHeaderProps,
  type MessageProps,
} from "./message-primitives";

export type MessageResponseProps = ComponentProps<typeof Streamdown>;

const minimalHarnessControls = {
  code: false,
  mermaid: false,
  table: false,
} as const;
const streamingTextAnimation = {
  animation: "fadeIn",
  duration: 120,
  easing: "ease-out",
  sep: "word",
  stagger: 0,
} as const;

export const MessageResponse = memo(
  ({ className, children, ...props }: MessageResponseProps) => {
    const { key, plugins } = useStreamdownPlugins(children, { diagrams: true });
    const { themeKey, mermaid } = useMermaidOptions();
    const diagramKey =
      typeof children === "string" && MERMAID_FENCE.test(children)
        ? `:${themeKey}:${props.isAnimating ? "streaming" : "done"}`
        : "";
    return (
    <DiagramStreamingContext value={props.isAnimating === true}>
    <Streamdown
      key={`${key}${diagramKey}`}
      className={cn(
        "sd-render w-full min-w-0 !text-foreground/85 !text-[length:calc(14px*var(--chat-text-scale))] !leading-[1.7] [&>*+*]:!mt-5.5 [&>*:first-child]:!mt-0 [&>*:last-child]:!mb-0 [&_:is(h1,h2,h3,h4,h5,h6)]:!font-semibold [&_:is(h1,h2,h3,h4,h5,h6)]:!tracking-normal [&>*+:is(h1,h2,h3,h4,h5,h6)]:!mt-8 [&_[data-streamdown=strong]]:[color:oklch(from_currentColor_l_c_h_/_1)]",
        "[&_p]:!my-0 [&_p]:!text-[length:calc(14px*var(--chat-text-scale))] [&_p]:!leading-[1.7] [&_p+p]:!mt-5.5 [&_:is(ul,ol)]:!list-outside [&_:is(ul,ol)]:!pl-5 [&_li]:!my-2 [&_li]:!py-0 [&_li]:!pl-1 [&_li_:is(ul,ol)]:!my-2",
        "[&_[data-streamdown=inline-code]]:!rounded-[var(--radius-sm)] [&_[data-streamdown=inline-code]]:!bg-foreground/[0.09] [&_[data-streamdown=inline-code]]:!px-1 [&_[data-streamdown=inline-code]]:!py-0.5 [&_[data-streamdown=inline-code]]:!text-[0.86em]",
        "[&_[data-streamdown=code-block]]:!my-3 [&_[data-streamdown=code-block]]:!gap-0 [&_[data-streamdown=code-block]]:!overflow-hidden",
        "[&_[data-streamdown=code-block]]:!rounded-[var(--radius-lg)] [&_[data-streamdown=code-block]]:!border [&_[data-streamdown=code-block]]:!border-border/50 [&_[data-streamdown=code-block]]:!bg-muted/20 [&_[data-streamdown=code-block]]:!p-0",
        "[&_[data-streamdown=code-block-header]]:hidden [&_[data-streamdown=code-block-actions]]:hidden",
        "[&_[data-streamdown=code-block-body]]:!rounded-[var(--radius-lg)] [&_[data-streamdown=code-block-body]]:!border-0",
        "[&_[data-streamdown=code-block-body]]:!bg-transparent [&_[data-streamdown=code-block-body]]:!p-0 [&_[data-streamdown=code-block-body]]:!text-[length:calc(12px*var(--chat-text-scale))] sm:[&_[data-streamdown=code-block-body]]:!text-[length:calc(13px*var(--chat-text-scale))]",
        "[&_[data-streamdown=code-block-body]_pre]:!m-0 [&_[data-streamdown=code-block-body]_pre]:!rounded-[var(--radius-lg)]",
        "[&_[data-streamdown=code-block-body]_pre]:!border-0 [&_[data-streamdown=code-block-body]_pre]:!bg-transparent [&_[data-streamdown=code-block-body]_pre]:!p-3.5",
        "[&_[data-streamdown=code-block-body]_code]:!text-[inherit] [&_[data-streamdown=code-block-body]_code]:!leading-[1.55] [&_[data-streamdown=code-block-body]_code>span]:block",
        "[&_[data-streamdown=mermaid-block]]:!my-3 [&_[data-streamdown=mermaid-block]]:!gap-0 [&_[data-streamdown=mermaid-block]]:!rounded-[var(--radius-lg)] [&_[data-streamdown=mermaid-block]]:!border [&_[data-streamdown=mermaid-block]]:!border-border/50 [&_[data-streamdown=mermaid-block]]:!bg-muted/20 [&_[data-streamdown=mermaid-block]]:!p-0",
        "[&_[data-streamdown=mermaid-block]>div:first-child]:hidden [&_[data-streamdown=mermaid-block]>div:last-child]:!rounded-[var(--radius-lg)] [&_[data-streamdown=mermaid-block]>div:last-child]:!border-0 [&_[data-streamdown=mermaid-block]>div:last-child]:!bg-transparent",
        "[&_[data-streamdown=mermaid]]:!p-5 [&_[data-streamdown=mermaid]>div]:pointer-events-none [&_[data-streamdown=mermaid]_[role=img]]:w-full [&_[data-streamdown=mermaid]_p]:!m-0 [&_[data-streamdown=mermaid]_p]:![font-size:inherit] [&_[data-streamdown=mermaid]_p]:![line-height:inherit]",
        "[&_[data-streamdown=mermaid]_:is(.node,.cluster,.note)_rect]:[rx:6px] [&_[data-streamdown=mermaid]_:is(.node,.cluster,.note)_rect]:[ry:6px] [&_[data-streamdown=mermaid]_:is(rect.actor,rect.note)]:[rx:6px] [&_[data-streamdown=mermaid]_:is(rect.actor,rect.note)]:[ry:6px]",
        className
      )}
      components={markdownComponents}
      controls={minimalHarnessControls}
      animated={streamingTextAnimation}
      lineNumbers={false}
      plugins={plugins}
      mermaid={mermaid}
      {...props}
    >
      {children}
    </Streamdown>
    </DiagramStreamingContext>
    );
  },
  (prevProps, nextProps) =>
    prevProps.children === nextProps.children &&
    nextProps.isAnimating === prevProps.isAnimating
);

MessageResponse.displayName = "MessageResponse";
