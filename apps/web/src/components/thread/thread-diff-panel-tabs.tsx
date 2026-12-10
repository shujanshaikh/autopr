import type { api } from "@autopr/backend/convex/_generated/api";
import { DEFAULT_THREAD_TITLE } from "@autopr/backend/convex/lib/threadWorktree";
import { Button } from "@autopr/ui/components/button";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList, CommandSeparator } from "@autopr/ui/components/command";
import { Popover, PopoverContent, PopoverTrigger } from "@autopr/ui/components/popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "@autopr/ui/components/tooltip";
import { cn } from "@autopr/ui/lib/utils";
import type { FunctionReturnType } from "convex/server";
import { GitBranch, GitPullRequest, Globe, KeyRound, List, Maximize2, Minimize2, Monitor, Network, PanelRight, Plus, Split, Terminal, X } from "lucide-react";
import type { ReactNode } from "react";

import type { SandboxRuntimeStatus } from "./sandbox-stream-tab";
import { DiffTotals } from "./thread-diff-panel-states";
import type { ComposerInsert } from "#/lib/composer-quote";
import { SubagentStatusMark, type ThreadSubagent, type ThreadSubagentLink } from "./thread-subagents";

export type ThreadDiffPanelTabKind = "overview" | "diff" | "pull-request" | "desktop" | "browser" | "terminal" | "environment" | "side-thread" | "subagent";

export type ThreadDiffPanelVisibleTab = {
  id: string;
  kind: ThreadDiffPanelTabKind;
  threadId?: string;
  draft?: ComposerInsert;
  subagent?: ThreadSubagentLink;
};

export const OVERVIEW_TAB: ThreadDiffPanelVisibleTab = { id: "overview", kind: "overview" };
export const DIFF_TAB: ThreadDiffPanelVisibleTab = { id: "diff", kind: "diff" };

export function createTerminalTab(): ThreadDiffPanelVisibleTab {
  return {
    id: `terminal:${Date.now()}:${Math.random().toString(36).slice(2)}`,
    kind: "terminal",
  };
}

export type ThreadPanelTabDefinition = {
  kind: ThreadDiffPanelTabKind;
  label: string;
  menuLabel: string;
  icon: typeof GitBranch;
  description: string;
};

const PANEL_TAB_KINDS: ThreadPanelTabDefinition[] = [
  { kind: "overview", label: "Overview", menuLabel: "Overview", icon: List, description: "Summary of this thread" },
  { kind: "diff", label: "Diffs", menuLabel: "Diffs", icon: GitBranch, description: "Review changes in this thread" },
  { kind: "pull-request", label: "Pull requests", menuLabel: "Pull requests", icon: GitPullRequest, description: "Browse repository pull requests" },
  { kind: "desktop", label: "Desktop", menuLabel: "Desktop", icon: Monitor, description: "View the sandbox desktop" },
  { kind: "browser", label: "Browser", menuLabel: "Browser", icon: Globe, description: "Use Chrome in the sandbox" },
  { kind: "terminal", label: "Terminal", menuLabel: "New terminal", icon: Terminal, description: "Run commands in the sandbox" },
  { kind: "environment", label: "Environment", menuLabel: "Environment", icon: KeyRound, description: "Manage variables and secrets" },
];

const CLOUD_TABS = new Set<ThreadDiffPanelTabKind>(["desktop", "browser", "terminal", "environment"]);

export const panelTabKinds = (onDevice: boolean) => onDevice ? PANEL_TAB_KINDS.filter((tab) => !CLOUD_TABS.has(tab.kind)) : PANEL_TAB_KINDS;

export const SIDE_THREAD_TAB: ThreadPanelTabDefinition = {
  kind: "side-thread",
  label: "New side thread",
  menuLabel: "New side thread",
  icon: Split,
  description: "Explore without adding to this chat",
};

const SUBAGENT_TAB: ThreadPanelTabDefinition = {
  kind: "subagent",
  label: "Subagent",
  menuLabel: "Subagent",
  icon: Network,
  description: "Follow a subagent's work",
};

