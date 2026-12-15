import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@autopr/ui/components/command";
import { Dialog, DialogContent, DialogTitle } from "@autopr/ui/components/dialog";
import { MessageSquare, Settings, SquarePen } from "lucide-react";
import { useState, type KeyboardEvent } from "react";

export type CommandPaletteThread = {
  threadId: string;
  title?: string;
  projectLabel: string;
};

function matchKeywords(value: string, search: string, keywords?: string[]) {
  const query = search.trim().toLocaleLowerCase();
  const fields = (keywords ?? [value]).map((keyword) => keyword.toLocaleLowerCase());
  if (fields.some((field) => field === query)) return 1;
  if (fields.some((field) => field.startsWith(query))) return 0.8;
  const haystack = fields.join(" ");
  return query.split(/\s+/).every((term) => haystack.includes(term)) ? 0.5 : 0;
}

export function CommandPalette({
  open,
  onOpenChange,
  threads,
  canStartThread,
  onOpenThread,
  onNewThread,
  onOpenSettings,
  onQueryChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  threads: CommandPaletteThread[];
  canStartThread: boolean;
  onOpenThread: (threadId: string) => void;
  onNewThread: (prompt?: string) => void;
  onOpenSettings: () => void;
  onQueryChange?: (query: string) => void;
}) {
  const [query, setStoredQuery] = useState("");
  const setQuery = (next: string) => {
    setStoredQuery(next);
    onQueryChange?.(next);
  };
  const run = (action: () => void) => {
    onOpenChange(false);
    setQuery("");
    action();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Tab" || event.shiftKey || !query.trim() || !canStartThread) return;
    event.preventDefault();
    run(() => onNewThread(query.trim()));
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        onOpenChange(nextOpen);
        if (!nextOpen) setQuery("");
      }}
    >
      <DialogContent showCloseButton={false} className="top-[18%] translate-y-0 gap-0 overflow-hidden p-0 sm:max-w-lg">
        <DialogTitle className="sr-only">Command menu</DialogTitle>
        <Command loop filter={matchKeywords} onKeyDown={handleKeyDown}>
          <CommandInput
            value={query}
            onValueChange={setQuery}
            placeholder="Search threads and actions…"
            aria-label="Search threads and actions"
            className="h-10 text-[13px]"
          />
          <CommandList className="max-h-[min(60vh,24rem)] p-1">
            <CommandEmpty className="px-3 py-6 text-center text-[13px] text-muted-foreground">
              {canStartThread && query.trim() ? "No matches. Press Tab to start a thread with this text." : "No matches."}
            </CommandEmpty>
            <CommandGroup heading="Actions">
              {canStartThread ? (
                <CommandItem value="action:new-thread" keywords={["New thread"]} onSelect={() => run(() => onNewThread())}>
                  <SquarePen className="size-4 text-muted-foreground" aria-hidden="true" />
                  New thread
                  <kbd className="ml-auto font-mono text-[10px] text-muted-foreground">⌘⇧O</kbd>
                </CommandItem>
              ) : null}
              <CommandItem value="action:settings" keywords={["Settings"]} onSelect={() => run(onOpenSettings)}>
                <Settings className="size-4 text-muted-foreground" aria-hidden="true" />
                Settings
                <kbd className="ml-auto font-mono text-[10px] text-muted-foreground">⌘,</kbd>
              </CommandItem>
            </CommandGroup>
            {threads.length > 0 ? (
              <CommandGroup heading="Threads">
                {threads.map((thread) => (
                  <CommandItem
                    key={thread.threadId}
                    value={`thread:${thread.threadId}`}
                    keywords={[thread.title ?? "Untitled thread", thread.projectLabel]}
                    onSelect={() => run(() => onOpenThread(thread.threadId))}
                  >
                    <MessageSquare className="size-4 text-muted-foreground" aria-hidden="true" />
                    <span className="min-w-0 flex-1 truncate">{thread.title ?? "Untitled thread"}</span>
                    <span className="shrink-0 text-[11px] text-muted-foreground">{thread.projectLabel}</span>
                  </CommandItem>
                ))}
              </CommandGroup>
            ) : null}
          </CommandList>
          {canStartThread ? (
            <p className="border-t px-3 py-2 text-[11px] text-muted-foreground">
              <kbd className="font-mono">Tab</kbd> starts a new thread with what you typed
            </p>
          ) : null}
        </Command>
      </DialogContent>
    </Dialog>
  );
}
