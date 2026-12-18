import { cloneElement, Component, createContext, isValidElement, use, type ComponentProps, type ReactNode } from "react";
import type { Components, ExtraProps } from "streamdown";

import { cn } from "@autopr/ui/lib/utils";
import { isChunkLoadError } from "#/lib/stale-chunk-reload";

type WithNode<P> = P & { node?: unknown };

class MarkdownPre extends Component<ComponentProps<"pre"> & ExtraProps> {
  override state = { failed: false };

  static getDerivedStateFromError(error: unknown) {
    if (!isChunkLoadError(error)) throw error;
    return { failed: true };
  }

  override render() {
    const { children } = this.props;
    if (!isValidElement<{ children?: ReactNode; "data-block"?: string }>(children)) return children;
    return this.state.failed
      ? <pre>{children.props.children}</pre>
      : cloneElement(children, { "data-block": "true" });
  }
}

const MarkdownTable = ({
  node: _node,
  className,
  children,
  ...props
}: WithNode<ComponentProps<"table">>) => (
  <div className="my-3 overflow-x-auto">
    <div className="overflow-x-auto">
      <table
        className={cn(
          "w-full border-collapse text-[length:calc(13px*var(--chat-text-scale))] leading-[1.85] tabular-nums",
          className,
        )}
        {...props}
      >
        {children}
      </table>
    </div>
  </div>
);

const MarkdownThead = ({
  node: _node,
  className,
  ...props
}: WithNode<ComponentProps<"thead">>) => (
  <thead
    className={cn("border-b border-border/50 text-muted-foreground", className)}
    {...props}
  />
);

const MarkdownTbody = ({
  node: _node,
  className,
  ...props
}: WithNode<ComponentProps<"tbody">>) => (
  <tbody
    className={cn(
      "divide-y divide-border/35",
      className,
    )}
    {...props}
  />
);

const MarkdownTr = ({
  node: _node,
  className,
  ...props
}: WithNode<ComponentProps<"tr">>) => (
  <tr className={className} {...props} />
);

const MarkdownTh = ({
  node: _node,
  className,
  ...props
}: WithNode<ComponentProps<"th">>) => (
  <th
    className={cn(
      "whitespace-nowrap px-2 py-1.5 text-left align-middle",
      "font-mono text-[length:calc(11px*var(--chat-text-scale))] font-medium text-muted-foreground",
      className,
    )}
    {...props}
  />
);

const MarkdownTd = ({
  node: _node,
  className,
  ...props
}: WithNode<ComponentProps<"td">>) => (
  <td
    className={cn(
      "px-2 py-1.5 align-top text-[length:calc(13px*var(--chat-text-scale))] text-foreground/85",
      "first:text-muted-foreground",
      "[&_code]:rounded-none [&_code]:bg-transparent [&_code]:px-0 [&_code]:py-0 [&_code]:font-mono",
      className,
    )}
    {...props}
  />
);

export const MarkdownLinkHandlerContext = createContext<((href: string) => boolean) | undefined>(undefined);

const INCOMPLETE_LINK = "streamdown:incomplete-link";

const MarkdownLink = ({
  node: _node,
  className,
  href,
  children,
  ...props
}: WithNode<ComponentProps<"a">>) => {
  const handleLink = use(MarkdownLinkHandlerContext);
  const incomplete = href === INCOMPLETE_LINK;
  return (
    <a
      {...props}
      href={incomplete ? undefined : href}
      target="_blank"
      rel="noreferrer"
      data-streamdown="link"
      data-incomplete={incomplete}
      className={cn("wrap-anywhere font-medium text-primary", className)}
      onClick={(event) => {
        if (!href || incomplete || !handleLink) return;
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        if (handleLink(href)) event.preventDefault();
      }}
    >
      {children}
    </a>
  );
};

export const baseMarkdownComponents = { a: MarkdownLink, pre: MarkdownPre };

export const markdownComponents = {
  ...baseMarkdownComponents,
  table: MarkdownTable,
  thead: MarkdownThead,
  tbody: MarkdownTbody,
  tr: MarkdownTr,
  th: MarkdownTh,
  td: MarkdownTd,
} satisfies Components;