export function subagentTabId(threadId: string) {
  return `subagent:${threadId}`;
}

type SideThreads = FunctionReturnType<typeof api.threads.listSideThreads> | undefined;

function sideThreadLabel(title?: string) {
  return title && title !== DEFAULT_THREAD_TITLE ? title : "New side thread";
}

function tabDefinitionFor(visibleTab: ThreadDiffPanelVisibleTab) {
  if (visibleTab.kind === "side-thread") return SIDE_THREAD_TAB;
  if (visibleTab.kind === "subagent") return SUBAGENT_TAB;
  return PANEL_TAB_KINDS.find((candidate) => candidate.kind === visibleTab.kind);
}

function tabLabelFor(visibleTab: ThreadDiffPanelVisibleTab, tabDefinition: ThreadPanelTabDefinition, sideThreads: SideThreads) {
  if (visibleTab.kind === "side-thread") {
    return sideThreadLabel(sideThreads?.find((sideThread) => sideThread.threadId === visibleTab.threadId)?.title);
  }
  if (visibleTab.kind === "subagent" && visibleTab.subagent) return `${visibleTab.subagent.path} · ${visibleTab.subagent.title}`;
  return tabDefinition.label;
}

type PanelTabProps = {
  visibleTab: ThreadDiffPanelVisibleTab;
  selected: boolean;
  sideThreads: SideThreads;
  pullRequestNumber?: number;
  onSelect: (tab: ThreadDiffPanelVisibleTab) => void;
  onRemove: (tabId: string) => void;
};

function PanelTab({ visibleTab, selected, sideThreads, pullRequestNumber, onSelect, onRemove }: PanelTabProps) {
  const tabDefinition = tabDefinitionFor(visibleTab);
  if (!tabDefinition) return null;
  const Icon = tabDefinition.icon;
  const label = tabLabelFor(visibleTab, tabDefinition, sideThreads);
  const closable = visibleTab.kind !== "overview";

  return (
    <div
      className={cn(
        "group/tab flex h-7 shrink-0 items-center rounded-md transition-colors",
        selected
          ? "bg-foreground/[0.07] text-foreground"
          : "text-muted-foreground hover:bg-foreground/[0.04] hover:text-foreground",
      )}
    >
      <button
        type="button"
        aria-pressed={selected}
        onClick={() => onSelect(visibleTab)}
        className={cn(
          "flex h-full min-w-0 max-w-[168px] items-center gap-1.5 rounded-md pl-2.5 text-[13px] font-medium focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[color:var(--cohere-form-focus)]",
          closable ? "pr-1.5" : "pr-2.5",
        )}
        title={label}
      >
        <Icon className="size-3.5 shrink-0" aria-hidden="true" />
        <span className="truncate">{label}</span>
        {visibleTab.kind === "pull-request" && pullRequestNumber ? (
          <span className="size-1.5 shrink-0 rounded-full bg-[color:var(--project-selected-strong)]" aria-hidden="true" />
        ) : null}
      </button>
      {closable ? (
        <button
          type="button"
          onClick={() => onRemove(visibleTab.id)}
          className={cn(
            "mr-1 inline-flex size-4 shrink-0 items-center justify-center rounded-[4px] hover:bg-foreground/10 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[color:var(--cohere-form-focus)]",
            selected ? "opacity-60 hover:opacity-100" : "opacity-0 group-hover/tab:opacity-60 group-focus-within/tab:opacity-60",
          )}
          aria-label={`Close ${label}`}
          title={`Close ${label}`}
        >
          <X className="size-3" aria-hidden="true" />
        </button>
      ) : null}
    </div>
  );
}

export function PanelTabStrip({ visibleTabs, activeTabId, ...tabProps }: Omit<PanelTabProps, "visibleTab" | "selected"> & { visibleTabs: ThreadDiffPanelVisibleTab[]; activeTabId: string }) {
  return (
    <nav aria-label="Open workspace surfaces" className="surface-tabs-scroll flex min-w-0 items-center gap-0.5 overflow-x-auto">
      {visibleTabs.map((visibleTab) => (
        <PanelTab key={visibleTab.id} visibleTab={visibleTab} selected={activeTabId === visibleTab.id} {...tabProps} />
      ))}
    </nav>
  );
}

