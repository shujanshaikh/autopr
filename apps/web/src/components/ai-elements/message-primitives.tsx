import { Button } from "@autopr/ui/components/button";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@autopr/ui/components/tooltip";
import { cn } from "@autopr/ui/lib/utils";
import type { UIMessage } from "ai";
import type { ComponentProps } from "react";

export type MessageGroupProps = ComponentProps<"div">;

export const MessageGroup = ({
  className,
  ...props
}: MessageGroupProps) => (
  <div
    data-slot="message-group"
    className={cn("flex min-w-0 flex-col gap-2", className)}
    {...props}
  />
);

export type MessageProps = ComponentProps<"div"> & {
  align?: "start" | "end";
  from?: UIMessage["role"];
};

export const Message = ({
  align,
  className,
  from = "assistant",
  ...props
}: MessageProps) => (
  <div
    data-slot="message"
    data-align={align ?? (from === "user" ? "end" : "start")}
    data-role={from}
    className={cn(
      "group/message relative flex w-full min-w-0 gap-2 text-sm data-[align=end]:flex-row-reverse data-[align=end]:justify-start",
      from === "user" ? "message-enter-user" : "message-enter",
      className
    )}
    {...props}
  />
);

export type MessageContentProps = ComponentProps<"div">;

export const MessageContent = ({
  children,
  className,
  ...props
}: MessageContentProps) => {
  return (
    <div
      data-slot="message-content"
      className={cn(
        "flex min-w-0 max-w-full flex-col gap-2 overflow-visible wrap-break-word",
        "group-data-[align=end]/message:ml-auto group-data-[align=end]/message:items-end",
        "group-data-[align=start]/message:mr-auto group-data-[align=start]/message:items-start",
        "group-data-[align=end]/message:w-fit group-data-[align=end]/message:max-w-[min(100%,36rem)]",
        "group-data-[align=start]/message:w-full",
        className
      )}
      {...props}
    >
      {children}
    </div>
  );
};

export type MessageHeaderProps = ComponentProps<"div">;

export const MessageHeader = ({
  className,
  ...props
}: MessageHeaderProps) => (
  <div
    data-slot="message-header"
    className={cn(
      "flex max-w-full min-w-0 items-center text-xs font-medium text-muted-foreground",
      className
    )}
    {...props}
  />
);

export type MessageFooterProps = ComponentProps<"div">;

export const MessageFooter = ({
  className,
  ...props
}: MessageFooterProps) => (
  <div
    data-slot="message-footer"
    className={cn(
      "flex max-w-full min-w-0 items-center text-xs font-medium text-muted-foreground group-data-[align=end]/message:justify-end",
      className
    )}
    {...props}
  />
);

export type MessageActionsProps = ComponentProps<"div">;

export const MessageActions = ({
  className,
  children,
  ...props
}: MessageActionsProps) => (
  <div className={cn("flex items-center gap-1", className)} {...props}>
    {children}
  </div>
);

export type MessageActionProps = ComponentProps<typeof Button> & {
  tooltip?: string;
  label?: string;
};

export const MessageAction = ({
  tooltip,
  children,
  label,
  variant = "ghost",
  size = "icon-sm",
  className,
  ...props
}: MessageActionProps) => {
  const button = (
    <Button
      size={size}
      type="button"
      variant={variant}
      className={cn(
        "size-7 rounded-full text-muted-foreground shadow-none hover:bg-muted/70 hover:text-foreground",
        className,
      )}
      {...props}
    >
      {children}
      <span className="sr-only">{label || tooltip}</span>
    </Button>
  );

  if (tooltip) {
    return (
      <TooltipProvider>
        <Tooltip>
          <TooltipTrigger render={button} />
          <TooltipContent className="rounded-[var(--radius-md)]">
            <p>{tooltip}</p>
          </TooltipContent>
        </Tooltip>
      </TooltipProvider>
    );
  }

  return button;
};
