import { formatRunDuration } from "@autopr/shared/assistant-message-metadata";
import { isVideo } from "@autopr/shared/prompt-file-part";
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogTrigger,
} from "@autopr/ui/components/dialog";
import { cn } from "@autopr/ui/lib/utils";
import { Link } from "@tanstack/react-router";
import { Check, Copy, GitFork } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import {
  MessageAction,
  MessageActions,
  MessageFooter,
} from "#/components/ai-elements/message-primitives";
import { Shimmer } from "#/components/ai-elements/shimmer";
import { VideoAttachmentPreview } from "#/components/thread/video-attachment";

export const USER_MESSAGE_BUBBLE_CLASS =
  "rounded-[var(--radius-xl)] bg-foreground/[0.06] px-3.5 py-2.5 text-[14px] leading-[1.65] text-foreground [overflow-wrap:anywhere]";

export type PromptAttachmentPreview = {
  id?: string;
  filename?: string;
  mediaType: string;
  url: string;
  size?: number | null;
};

export function useElapsedSeconds(startedAt: number | undefined) {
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

export function UserMessageCopyButton({ text }: { text: string }) {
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

export function ForkReplyButton({ onFork }: { onFork: () => Promise<unknown> }) {
  const [state, setState] = useState<"idle" | "forking" | "failed">("idle");

  const fork = () => {
    setState("forking");
    onFork().then(() => setState("idle"), (error) => {
      console.error("Could not fork the thread", error);
      setState("failed");
    });
  };

  return (
    <MessageFooter
      className={cn(
        "-mb-6 h-6 gap-1 p-0 opacity-0 transition-opacity duration-150 group-hover/reply:opacity-100 focus-within:opacity-100 pointer-coarse:opacity-100",
        state !== "idle" && "opacity-100",
      )}
    >
      <MessageActions>
        <MessageAction
          aria-label="Fork from this reply"
          className="-ml-1.5 size-6"
          disabled={state === "forking"}
          label="Fork from this reply"
          onClick={fork}
          tooltip="Fork from this reply"
        >
          <GitFork className="size-3.5" strokeWidth={1.5} aria-hidden="true" />
        </MessageAction>
      </MessageActions>
      {state === "failed" ? <span role="alert" className="font-normal">Could not fork this thread. Try again.</span> : null}
    </MessageFooter>
  );
}

export function ForkedFromNotice({ projectId, threadId }: { projectId: string; threadId: string }) {
  return (
    <div className="mx-auto w-full max-w-4xl px-4">
      <div className="my-2 flex items-center gap-3 text-xs text-muted-foreground">
        <span className="h-px flex-1 bg-border/60" />
        <span>
          Forked from{" "}
          <Link
            to="/project/$projectId/thread/$threadId"
            params={{ projectId, threadId }}
            className="text-foreground/80 underline underline-offset-2 hover:text-foreground"
          >
            this thread
          </Link>
        </span>
        <span className="h-px flex-1 bg-border/60" />
      </div>
    </div>
  );
}

export function ImageAttachmentPreview({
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

export function UserPromptAttachments({
  attachments,
}: {
  attachments: readonly PromptAttachmentPreview[];
}) {
  if (attachments.length === 0) {
    return null;
  }

  return (
    <div className="flex max-w-full flex-row-reverse flex-wrap gap-2">
      {attachments.map((attachment, index) => {
        const key = attachment.id ?? `${attachment.url}-${index}`;
        if (isVideo(attachment.mediaType)) {
          return (
            <VideoAttachmentPreview
              key={key}
              filename={attachment.filename ?? "Video"}
              mediaType={attachment.mediaType}
              url={attachment.url}
              size={attachment.size ?? null}
            />
          );
        }

        return (
          <ImageAttachmentPreview
            key={key}
            alt={attachment.filename ?? "Attached image"}
            className="h-20 w-28 sm:h-24 sm:w-36"
            src={attachment.url}
          />
        );
      })}
    </div>
  );
}

export function AwaitingAgentIndicator({ startedAt }: { startedAt?: number }) {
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