function SurfaceMenuItem({
  value,
  label,
  icon,
  checked = false,
  onSelect,
  children,
}: {
  value: string;
  label: string;
  icon: ReactNode;
  checked?: boolean;
  onSelect: () => void;
  children?: ReactNode;
}) {
  return (
    <CommandItem
      value={value}
      keywords={[label]}
      data-checked={checked}
      onSelect={onSelect}
      className="h-8 gap-2.5 rounded-md px-2 py-0 text-[13px]"
    >
      {icon}
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {children}
    </CommandItem>
  );
}

function SandboxStatusLabel({ status, loading }: { status?: SandboxRuntimeStatus; loading: boolean }) {
  if (loading && !status) return null;
  if (status !== "started" && status !== "stopped") return null;
  const awake = status === "started";
  return (
    <span className="inline-flex items-center gap-1.5 text-[11px] font-normal text-muted-foreground">
      <span className={cn("size-1.5 rounded-full", awake ? "bg-[color:var(--cohere-deep-green)] dark:bg-[color:var(--cohere-pale-green)]" : "bg-muted-foreground/50")} aria-hidden="true" />
      {awake ? "Awake" : "Asleep"}
    </span>
  );
}

type SurfaceMenuProps = {
  onDevice: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  openTabIds: Set<string>;
  hasEntries: boolean;
  totals: { additions: number; deletions: number };
  sideThreads: SideThreads;
  subagents?: ReadonlyArray<ThreadSubagent> | undefined;
  sandboxRuntimeStatus?: SandboxRuntimeStatus;
  sandboxStatusLoading: boolean;
  onChoose: (run: () => void) => void;
  onOpenTab: (kind: ThreadDiffPanelTabKind) => void;
  onStartSideThread: () => void;
  onOpenSideThread: (sideThreadId: string) => void;
  onOpenSubagent: (subagent: ThreadSubagentLink) => void;
};

