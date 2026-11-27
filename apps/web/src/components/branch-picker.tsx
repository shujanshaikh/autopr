import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@autopr/ui/components/command";
import { Popover, PopoverContent, PopoverTrigger } from "@autopr/ui/components/popover";
import { cn } from "@autopr/ui/lib/utils";
import { ChevronDown, ChevronsUpDown, GitBranch, GitPullRequest, Lock } from "lucide-react";
import { useMemo, useState, type ReactNode } from "react";

import type { GithubOAuthBranch } from "#/lib/github-api";

export type BranchOption = GithubOAuthBranch & { localOnly?: boolean };

export function BranchPicker({
  branches,
  selectedBranch,
  defaultBranch,
  isLoading,
  disabled,
  emptyLabel,
  variant = "field",
  branchesDisabled = false,
  status,
  onBranchChange,
  onOpenPullRequest,
}: {
  branches: readonly BranchOption[];
  selectedBranch: string;
  defaultBranch?: string;
  isLoading: boolean;
  disabled: boolean;
  emptyLabel: string;
  variant?: "field" | "ghost";
  branchesDisabled?: boolean;
  status?: ReactNode;
  onBranchChange: (value: string) => void;
  onOpenPullRequest?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const sortedBranches = useMemo(
    () => [...branches].sort((left, right) => Number(right.name === defaultBranch) - Number(left.name === defaultBranch)),
    [branches, defaultBranch],
  );
  const ghost = variant === "ghost";
  const TriggerChevron = ghost ? ChevronDown : ChevronsUpDown;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        type="button"
        disabled={disabled}
        aria-label={selectedBranch ? `Branch, currently ${selectedBranch}` : "Choose a branch"}
        className={ghost
          ? "group/branch-trigger inline-flex h-7 min-w-0 max-w-56 items-center gap-1.5 rounded-[var(--radius-md)] px-2 text-[13px] text-muted-foreground outline-none transition-colors hover:bg-muted/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/45 disabled:cursor-not-allowed disabled:opacity-45 aria-expanded:bg-muted/60 aria-expanded:text-foreground"
          : "group/branch-trigger flex h-10 w-full items-center gap-2 rounded-md border border-border bg-background px-3 text-left text-sm text-foreground outline-none transition hover:border-foreground/30 focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 aria-expanded:border-foreground/30"}
      >
        <GitBranch className={cn("shrink-0", ghost ? "size-3.5" : "size-4 text-muted-foreground")} aria-hidden="true" />
        <span className={cn(
          "min-w-0 flex-1 truncate",
          selectedBranch ? (ghost ? "font-mono text-[12px]" : "font-mono text-[13px]") : "text-muted-foreground",
        )}>
          {isLoading ? "Loading branches…" : selectedBranch || emptyLabel}
        </span>
        {!ghost && !isLoading && selectedBranch && selectedBranch === defaultBranch ? <DefaultBadge /> : null}
        {status}
        <TriggerChevron className="size-3.5 shrink-0 opacity-60" aria-hidden="true" />
      </PopoverTrigger>
      <PopoverContent
        side={ghost ? "top" : "bottom"}
        align={ghost ? "end" : "start"}
        sideOffset={6}
        className={cn("overflow-hidden p-0", ghost ? "w-[min(20rem,calc(100vw-2rem))]" : "w-(--anchor-width)")}
      >
        <Command>
          <div className="p-1.5 pb-0">
            <CommandInput placeholder="Search branches" className="h-8 text-sm" />
          </div>
          <CommandList className="minimal-scrollbar max-h-64 p-1.5">
            <CommandEmpty className="py-8 text-sm text-muted-foreground">No matching branches</CommandEmpty>
            <CommandGroup>
              {sortedBranches.map((branch) => (
                <CommandItem
                  key={branch.name}
                  value={branch.name}
                  disabled={branchesDisabled}
                  data-checked={branch.name === selectedBranch ? "true" : "false"}
                  onSelect={() => {
                    onBranchChange(branch.name);
                    setOpen(false);
                  }}
                  className="rounded-md px-2.5"
                >
                  <GitBranch className="size-3.5 text-muted-foreground" aria-hidden="true" />
                  <span className="min-w-0 flex-1 truncate font-mono text-[13px]">{branch.name}</span>
                  {branch.name === defaultBranch ? <DefaultBadge /> : null}
                  {branch.localOnly ? <Badge>checked out</Badge> : null}
                  {branch.protected ? (
                    <Lock className="size-3.5 text-muted-foreground" aria-label="Protected" />
                  ) : null}
                </CommandItem>
              ))}
            </CommandGroup>
            {onOpenPullRequest ? (
              <>
                <div className="-mx-1.5 my-1 h-px bg-border" aria-hidden="true" />
                <CommandGroup forceMount>
                  <CommandItem
                    value="Open GitHub PR"
                    forceMount
                    onSelect={() => {
                      setOpen(false);
                      onOpenPullRequest();
                    }}
                    className="rounded-md px-2.5 font-medium text-primary"
                  >
                    <GitPullRequest className="size-3.5" aria-hidden="true" />
                    Open GitHub PR…
                  </CommandItem>
                </CommandGroup>
              </>
            ) : null}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}

function Badge({ children }: { children: ReactNode }) {
  return (
    <span className="shrink-0 rounded-sm border border-border px-1.5 py-0.5 text-[10px] font-medium leading-none text-muted-foreground">
      {children}
    </span>
  );
}

function DefaultBadge() {
  return <Badge>default</Badge>;
}
