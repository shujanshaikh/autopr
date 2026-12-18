import { ArrowUp, CircleAlert, ListEnd, Pencil, Picture, X } from "@autopr/ui/components/icons";
import type { MouseEvent } from "react";

import {
  type PromptInputMessage,
  usePromptInputController,
} from "#/components/ai-elements/prompt-input";
import type { DiffPromptContext } from "#/lib/thread-diff";
import { isVideo } from "@autopr/shared/prompt-file-part";
import { cn } from "@autopr/ui/lib/utils";

export type QueuedPrompt = {
  id: string;
  text: string;
  files: PromptInputMessage["files"];
  contexts: DiffPromptContext[];
};

const actionClassName =
  "inline-flex size-7 shrink-0 items-center justify-center rounded-[var(--radius-md)] text-muted-foreground/70 transition-colors hover:bg-muted/45 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/45";

function keepComposerFocus(event: MouseEvent<HTMLButtonElement>) {
  event.preventDefault();
}

function queuedPromptPreview(prompt: QueuedPrompt) {
  const firstLine = prompt.text.trim().split("\n")[0];
  if (firstLine) return firstLine;
  if (prompt.contexts.length > 0) return "Code context";
  return prompt.files.some((file) => isVideo(file.mediaType)) ? "Video attachment" : "Image attachment";
}

export function ThreadQueuedMessages({
  queue,
  runActive,
  pausedPromptId,
  held,
  sendDisabled,
  onSendNow,
  onEdit,
  onDiscard,
}: {
  queue: QueuedPrompt[];
  runActive: boolean;
  pausedPromptId?: string;
  held: boolean;
  sendDisabled: boolean;
  onSendNow: (id: string) => void;
  onEdit: (prompt: QueuedPrompt) => void;
  onDiscard: (id: string) => void;
}) {
  const composer = usePromptInputController();

  if (queue.length === 0) return null;

  const editQueuedPrompt = (prompt: QueuedPrompt) => {
    const draft = composer.textInput.value;
    composer.textInput.setInput([prompt.text, draft].filter((part) => part.trim()).join("\n\n"));
    composer.attachments.restore(prompt.files.map(({ id: _id, ...part }) => part));
    onEdit(prompt);
  };

  return (
    <section
      aria-label="Queued messages"
      className="autopr-sub-agent-activity relative z-0 -mb-px mx-3 overflow-hidden rounded-t-[16px] border border-b-0"
    >
      {held ? (
        <p role="status" className="flex items-center gap-1.5 px-3 pt-2 text-[11.5px] text-amber-600 dark:text-amber-400">
          <CircleAlert className="size-3.5 shrink-0" aria-hidden="true" />
          The last run failed. Send a message to resume the queue.
        </p>
      ) : null}
      <ul className="max-h-36 list-none overflow-y-auto py-1">
        {queue.map((item) => (
          <li key={item.id} className="flex min-h-8 min-w-0 items-center gap-2 pl-3 pr-1 text-[12px]">
            <ListEnd className="size-3.5 shrink-0 text-muted-foreground/70" aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate text-foreground/90" title={item.text}>
              {queuedPromptPreview(item)}
            </span>
            {item.files.length > 0 ? (
              <span className="inline-flex shrink-0 items-center gap-1 font-mono text-[10.5px] tabular-nums text-muted-foreground/70">
                <Picture className="size-3" aria-hidden="true" />
                {item.files.length}
              </span>
            ) : null}
            {item.id === pausedPromptId ? (
              <span role="status" className="inline-flex shrink-0 items-center gap-1 text-[10.5px] text-amber-600 dark:text-amber-400">
                <CircleAlert className="size-3" aria-hidden="true" />
                Couldn't send
              </span>
            ) : (
              <span className="shrink-0 text-[10.5px] text-muted-foreground/60">Queued</span>
            )}
            <button
              type="button"
              aria-label="Send queued message now"
              title={runActive ? "Stop the agent and send this now" : "Send now"}
              disabled={sendDisabled}
              className={cn(actionClassName, "disabled:pointer-events-none disabled:opacity-40")}
              onMouseDown={keepComposerFocus}
              onClick={() => onSendNow(item.id)}
            >
              <ArrowUp className="size-3.5" aria-hidden="true" />
            </button>
            <button
              type="button"
              aria-label="Edit queued message"
              title="Move back to the composer"
              className={actionClassName}
              onMouseDown={keepComposerFocus}
              onClick={() => editQueuedPrompt(item)}
            >
              <Pencil className="size-3" aria-hidden="true" />
            </button>
            <button
              type="button"
              aria-label="Discard queued message"
              title="Discard"
              className={actionClassName}
              onMouseDown={keepComposerFocus}
              onClick={() => onDiscard(item.id)}
            >
              <X className="size-3" aria-hidden="true" />
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