export function SurfaceMenu({
  onDevice,
  open,
  onOpenChange,
  openTabIds,
  hasEntries,
  totals,
  sideThreads,
  subagents,
  sandboxRuntimeStatus,
  sandboxStatusLoading,
  onChoose,
  onOpenTab,
  onStartSideThread,
  onOpenSideThread,
  onOpenSubagent,
}: SurfaceMenuProps) {
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger render={<Button type="button" variant="ghost" size="icon" className="size-7 shrink-0 rounded-md text-muted-foreground hover:text-foreground aria-expanded:bg-foreground/[0.07] aria-expanded:text-foreground" aria-label="Add workspace surface" />}>
        <Plus className="size-4" aria-hidden="true" />
      </PopoverTrigger>
      <PopoverContent side="bottom" align="start" sideOffset={6} className="w-72 overflow-hidden rounded-[var(--radius-xl)] p-0">
        <Command loop className="rounded-none bg-transparent **:data-[slot=input-group]:bg-transparent! **:data-[slot=input-group]:ring-0!">
          <CommandInput placeholder="Search" aria-label="Search workspace surfaces" className="h-10 text-[13px]" />
          <CommandList className="max-h-[min(70vh,26rem)] p-1">
            <CommandEmpty className="px-3 py-6 text-center text-[13px] text-muted-foreground">No matches.</CommandEmpty>
            <CommandGroup>
              {panelTabKinds(onDevice).filter((tab) => tab.kind !== "terminal").map((tab) => {
                const Icon = tab.icon;
                return (
                  <SurfaceMenuItem
                    key={tab.kind}
                    value={tab.kind}
                    label={tab.menuLabel}
                    checked={openTabIds.has(tab.kind)}
                    onSelect={() => onChoose(() => onOpenTab(tab.kind))}
                    icon={<Icon className="size-4 text-muted-foreground" aria-hidden="true" />}
                  >
                    {tab.kind === "diff" && hasEntries ? (
                      <DiffTotals additions={totals.additions} deletions={totals.deletions} />
                    ) : null}
                  </SurfaceMenuItem>
                );
              })}
            </CommandGroup>
            <CommandSeparator className="my-1 bg-foreground/10" />
            <CommandGroup>
              <SurfaceMenuItem
                value="new-side-thread"
                label={SIDE_THREAD_TAB.menuLabel}
                onSelect={() => onChoose(onStartSideThread)}
                icon={<Plus className="size-4 text-muted-foreground" aria-hidden="true" />}
              />
              {sideThreads?.filter((sideThread) => sideThread.hasMessages).map((sideThread) => (
                <SurfaceMenuItem
                  key={sideThread.threadId}
                  value={`side-thread:${sideThread.threadId}`}
                  label={sideThreadLabel(sideThread.title)}
                  checked={openTabIds.has(`side-thread:${sideThread.threadId}`)}
                  onSelect={() => onChoose(() => onOpenSideThread(sideThread.threadId))}
                  icon={<Split className="size-4 text-muted-foreground" aria-hidden="true" />}
                />
              ))}
            </CommandGroup>
            {subagents && subagents.length > 0 ? (
              <>
                <CommandSeparator className="my-1 bg-foreground/10" />
                <CommandGroup heading="Subagents">
                  {subagents.map((subagent) => (
                    <SurfaceMenuItem
                      key={subagent.threadId}
                      value={subagentTabId(subagent.threadId)}
                      label={`${subagent.path} · ${subagent.title}`}
                      checked={openTabIds.has(subagentTabId(subagent.threadId))}
                      onSelect={() => onChoose(() => onOpenSubagent({ threadId: subagent.threadId, path: subagent.path, title: subagent.title }))}
                      icon={<Network className="size-4 text-muted-foreground" aria-hidden="true" />}
                    >
                      <SubagentStatusMark status={subagent.status} />
                    </SurfaceMenuItem>
                  ))}
                </CommandGroup>
              </>
            ) : null}
            {onDevice ? null : (
              <>
                <CommandSeparator className="my-1 bg-foreground/10" />
                <CommandGroup
                  heading={(
                    <span className="flex items-center justify-between gap-2">
                      <span>Terminals</span>
                      <SandboxStatusLabel status={sandboxRuntimeStatus} loading={sandboxStatusLoading} />
                    </span>
                  )}
                >
                  <SurfaceMenuItem
                    value="new-terminal"
                    label="New terminal"
                    onSelect={() => onChoose(() => onOpenTab("terminal"))}
                    icon={<Plus className="size-4 text-muted-foreground" aria-hidden="true" />}
                  />
                </CommandGroup>
              </>
            )}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}

export function PanelWindowActions({ panelMaximized, onMaximizedChange, onClose }: { panelMaximized: boolean; onMaximizedChange?: (maximized: boolean) => void; onClose: () => void }) {
  return (
    <div className="ml-auto flex shrink-0 items-center gap-0.5">
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className={cn("size-7 rounded-md text-muted-foreground hover:text-foreground", panelMaximized && "bg-foreground/[0.07] text-foreground")}
              onClick={() => onMaximizedChange?.(!panelMaximized)}
              aria-pressed={panelMaximized}
              aria-label={panelMaximized ? "Restore surface panel size" : "Maximize surface panel"}
            >
              {panelMaximized ? (
                <Minimize2 className="size-3.5" aria-hidden="true" />
              ) : (
                <Maximize2 className="size-3.5" aria-hidden="true" />
              )}
            </Button>
          }
        />
        <TooltipContent side="bottom" sideOffset={8}>
          {panelMaximized ? "Restore Surface" : "Maximize Surface"}
        </TooltipContent>
      </Tooltip>

      <Tooltip>
        <TooltipTrigger
          render={
            <Button type="button" variant="ghost" size="icon" className="size-7 rounded-md text-muted-foreground hover:text-foreground" onClick={onClose} aria-label="Close panel">
              <PanelRight className="size-3.5" aria-hidden="true" />
            </Button>
          }
        />
        <TooltipContent side="bottom" sideOffset={8}>Close Panel</TooltipContent>
      </Tooltip>
    </div>
  );
}
