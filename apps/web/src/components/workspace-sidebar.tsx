import { activeRun } from "@autopr/shared/thread-run";
import { api } from "@autopr/backend/convex/_generated/api";
import { Button } from "@autopr/ui/components/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@autopr/ui/components/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@autopr/ui/components/dropdown-menu";
import { createHoverCardHandle, HoverCardTrigger, type HoverCardHandle } from "@autopr/ui/components/hover-card";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuItem,
  useSidebar,
} from "@autopr/ui/components/sidebar";
import { cn } from "@autopr/ui/lib/utils";
import { PilotDialog, type PilotDialogTarget } from "#/components/pilot/pilot-dialog";
import { PilotRow } from "#/components/pilot/pilot-row";
import { CommandPalette } from "#/components/command-palette";
import { AutoprIcon } from "#/components/icons/autopr-logo";
import { Link, useNavigate, useRouter, useRouterState } from "@tanstack/react-router";
import { useConvex, useConvexAuth, useMutation, usePaginatedQuery, useQuery } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import {
  ArrowRightLeft,
  Check,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CircleX,
  Clock3,
  Loader2,
  LogOut,
  MailOpen,
  MoreHorizontal,
  Pencil,
  Pin,
  PinOff,
  Plane,
  Plus,
  RefreshCw,
  RotateCcw,
  PanelLeft,
  Search,
  Settings,
  SquarePen,
  Trash2,
  X,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useDeferredValue,
  useEffectEvent,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type ComponentProps,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type RefObject,
} from "react";

import { WorkOSUserButton } from "#/components/auth/workos-user-button";
import { AnthropicLogo } from "#/components/icons/anthropic-logo";
import { OpenAILogo } from "#/components/icons/openai-logo";
import { ModeToggle } from "#/components/mode-toggle";
import { ThreadHoverCard } from "#/components/thread-hover-card";
import { deleteThreadWithCleanup } from "#/lib/delete-thread";
import { fetchJson } from "#/lib/fetch-json";
import { formatRelativeTime } from "@autopr/shared/relative-time";
import { threadApi } from "@autopr/shared/web-api";
import { isThreadSettled, mergeThreadLists } from "@autopr/shared/thread-settled";
import type { PullRequestSignal, ThreadActivity } from "@autopr/backend/convex/lib/threadListRow";
import { sidebarSettledBefore } from "#/lib/sidebar-threads";
import { prefetchThread } from "#/lib/thread-messages-query";
import { requestGeneratedThreadTitle } from "#/lib/thread-title-generation";
import {
  partitionSidebarThreads,
  resolveSnoozePresets,
  resolveNewThreadProjectId,
  sidebarShortcut,
  steppedThreadIndex,
  SETTLED_INITIAL_COUNT,
  SETTLED_PAGE_COUNT,
  type SnoozePreset,
} from "#/lib/workspace-sidebar";
import { nameHue } from "#/lib/name-hue";
import { groupPilotThreads } from "#/lib/pilot-threads";

import { PullRequestStatus } from "#/components/pull-request/pull-request-status";
import type { SettingsTab } from "#/components/settings/settings-tab";
import { SIDEBAR_PAGE_DISPLAY } from "#/lib/sidebar-pages";
import { useUserPreferences } from "#/lib/user-preferences";
import { isAgentProvider, type AgentProvider } from "@autopr/backend/convex/lib/projectSettings";
import { orderedSidebarPages, type SidebarPage } from "@autopr/backend/convex/lib/userPreferences";

const MOBILE_PREFETCH_THREADS = 10;
const THREAD_MENU_ITEM = "gap-2.5 rounded-md px-2 py-1.5 text-[13px]";
const THREAD_MENU_ICON = "size-4 text-muted-foreground";

export type WorkspaceThread = FunctionReturnType<typeof api.threads.listForSidebar>[number];
export type WorkspaceProject = FunctionReturnType<typeof api.projects.list>[number];

const sidebarIconButtonClassName = "inline-flex size-8 shrink-0 items-center justify-center rounded-[6px] text-sidebar-foreground/60 transition hover:bg-sidebar-accent hover:text-sidebar-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-sidebar-ring/50 disabled:cursor-not-allowed disabled:opacity-35";

const sectionActionClassName = "inline-flex size-6 shrink-0 items-center justify-center rounded-[5px] text-sidebar-foreground/50 transition hover:bg-sidebar-accent hover:text-sidebar-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-sidebar-ring/50 disabled:cursor-not-allowed disabled:opacity-35";

function ProviderLogo({ provider }: { provider: AgentProvider }) {
  const Logo = provider === "anthropic" ? AnthropicLogo : OpenAILogo;
  return <Logo className="size-3 shrink-0 opacity-70" />;
}

function projectName(repoFullName: string) {
  const parts = repoFullName.split("/");
  return parts.at(-1) || repoFullName;
}

function projectInitials(name: string) {
  const words = name.split(/[^a-zA-Z0-9]+/).filter(Boolean);
  const initials = words.length > 1 ? `${words[0]![0]}${words[1]![0]}` : (words[0] ?? name).slice(0, 2);
  return initials.toUpperCase();
}

function ProjectBadge({ name }: { name: string }) {
  return (
    <span
      aria-hidden="true"
      style={{ "--badge-hue": nameHue(name) } as CSSProperties}
      className="inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-[4px] bg-[oklch(0.6_0.12_var(--badge-hue)/0.14)] px-[3px] text-[8.5px] font-semibold leading-none tracking-[0.02em] text-[oklch(0.5_0.13_var(--badge-hue))] dark:text-[oklch(0.78_0.1_var(--badge-hue))]"
    >
      {projectInitials(name)}
    </span>
  );
}

function formatSnoozeWake(timestamp?: number) {
  if (!timestamp) return "";
  const wake = new Date(timestamp);
  const now = new Date();
  const time = wake.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const wakeDay = new Date(wake.getFullYear(), wake.getMonth(), wake.getDate()).getTime();
  const dayOffset = Math.round((wakeDay - today) / (24 * 60 * 60 * 1_000));
  if (dayOffset === 0) return time;
  if (dayOffset === 1) return `tomorrow ${time}`;
  return `${wake.toLocaleDateString(undefined, { weekday: "short" })} ${time}`;
}

function SidebarPullRequestLink({ thread, number }: { thread: WorkspaceThread; number: number }) {
  const { setOpenMobile } = useSidebar();
  const imported = thread.pullRequest?.imported;
  const state = imported?.state === "open" && imported.draft ? "draft" : imported?.state ?? "unknown";
  return (
    <Link
      to="/project/$projectId/pulls"
      params={{ projectId: thread.projectId }}
      search={{ number }}
      onClick={() => setOpenMobile(false)}
      aria-label={`Review pull request #${number}`}
      className="pointer-events-auto inline-flex shrink-0 items-center py-0.5 text-[10px] hover:underline focus-visible:outline focus-visible:outline-1 focus-visible:outline-offset-2"
    >
      <PullRequestStatus state={state} number={number} />
    </Link>
  );
}

const pullRequestSignalDisplay = {
  checks: { label: "Checks", Icon: CircleDashed, className: "text-sidebar-foreground/60" },
  failing: { label: "PR failing", Icon: CircleX, className: "text-destructive" },
  ready: { label: "PR ready", Icon: CircleCheck, className: "text-emerald-600 dark:text-emerald-400" },
} satisfies Record<PullRequestSignal, { label: string; Icon: typeof CircleX; className: string }>;

function PullRequestSignalBadge({ signal }: { signal: PullRequestSignal }) {
  const { label, Icon, className } = pullRequestSignalDisplay[signal];
  return (
    <span className={cn("inline-flex shrink-0 items-center gap-1 font-medium", className)}>
      <Icon className="size-3" aria-hidden="true" />
      {label}
    </span>
  );
}

type ThreadRowProps = {
  thread: WorkspaceThread;
  hoverCard: HoverCardHandle<string>;
  project: WorkspaceProject | undefined;
  active: boolean;
  settled: boolean;
  snoozed: boolean;
  shortcut: string | undefined;
  isRenaming: boolean;
  isRegeneratingTitle: boolean;
  snoozePresets: readonly SnoozePreset[];
  renamingTitle: string;
  onRenamingTitleChange: (title: string) => void;
  onActivate: () => void;
  onPrefetch: () => void;
  onRename: () => void;
  onCancelRename: () => void;
  onCommitRename: () => void;
  onPin: (pinned: boolean) => void;
  onRegenerateTitle: () => void;
  onMarkUnread: () => void;
  onSnooze: (snoozedUntil: number) => void;
  onWake: () => void;
  onSettle: (settled: boolean) => void;
  onDelete: () => void;
  crew?: boolean;
  moveTargets: ReadonlyArray<{ threadId: string; title: string }>;
  onPromote?: () => void;
  onMoveToPilot: (pilotThreadId: string) => void;
  onRemoveFromCrew?: () => void;
};

function ThreadSnoozeMenuItem({
  snoozed,
  live,
  snoozePresets,
  onWake,
  onSnooze,
}: Pick<ThreadRowProps, "snoozed" | "snoozePresets" | "onWake" | "onSnooze"> & { live: boolean | undefined }) {
  if (snoozed) {
    return (
      <DropdownMenuItem className={THREAD_MENU_ITEM} onClick={onWake}>
        <Clock3 className={THREAD_MENU_ICON} />
        Wake thread
      </DropdownMenuItem>
    );
  }
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger className={THREAD_MENU_ITEM} disabled={live}>
        <Clock3 className={THREAD_MENU_ICON} />
        Snooze
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent className="w-52 rounded-[var(--radius-xl)] p-1 shadow-lg">
        {snoozePresets.map((preset) => (
          <DropdownMenuItem
            key={preset.id}
            className={THREAD_MENU_ITEM}
            onClick={() => onSnooze(preset.snoozedUntil)}
          >
            <span>{preset.label}</span>
            <span className="ml-auto text-[11px] text-muted-foreground">
              {preset.whenLabel}
            </span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

function ThreadPilotMenuItems({
  crew,
  live,
  moveTargets,
  onPromote,
  onMoveToPilot,
  onRemoveFromCrew,
}: Pick<ThreadRowProps, "crew" | "moveTargets" | "onPromote" | "onMoveToPilot" | "onRemoveFromCrew"> & { live: boolean | undefined }) {
  return (
    <>
      {onPromote || onRemoveFromCrew || moveTargets.length > 0 ? <DropdownMenuSeparator className="mx-0 my-1" /> : null}
      {onPromote ? (
        <DropdownMenuItem className={THREAD_MENU_ITEM} disabled={live} onClick={onPromote}>
          <Plane className={THREAD_MENU_ICON} />
          Promote to Pilot
        </DropdownMenuItem>
      ) : null}
      {moveTargets.length > 0 ? (
        <DropdownMenuSub>
          <DropdownMenuSubTrigger className={THREAD_MENU_ITEM}>
            <ArrowRightLeft className={THREAD_MENU_ICON} />
            {crew ? "Move to" : "Add to Pilot"}
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="w-52 rounded-[var(--radius-xl)] p-1 shadow-lg">
            {moveTargets.map((target) => (
              <DropdownMenuItem key={target.threadId} className={THREAD_MENU_ITEM} onClick={() => onMoveToPilot(target.threadId)}>
                <span className="truncate">{target.title}</span>
              </DropdownMenuItem>
            ))}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      ) : null}
      {onRemoveFromCrew ? (
        <DropdownMenuItem className={THREAD_MENU_ITEM} onClick={onRemoveFromCrew}>
          <LogOut className={THREAD_MENU_ICON} />
          Remove from crew
        </DropdownMenuItem>
      ) : null}
    </>
  );
}

function ThreadActionsMenu({
  thread,
  crew,
  pinned,
  settled,
  snoozed,
  snoozePresets,
  isRegeneratingTitle,
  moveTargets,
  onPin,
  onSettle,
  onWake,
  onSnooze,
  onRename,
  onRegenerateTitle,
  onMarkUnread,
  onPromote,
  onMoveToPilot,
  onRemoveFromCrew,
  onDelete,
}: Pick<
  ThreadRowProps,
  | "thread"
  | "crew"
  | "settled"
  | "snoozed"
  | "snoozePresets"
  | "isRegeneratingTitle"
  | "moveTargets"
  | "onPin"
  | "onSettle"
  | "onWake"
  | "onSnooze"
  | "onRename"
  | "onRegenerateTitle"
  | "onMarkUnread"
  | "onPromote"
  | "onMoveToPilot"
  | "onRemoveFromCrew"
  | "onDelete"
> & { pinned: boolean }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <button
            type="button"
            aria-label={`Actions for ${thread.title ?? "thread"}`}
            onClick={(event) => event.stopPropagation()}
            className="pointer-events-auto inline-flex size-6 shrink-0 items-center justify-center rounded-[5px] text-sidebar-foreground/50 transition hover:bg-sidebar-foreground/10 hover:text-sidebar-foreground"
          />
        }
      >
        <MoreHorizontal className="size-3.5" aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" side="right" sideOffset={6} className="w-52 rounded-[var(--radius-xl)] p-1 shadow-lg">
        {crew ? null : (
          <DropdownMenuItem className={THREAD_MENU_ITEM} onClick={() => onPin(!pinned)}>
            {pinned ? <PinOff className={THREAD_MENU_ICON} /> : <Pin className={THREAD_MENU_ICON} />}
            {pinned ? "Unpin thread" : "Pin thread"}
          </DropdownMenuItem>
        )}
        <DropdownMenuItem className={THREAD_MENU_ITEM} onClick={() => onSettle(!settled)}>
          {settled ? <RotateCcw className={THREAD_MENU_ICON} /> : <Check className={THREAD_MENU_ICON} />}
          {settled ? "Un-settle thread" : "Settle thread"}
        </DropdownMenuItem>
        {crew ? null : (
          <ThreadSnoozeMenuItem
            snoozed={snoozed}
            live={Boolean(activeRun(thread))}
            snoozePresets={snoozePresets}
            onWake={onWake}
            onSnooze={onSnooze}
          />
        )}
        <DropdownMenuSeparator className="mx-0 my-1" />
        <DropdownMenuItem className={THREAD_MENU_ITEM} onClick={onRename}>
          <Pencil className={THREAD_MENU_ICON} />
          Rename thread
        </DropdownMenuItem>
        <DropdownMenuItem className={THREAD_MENU_ITEM} disabled={isRegeneratingTitle} onClick={onRegenerateTitle}>
          <RefreshCw className={THREAD_MENU_ICON} />
          {isRegeneratingTitle ? "Regenerating…" : "Regenerate title"}
        </DropdownMenuItem>
        <DropdownMenuItem className={THREAD_MENU_ITEM} onClick={onMarkUnread}>
          <MailOpen className={THREAD_MENU_ICON} />
          Mark unread
        </DropdownMenuItem>
        <ThreadPilotMenuItems
          crew={crew}
          live={Boolean(activeRun(thread))}
          moveTargets={moveTargets}
          onPromote={onPromote}
          onMoveToPilot={onMoveToPilot}
          onRemoveFromCrew={onRemoveFromCrew}
        />
        <DropdownMenuSeparator className="mx-0 my-1" />
        <DropdownMenuItem className={THREAD_MENU_ITEM} variant="destructive" onClick={onDelete}>
          <Trash2 />
          Delete
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function ThreadOpenButton({
  thread,
  unread,
  sandboxDescription,
  className,
  onActivate,
  onPrefetch,
  onDoubleClick,
}: Pick<ThreadRowProps, "thread" | "onActivate" | "onPrefetch"> & {
  unread: boolean;
  sandboxDescription: string | undefined;
  className: string;
  onDoubleClick: (event: ReactMouseEvent) => void;
}) {
  return (
    <button
      type="button"
      aria-label={`Open ${unread ? "unread " : ""}thread ${thread.title ?? thread.threadId}`}
      aria-description={sandboxDescription}
      onClick={onActivate}
      onPointerEnter={onPrefetch}
      onFocus={onPrefetch}
      onDoubleClick={onDoubleClick}
      className={className}
    />
  );
}

function ThreadActivityStatus({
  shortcut,
  activity,
  updatedAt,
}: {
  shortcut: string | undefined;
  activity: ThreadActivity;
  updatedAt: number;
}) {
  if (shortcut) {
    return (
      <kbd className="rounded-[3px] bg-sidebar-foreground/[0.08] px-1 py-px font-mono text-[9px] text-sidebar-foreground/55">
        {shortcut}
      </kbd>
    );
  }
  if (activity === "working") {
    return (
      <span className="inline-flex items-center gap-1 text-[11px] text-sidebar-foreground/65">
        <Loader2 className="size-3 animate-spin" aria-hidden="true" />
        Working
      </span>
    );
  }
  if (activity === "failed") {
    return (
      <span className="inline-flex items-center gap-1 text-[11px] text-destructive">
        <CircleAlert className="size-3" aria-hidden="true" />
        Failed
      </span>
    );
  }
  if (activity === "needs_you") {
    return (
      <span className="inline-flex items-center gap-1 text-[11px] font-medium text-amber-600 dark:text-amber-400">
        <CircleAlert className="size-3" aria-hidden="true" />
        Needs you
      </span>
    );
  }
  if (activity === "waiting") {
    return (
      <span className="inline-flex items-center gap-1 text-[11px] text-sidebar-foreground/55">
        <Clock3 className="size-3" aria-hidden="true" />
        Waiting
      </span>
    );
  }
  return (
    <span className="text-[11px] tabular-nums text-sidebar-foreground/40">
      {formatRelativeTime(updatedAt)}
    </span>
  );
}

type ThreadRowLayoutProps = Pick<ThreadRowProps, "thread" | "hoverCard" | "active" | "shortcut" | "onActivate" | "onPrefetch"> & {
  unread: boolean;
  repoName: string;
  sandboxDescription: string | undefined;
  title: ReactNode;
  actions: ReactNode;
  pullRequestLink: ReactNode;
  onDoubleClick: (event: ReactMouseEvent) => void;
};

function ThreadRowItem({ thread, hoverCard, children }: Pick<ThreadRowProps, "thread" | "hoverCard"> & { children: ReactNode }) {
  return (
    <HoverCardTrigger
      handle={hoverCard}
      payload={thread.threadId}
      delay={300}
      closeDelay={100}
      onPointerDown={() => hoverCard.close()}
      render={<li />}
      className="group/thread relative list-none"
    >
      {children}
    </HoverCardTrigger>
  );
}

function ShelvedThreadRow({
  thread,
  hoverCard,
  active,
  snoozed,
  shortcut,
  unread,
  repoName,
  sandboxDescription,
  title,
  actions,
  pullRequestLink,
  onActivate,
  onPrefetch,
  onDoubleClick,
}: ThreadRowLayoutProps & { snoozed: boolean }) {
  return (
    <ThreadRowItem thread={thread} hoverCard={hoverCard}>
      <div
        className={cn(
          "relative flex h-9 items-center gap-2 rounded-lg px-2.5 text-sidebar-foreground/50 transition-colors hover:bg-sidebar-accent/60 hover:text-sidebar-foreground group-data-popup-open/thread:bg-sidebar-accent/60 group-data-popup-open/thread:text-sidebar-foreground",
          active && "bg-sidebar-accent text-sidebar-foreground group-data-popup-open/thread:bg-sidebar-accent",
        )}
      >
        {unread ? (
          <span className="absolute inset-y-2 left-0 w-0.5 bg-sidebar-foreground" aria-hidden="true" />
        ) : null}
        <ThreadOpenButton
          thread={thread}
          unread={unread}
          sandboxDescription={sandboxDescription}
          onActivate={onActivate}
          onPrefetch={onPrefetch}
          onDoubleClick={onDoubleClick}
          className="absolute inset-0 z-0 cursor-pointer rounded-[6px] outline-none focus-visible:ring-1 focus-visible:ring-sidebar-ring/50"
        />
        <div className="pointer-events-none relative z-10 flex min-w-0 flex-1 items-center gap-2">
          {unread ? <span className="size-1.5 shrink-0 rounded-full bg-sidebar-foreground" aria-hidden="true" /> : null}
          {snoozed ? (
            <Clock3 className="size-3.5 shrink-0 opacity-70" aria-hidden="true" />
          ) : (
            <ProjectBadge name={repoName} />
          )}
          {title}
          {pullRequestLink}
          <span className="ml-auto shrink-0 text-[11px] tabular-nums text-sidebar-foreground/35 group-hover/thread:opacity-0 group-has-[:focus-visible]/thread:opacity-0 group-has-[[data-popup-open]]/thread:opacity-0">
            {shortcut ?? (snoozed
              ? formatSnoozeWake(thread.snoozedUntil)
              : formatRelativeTime(thread.updatedAt))}
          </span>
          <span className="pointer-events-auto absolute right-0 opacity-0 transition-opacity group-hover/thread:opacity-100 group-has-[:focus-visible]/thread:opacity-100 has-[[data-popup-open]]:opacity-100 pointer-coarse:static pointer-coarse:-my-1 pointer-coarse:opacity-100">
            {actions}
          </span>
        </div>
      </div>
    </ThreadRowItem>
  );
}

function ActiveThreadRow({
  thread,
  hoverCard,
  active,
  pinned,
  shortcut,
  unread,
  repoName,
  sandboxDescription,
  title,
  actions,
  pullRequestLink,
  onActivate,
  onPrefetch,
  onDoubleClick,
}: ThreadRowLayoutProps & { pinned: boolean }) {
  const { activity, pullRequestSignal } = thread;
  return (
    <ThreadRowItem thread={thread} hoverCard={hoverCard}>
      <div
        className={cn(
          "relative rounded-lg px-2.5 py-2 text-sidebar-foreground/70 transition-colors",
          active
            ? "bg-sidebar-accent text-sidebar-foreground"
            : "hover:bg-sidebar-accent/60 hover:text-sidebar-foreground group-data-popup-open/thread:bg-sidebar-accent/60 group-data-popup-open/thread:text-sidebar-foreground",
        )}
      >
        {unread ? (
          <span className="absolute inset-y-2.5 left-0 w-0.5 rounded-full bg-sidebar-foreground" aria-hidden="true" />
        ) : null}
        <ThreadOpenButton
          thread={thread}
          unread={unread}
          sandboxDescription={sandboxDescription}
          onActivate={onActivate}
          onPrefetch={onPrefetch}
          onDoubleClick={onDoubleClick}
          className="absolute inset-0 z-0 cursor-pointer rounded-lg outline-none focus-visible:ring-1 focus-visible:ring-sidebar-ring/50"
        />
        <div className="pointer-events-none relative z-10 flex min-w-0 items-center gap-2">
          {pinned ? <Pin className="size-3 shrink-0 text-sidebar-foreground/50" aria-hidden="true" /> : null}
          {title}
          <span className="relative flex shrink-0 items-center">
            <span className="flex items-center transition-opacity group-hover/thread:opacity-0 group-has-[:focus-visible]/thread:opacity-0 group-has-[[data-popup-open]]/thread:opacity-0">
              <ThreadActivityStatus shortcut={shortcut} activity={activity} updatedAt={thread.updatedAt} />
            </span>
            <span className="pointer-events-auto absolute right-[-4px] opacity-0 transition-opacity group-hover/thread:opacity-100 group-has-[:focus-visible]/thread:opacity-100 has-[[data-popup-open]]:opacity-100 pointer-coarse:static pointer-coarse:-my-1 pointer-coarse:-mr-1 pointer-coarse:ml-1 pointer-coarse:opacity-100">
              {actions}
            </span>
          </span>
        </div>
        <div className="pointer-events-none relative z-10 mt-1 flex min-w-0 items-center gap-1.5 text-[11.5px] text-sidebar-foreground/45">
          {pullRequestSignal ? <PullRequestSignalBadge signal={pullRequestSignal} /> : null}
          <ProjectBadge name={repoName} />
          <span className="fade-truncate min-w-0 flex-1">{repoName}</span>
          {isAgentProvider(thread.agentProvider) ? <ProviderLogo provider={thread.agentProvider} /> : null}
          {pullRequestLink}
        </div>
      </div>
    </ThreadRowItem>
  );
}

function ThreadRow({
  thread,
  hoverCard,
  project,
  active,
  settled,
  snoozed,
  shortcut,
  isRenaming,
  isRegeneratingTitle,
  snoozePresets,
  renamingTitle,
  onRenamingTitleChange,
  onActivate,
  onPrefetch,
  onRename,
  onCancelRename,
  onCommitRename,
  onPin,
  onRegenerateTitle,
  onMarkUnread,
  onSnooze,
  onWake,
  onSettle,
  onDelete,
  crew = false,
  moveTargets,
  onPromote,
  onMoveToPilot,
  onRemoveFromCrew,
}: ThreadRowProps) {
  const renameCommittedRef = useRef(false);
  const pullRequestLink = thread.pullRequest ? <SidebarPullRequestLink thread={thread} number={thread.pullRequest.number} /> : null;
  const pinned = Boolean(thread.pinnedAt);
  const unread = Boolean(thread.unreadAt);
  const sandboxDescription = project
    ? "This thread is using the Boat sandbox"
    : undefined;
  const repoName = project ? projectName(project.repoFullName) : "Project";

  useEffect(() => {
    if (isRenaming) renameCommittedRef.current = false;
  }, [isRenaming]);

  const handleRenameKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    event.stopPropagation();
    if (event.key === "Enter") {
      event.preventDefault();
      renameCommittedRef.current = true;
      onCommitRename();
    } else if (event.key === "Escape") {
      event.preventDefault();
      renameCommittedRef.current = true;
      onCancelRename();
    }
  };

  const title = isRenaming ? (
    <input
      autoFocus
      value={renamingTitle}
      aria-label="Thread title"
      onChange={(event) => onRenamingTitleChange(event.target.value)}
      onFocus={(event) => event.currentTarget.select()}
      onKeyDown={handleRenameKeyDown}
      onBlur={() => {
        if (!renameCommittedRef.current) onCommitRename();
      }}
      onClick={(event) => event.stopPropagation()}
      className="pointer-events-auto min-w-0 flex-1 rounded-[4px] border border-sidebar-border bg-sidebar px-1.5 py-0.5 text-[13px] text-sidebar-foreground outline-none focus:border-sidebar-foreground/40"
    />
  ) : (
    <span className={cn(
      "fade-truncate min-w-0 flex-1 text-[13px] leading-[1.35]",
      unread ? "font-semibold text-sidebar-foreground" : "font-medium",
    )}>
      {thread.title ?? "Untitled thread"}
    </span>
  );

  const handleDoubleClick = (event: ReactMouseEvent) => {
    if ((event.target as HTMLElement).closest("button, input")) return;
    event.preventDefault();
    onRename();
  };

  const actions = (
    <ThreadActionsMenu
      thread={thread}
      crew={crew}
      pinned={pinned}
      settled={settled}
      snoozed={snoozed}
      snoozePresets={snoozePresets}
      isRegeneratingTitle={isRegeneratingTitle}
      moveTargets={moveTargets}
      onPin={onPin}
      onSettle={onSettle}
      onWake={onWake}
      onSnooze={onSnooze}
      onRename={onRename}
      onRegenerateTitle={onRegenerateTitle}
      onMarkUnread={onMarkUnread}
      onPromote={onPromote}
      onMoveToPilot={onMoveToPilot}
      onRemoveFromCrew={onRemoveFromCrew}
      onDelete={onDelete}
    />
  );

  const layoutProps = {
    thread,
    hoverCard,
    active,
    shortcut,
    unread,
    repoName,
    sandboxDescription,
    title,
    actions,
    pullRequestLink,
    onActivate,
    onPrefetch,
    onDoubleClick: handleDoubleClick,
  };

  if (settled || snoozed) {
    return <ShelvedThreadRow {...layoutProps} snoozed={snoozed} />;
  }

  return <ActiveThreadRow {...layoutProps} pinned={pinned} />;
}

function SidebarPageLinks({
  pages,
  pullsProjectId,
  onPullsPage,
  collapsed,
  onOpenSettings,
}: {
  pages: readonly SidebarPage[];
  pullsProjectId: string | undefined;
  onPullsPage: boolean;
  collapsed: boolean;
  onOpenSettings: (tab: SettingsTab) => void;
}) {
  const { setOpenMobile } = useSidebar();
  const className = collapsed
    ? sidebarIconButtonClassName
    : "flex h-8 w-full items-center gap-2.5 rounded-lg px-2.5 text-left text-[13px] font-medium text-sidebar-foreground/70 transition-colors hover:bg-sidebar-accent/60 hover:text-sidebar-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-sidebar-ring/50";
  const activeClassName = "bg-sidebar-accent text-sidebar-foreground hover:bg-sidebar-accent";

  return pages.map((page) => {
    const { label, Icon } = SIDEBAR_PAGE_DISPLAY[page];
    const content = (
      <>
        <Icon className={collapsed ? "size-[18px]" : "size-4 shrink-0"} aria-hidden="true" />
        {collapsed ? null : label}
      </>
    );
    if (page === "pulls") {
      if (!pullsProjectId) return null;
      return (
        <Link
          key={page}
          to="/project/$projectId/pulls"
          params={{ projectId: pullsProjectId }}
          onClick={() => setOpenMobile(false)}
          aria-label={collapsed ? label : undefined}
          title={collapsed ? label : undefined}
          aria-current={onPullsPage ? "page" : undefined}
          className={cn(className, onPullsPage && activeClassName)}
        >
          {content}
        </Link>
      );
    }
    return (
      <button
        key={page}
        type="button"
        onClick={() => {
          setOpenMobile(false);
          onOpenSettings("drive");
        }}
        aria-label={collapsed ? label : undefined}
        title={collapsed ? label : undefined}
        className={className}
      >
        {content}
      </button>
    );
  });
}

type ThreadRowOptions = {
  settled: boolean;
  snoozed: boolean;
  shortcut?: string;
  crew?: boolean;
};

function sidebarListState(
  threads: WorkspaceThread[] | undefined,
  projects: WorkspaceProject[] | undefined,
  hasThreads: boolean,
) {
  if (threads === undefined || projects === undefined) return "loading";
  if (projects.length === 0) return "no-projects";
  return hasThreads ? "ready" : "empty";
}

function SidebarSearchField({
  open,
  query,
  inputRef,
  onQueryChange,
  onClose,
  onCollapse,
}: {
  open: boolean;
  query: string;
  inputRef: RefObject<HTMLInputElement | null>;
  onQueryChange: (query: string) => void;
  onClose: () => void;
  onCollapse: () => void;
}) {
  if (!open && !query) return null;
  return (
    <div className="shrink-0 px-3 pb-1 pt-1">
      <div className="relative flex h-9 items-center rounded-[8px] border border-sidebar-border bg-sidebar-accent/40 transition focus-within:border-sidebar-foreground/30">
        <Search className="pointer-events-none absolute left-2.5 size-4 text-sidebar-foreground/45" aria-hidden="true" />
        <input
          ref={inputRef}
          type="search"
          value={query}
          onChange={(event) => onQueryChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              onClose();
              event.currentTarget.blur();
            }
          }}
          onBlur={() => {
            if (!query.trim()) onCollapse();
          }}
          placeholder="Search threads"
          aria-label="Search threads"
          className="h-full min-w-0 flex-1 bg-transparent pl-9 pr-8 text-[13px] text-sidebar-foreground outline-none placeholder:text-sidebar-foreground/45 [&::-webkit-search-cancel-button]:appearance-none"
        />
        <button
          type="button"
          onMouseDown={(event) => event.preventDefault()}
          onClick={onClose}
          aria-label="Close search"
          className="absolute right-2 inline-flex size-5 items-center justify-center rounded-[4px] text-sidebar-foreground/40 transition hover:bg-sidebar-accent hover:text-sidebar-foreground"
        >
          <X className="size-3" aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}

function SidebarPagesNav({
  visible,
  className,
  pages,
  pullsProjectId,
  onPullsPage,
  onOpenSettings,
}: Omit<ComponentProps<typeof SidebarPageLinks>, "collapsed"> & { visible: boolean; className: string }) {
  if (pages.length === 0 || !visible) return null;
  return (
    <nav aria-label="Pages" className={className}>
      <SidebarPageLinks
        pages={pages}
        pullsProjectId={pullsProjectId}
        onPullsPage={onPullsPage}
        collapsed={false}
        onOpenSettings={onOpenSettings}
      />
    </nav>
  );
}

function SidebarPilotsSection({
  count,
  onCreatePilot,
  children,
}: {
  count: number;
  onCreatePilot: () => void;
  children: ReactNode;
}) {
  return (
    <section aria-label="Pilots" className="pb-1">
      <div className="flex h-10 items-center gap-1.5 px-2">
        <h2 className="min-w-0 flex-1 truncate text-[13px] font-medium text-sidebar-foreground">
          Pilots
        </h2>
        <button
          type="button"
          onClick={onCreatePilot}
          aria-label="New Pilot"
          title="New Pilot"
          className={sectionActionClassName}
        >
          <Plus className="size-3.5" aria-hidden="true" />
        </button>
      </div>
      {count > 0 ? (
        <ul className="space-y-1">
          {children}
        </ul>
      ) : null}
    </section>
  );
}

function SidebarThreadsPlaceholder({
  state,
  searchQuery,
  onCreateProject,
  onStartThread,
}: {
  state: Exclude<ReturnType<typeof sidebarListState>, "ready">;
  searchQuery: string;
  onCreateProject: () => void;
  onStartThread: () => void;
}) {
  if (state === "loading") {
    return (
      <div className="flex items-center gap-2 px-2 py-5 text-[12px] text-sidebar-foreground/40">
        <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
        Loading threads
      </div>
    );
  }
  if (state === "no-projects") {
    return (
      <div className="mx-1 border border-dashed border-sidebar-border px-3 py-6 text-center">
        <p className="text-[12px] text-sidebar-foreground/45">Add a project to start a thread.</p>
        <button type="button" onClick={onCreateProject} className="mt-3 text-[12px] font-medium text-sidebar-foreground/75 hover:text-sidebar-foreground">
          Add project
        </button>
      </div>
    );
  }
  return (
    <div className="mx-1 border border-dashed border-sidebar-border px-3 py-6 text-center">
      <p className="text-[12px] text-sidebar-foreground/45">
        {searchQuery.trim() ? "No matching threads." : "No threads yet."}
      </p>
      {!searchQuery.trim() ? (
        <button type="button" onClick={onStartThread} className="mt-3 text-[12px] font-medium text-sidebar-foreground/75 hover:text-sidebar-foreground">
          Start a thread
        </button>
      ) : null}
    </div>
  );
}

function SidebarThreadList({
  pinned,
  active,
  snoozed,
  settled,
  visibleSnoozed,
  visibleSettled,
  hiddenSettledCount,
  moreSettled,
  showJumpHints,
  nowTimestamp,
  snoozedShelfExpanded,
  settledExpanded,
  onToggleSnoozedShelf,
  onToggleSettled,
  onShowMoreSettled,
  renderThreadRow,
}: {
  pinned: WorkspaceThread[];
  active: WorkspaceThread[];
  snoozed: WorkspaceThread[];
  settled: WorkspaceThread[];
  visibleSnoozed: WorkspaceThread[];
  visibleSettled: WorkspaceThread[];
  hiddenSettledCount: number;
  moreSettled: boolean;
  showJumpHints: boolean;
  nowTimestamp: number;
  snoozedShelfExpanded: boolean;
  settledExpanded: boolean;
  onToggleSnoozedShelf: () => void;
  onToggleSettled: () => void;
  onShowMoreSettled: () => void;
  renderThreadRow: (thread: WorkspaceThread, options: ThreadRowOptions) => ReactNode;
}) {
  return (
    <ul className="space-y-1">
      {pinned.length > 0 ? (
        <li aria-hidden="true" className="list-none">
          <div className="mb-1 flex items-center gap-2 px-2.5">
            <span className="text-[11.5px] font-medium text-sidebar-foreground/45">Pinned</span>
            <span className="h-px flex-1 bg-sidebar-border/60" />
          </div>
        </li>
      ) : null}
      {pinned.map((thread, index) => renderThreadRow(thread, {
        settled: false,
        snoozed: false,
        shortcut: showJumpHints && index < 9 ? `⌘${index + 1}` : undefined,
      }))}
      {pinned.length > 0 && active.length > 0 ? (
        <li aria-hidden="true" className="list-none">
          <div className="mx-2.5 mb-1 mt-3 h-px bg-sidebar-border/60" />
        </li>
      ) : null}
      {active.map((thread, index) => {
        const shortcutIndex = pinned.length + index;
        return renderThreadRow(thread, {
          settled: false,
          snoozed: false,
          shortcut: showJumpHints && shortcutIndex < 9
            ? `⌘${shortcutIndex + 1}`
            : undefined,
        });
      })}
      {snoozed.length > 0 ? (
        <li className="list-none">
          <button
            type="button"
            onClick={onToggleSnoozedShelf}
            aria-expanded={snoozedShelfExpanded}
            className="mb-1 mt-3 flex w-full items-center gap-2 px-2.5 text-left"
          >
            <span className="text-[11.5px] font-medium text-sidebar-foreground/45">
              Snoozed <span className="tabular-nums text-sidebar-foreground/30">{snoozed.length}</span>
            </span>
            <span className="h-px flex-1 bg-sidebar-border/60" />
            {snoozedShelfExpanded ? (
              <ChevronDown className="size-3 text-sidebar-foreground/35" aria-hidden="true" />
            ) : (
              <ChevronRight className="size-3 text-sidebar-foreground/35" aria-hidden="true" />
            )}
          </button>
        </li>
      ) : null}
      {visibleSnoozed.map((thread, index) => {
        const shortcutIndex = pinned.length + active.length + index;
        return renderThreadRow(thread, {
          settled: isThreadSettled(thread, nowTimestamp),
          snoozed: true,
          shortcut: showJumpHints && shortcutIndex < 9
            ? `⌘${shortcutIndex + 1}`
            : undefined,
        });
      })}
      {settled.length > 0 || moreSettled ? (
        <li className="list-none">
          <button
            type="button"
            onClick={onToggleSettled}
            aria-expanded={settledExpanded}
            className="mt-3 flex h-7 w-full items-center gap-1.5 rounded-lg px-2.5 text-left text-[12px] text-sidebar-foreground/45 transition hover:bg-sidebar-accent/60 hover:text-sidebar-foreground focus-visible:ring-1 focus-visible:ring-sidebar-ring/50"
          >
            <span>Settled</span>
            <span className="text-[11px] tabular-nums text-sidebar-foreground/30">{settled.length}{moreSettled ? "+" : ""}</span>
            <ChevronRight className={cn("ml-auto size-3 transition-transform", settledExpanded && "rotate-90")} aria-hidden="true" />
          </button>
        </li>
      ) : null}
      {visibleSettled.map((thread, index) => {
        const shortcutIndex = pinned.length + active.length + visibleSnoozed.length + index;
        return renderThreadRow(thread, {
          settled: true,
          snoozed: false,
          shortcut: showJumpHints && shortcutIndex < 9
            ? `⌘${shortcutIndex + 1}`
            : undefined,
        });
      })}
      {settledExpanded && (hiddenSettledCount > 0 || moreSettled) ? (
        <li className="list-none">
          <button
            type="button"
            onClick={onShowMoreSettled}
            className="mt-1 flex h-[30px] w-full items-center justify-center gap-1.5 rounded-[6px] border border-dashed border-sidebar-border font-mono text-[10px] text-sidebar-foreground/40 transition hover:border-sidebar-foreground/25 hover:bg-sidebar-accent/40 hover:text-sidebar-foreground"
          >
            Show {moreSettled ? SETTLED_PAGE_COUNT : Math.min(hiddenSettledCount, SETTLED_PAGE_COUNT)} more
            {hiddenSettledCount > 0 ? (
              <span className="text-sidebar-foreground/25">
                ({hiddenSettledCount}{moreSettled ? "+" : ""} settled hidden)
              </span>
            ) : null}
          </button>
        </li>
      ) : null}
    </ul>
  );
}

function DeleteThreadDialog({
  thread,
  error,
  deleting,
  onOpenChange,
  onCancel,
  onConfirm,
}: {
  thread: WorkspaceThread | null;
  error: string | null;
  deleting: boolean;
  onOpenChange: (open: boolean) => void;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <Dialog open={Boolean(thread)} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-[320px] gap-3 p-4" showCloseButton={false}>
        <DialogHeader>
          <DialogTitle className="text-sm">{thread?.pilot ? "Delete Pilot?" : "Delete thread?"}</DialogTitle>
          <DialogDescription className="line-clamp-3 text-[12px]">
            {thread?.title ?? thread?.threadId}
            {thread?.pilot ? ". Its crew threads return to your thread list, and its Drive is deleted." : null}
          </DialogDescription>
        </DialogHeader>
        {error ? <p className="text-xs text-destructive" role="alert">{error}</p> : null}
        <DialogFooter className="flex-row justify-end gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={deleting}
            onClick={onCancel}
          >
            Cancel
          </Button>
          <Button
            type="button"
            variant="destructive"
            size="sm"
            disabled={deleting}
            onClick={onConfirm}
          >
            {deleting ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : null}
            Delete
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function DemotePilotDialog({
  pilot,
  onOpenChange,
  onCancel,
  onConfirm,
}: {
  pilot: WorkspaceThread | null;
  onOpenChange: (open: boolean) => void;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <Dialog open={Boolean(pilot)} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-[320px] gap-3 p-4" showCloseButton={false}>
        <DialogHeader>
          <DialogTitle className="text-sm">Demote to thread?</DialogTitle>
          <DialogDescription className="text-[12px]">
            {pilot?.title} becomes a regular thread. Its crew threads return to your thread list, and its Drive
            (plan, rules, digest, reports) is deleted.
          </DialogDescription>
        </DialogHeader>
        <DialogFooter className="flex-row justify-end gap-2">
          <Button type="button" variant="outline" size="sm" onClick={onCancel}>Cancel</Button>
          <Button type="button" variant="destructive" size="sm" onClick={onConfirm}>Demote</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function SidebarActionError({ error, hidden }: { error: string | null; hidden: boolean }) {
  if (!error || hidden) return null;
  return (
    <div className="fixed bottom-4 left-1/2 z-50 -translate-x-1/2 border border-destructive/30 bg-popover px-3 py-2 text-xs text-destructive">
      {error}
    </div>
  );
}

export function WorkspaceSidebar({
  projects,
  threads: liveThreads,
  activeProjectId,
  activeThreadId,
  onCreateProject,
  onOpenSettings,
}: {
  projects: WorkspaceProject[] | undefined;
  threads: WorkspaceThread[] | undefined;
  activeProjectId?: string;
  activeThreadId?: string;
  onCreateProject: () => void;
  onOpenSettings: (tab?: SettingsTab) => void;
}) {
  const navigate = useNavigate();
  const { preferences, loaded: preferencesLoaded } = useUserPreferences();
  const sidebarPages = preferencesLoaded ? orderedSidebarPages(preferences.sidebarPages) : [];
  const convex = useConvex();
  const router = useRouter();
  const { isMobile, openMobile, setOpenMobile, toggleSidebar } = useSidebar();
  const updateTitle = useMutation(api.threads.updateTitle);
  const setPinned = useMutation(api.threads.setPinned);
  const setUnread = useMutation(api.threads.setUnread);
  const setSnoozedUntil = useMutation(api.threads.setSnoozedUntil);
  const setSettlement = useMutation(api.threads.setSettlement);
  const addToCrew = useMutation(api.pilots.addToCrew);
  const removeFromCrew = useMutation(api.pilots.removeFromCrew);
  const demotePilot = useMutation(api.pilots.demote);
  const [pilotDialog, setPilotDialog] = useState<PilotDialogTarget | null>(null);
  const [collapsedPilotIds, setCollapsedPilotIds] = useState<ReadonlySet<string>>(() => new Set());
  const [pendingDemotePilot, setPendingDemotePilot] = useState<WorkspaceThread | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [paletteQuery, setPaletteQuery] = useState("");
  const [settledVisibleCount, setSettledVisibleCount] = useState(SETTLED_INITIAL_COUNT);
  const [snoozedShelfExpanded, setSnoozedShelfExpanded] = useState(false);
  const [settledExpanded, setSettledExpanded] = useState(false);
  const [showJumpHints, setShowJumpHints] = useState(false);
  const [renamingThreadId, setRenamingThreadId] = useState<string | null>(null);
  const [renamingTitle, setRenamingTitle] = useState("");
  const [regeneratingThreadIds, setRegeneratingThreadIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [pendingDeleteThread, setPendingDeleteThread] = useState<WorkspaceThread | null>(null);
  const [deletingThreadId, setDeletingThreadId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [hoverCard] = useState(() => createHoverCardHandle<string>());
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [nowTimestamp, setNowTimestamp] = useState(() => Date.now());
  const snoozePresets = useMemo(
    () => resolveSnoozePresets(new Date(nowTimestamp)),
    [nowTimestamp],
  );

  const { isAuthenticated } = useConvexAuth();
  const settledPages = usePaginatedQuery(
    api.threads.listSettledForSidebar,
    isAuthenticated ? { settledBefore: sidebarSettledBefore } : "skip",
    { initialNumItems: SETTLED_INITIAL_COUNT },
  );
  const serverSearch = useDeferredValue((paletteOpen ? paletteQuery : searchQuery).trim());
  const searchResults = useQuery(api.threads.searchForSidebar, isAuthenticated && serverSearch ? { search: serverSearch } : "skip");
  const threads = useMemo(
    () => liveThreads && mergeThreadLists([liveThreads, settledPages.results, searchResults]),
    [liveThreads, searchResults, settledPages.results],
  );
  const moreSettled = !searchQuery.trim() && settledPages.status !== "Exhausted";

  const projectsById = useMemo(
    () => new Map((projects ?? []).map((project) => [project.projectId, project] as const)),
    [projects],
  );
  const orderedProjects = useMemo(() => {
    if (!projects) return undefined;
    const activityByProject = new Map<string, number>();
    for (const thread of threads ?? []) {
      activityByProject.set(
        thread.projectId,
        Math.max(activityByProject.get(thread.projectId) ?? 0, thread.updatedAt),
      );
    }
    return [...projects].sort((left, right) => {
      const rightActivity = activityByProject.get(right.projectId)
        ?? right.lastOpenedAt
        ?? right.updatedAt;
      const leftActivity = activityByProject.get(left.projectId)
        ?? left.lastOpenedAt
        ?? left.updatedAt;
      return rightActivity - leftActivity || left.repoFullName.localeCompare(right.repoFullName);
    });
  }, [projects, threads]);
  const pullsProjectId = activeProjectId ?? orderedProjects?.[0]?.projectId;
  const onPullsPage = useRouterState({ select: (state) => state.location.pathname.endsWith("/pulls") });
  const { pilots, crewByPilot, plainThreads } = useMemo(
    () => groupPilotThreads(threads ?? [], { search: searchQuery, now: nowTimestamp }),
    [nowTimestamp, searchQuery, threads],
  );
  const { pinned, active, snoozed, settled } = useMemo(
    () => partitionSidebarThreads(plainThreads, {
      search: searchQuery,
      now: nowTimestamp,
    }),
    [nowTimestamp, plainThreads, searchQuery],
  );
  const visibleSettled = useMemo(
    () => settledExpanded ? settled.slice(0, settledVisibleCount) : [],
    [settled, settledExpanded, settledVisibleCount],
  );
  const visibleSnoozed = useMemo(
    () => snoozedShelfExpanded ? snoozed : [],
    [snoozed, snoozedShelfExpanded],
  );
  const hiddenSettledCount = settledExpanded ? Math.max(0, settled.length - visibleSettled.length) : 0;
  const threadCount = pinned.length + active.length + snoozed.length + settled.length;
  const listState = sidebarListState(threads, projects, threadCount > 0 || moreSettled);
  const visibleThreads = useMemo(
    () => [...pinned, ...active, ...visibleSnoozed, ...visibleSettled],
    [active, pinned, visibleSettled, visibleSnoozed],
  );

  useEffect(() => {
    const interval = window.setInterval(
      () => setNowTimestamp(Date.now()),
      60_000,
    );
    return () => window.clearInterval(interval);
  }, []);

  useEffect(() => {
    const wakeAt = snoozed[0]?.snoozedUntil;
    if (!wakeAt) return;
    const timeout = window.setTimeout(
      () => setNowTimestamp(Date.now()),
      Math.min(Math.max(0, wakeAt - Date.now()) + 50, 2_147_483_647),
    );
    return () => window.clearTimeout(timeout);
  }, [snoozed]);

  const activateThread = useCallback((thread: WorkspaceThread) => {
    if (isMobile) setOpenMobile(false);
    navigate({
      to: "/project/$projectId/thread/$threadId",
      params: { projectId: thread.projectId, threadId: thread.threadId },
    });
  }, [isMobile, navigate, setOpenMobile]);

  const prefetchMobileThreads = useEffectEvent(() => {
    const pilotRows = pilots.flatMap((pilot) => [
      pilot,
      ...(collapsedPilotIds.has(pilot.threadId) || pilot.pilot?.archivedAt ? [] : crewByPilot.get(pilot.threadId) ?? []),
    ]);
    for (const thread of [...pilotRows, ...visibleThreads].slice(0, MOBILE_PREFETCH_THREADS)) {
      void prefetchThread(convex, thread.threadId);
    }
  });
  const threadsLoaded = threads !== undefined;
  useEffect(() => {
    if (isMobile && openMobile && threadsLoaded) prefetchMobileThreads();
  }, [isMobile, openMobile, threadsLoaded]);

  const keptUnreadThreadIdRef = useRef<string | undefined>(undefined);
  const activeThreadUnreadAt = threads?.find((thread) => thread.threadId === activeThreadId)?.unreadAt;

  useEffect(() => {
    keptUnreadThreadIdRef.current = undefined;
  }, [activeThreadId]);

  const [pageVisible, setPageVisible] = useState(() => typeof document === "undefined" || document.visibilityState === "visible");
  useEffect(() => {
    const updateVisibility = () => setPageVisible(document.visibilityState === "visible");
    document.addEventListener("visibilitychange", updateVisibility);
    return () => document.removeEventListener("visibilitychange", updateVisibility);
  }, []);

  useEffect(() => {
    if (!pageVisible || !activeThreadId || !activeThreadUnreadAt || keptUnreadThreadIdRef.current === activeThreadId) return;
    void setUnread({ threadId: activeThreadId, unread: false, seenUnreadAt: activeThreadUnreadAt }).catch((error) => {
      setActionError(error instanceof Error ? error.message : "Could not mark the thread read.");
    });
  }, [activeThreadId, activeThreadUnreadAt, pageVisible, setUnread]);

  const handleGlobalKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (event.metaKey || event.ctrlKey) setShowJumpHints(true);
    if (event.defaultPrevented) return;
    const target = event.target instanceof Element ? event.target : null;
    const shortcut = sidebarShortcut(event, {
      editable: Boolean(target?.closest("input, textarea, select") || (target instanceof HTMLElement && target.isContentEditable)),
      inDialog: Boolean(target?.closest("[data-slot='dialog-content']")),
    });
    if (!shortcut) return;
    if (shortcut.kind === "search") {
      event.preventDefault();
      setPaletteOpen(true);
    } else if (shortcut.kind === "new-thread") {
      event.preventDefault();
      openNewThread();
    } else if (shortcut.kind === "settings") {
      event.preventDefault();
      onOpenSettings();
    } else {
      const index = shortcut.kind === "jump"
        ? shortcut.index
        : steppedThreadIndex(
          visibleThreads.length,
          visibleThreads.findIndex((thread) => thread.threadId === activeThreadId),
          shortcut.delta,
        );
      const thread = index === undefined ? undefined : visibleThreads[index];
      if (!thread) return;
      event.preventDefault();
      if (shortcut.kind === "step" && thread.threadId === activeThreadId) return;
      activateThread(thread);
    }
  });

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      handleGlobalKeyDown(event);
    };
    const handleKeyUp = (event: KeyboardEvent) => {
      if (event.key === "Meta" || event.key === "Control") setShowJumpHints(false);
    };
    const handleBlur = () => setShowJumpHints(false);
    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("keyup", handleKeyUp);
    window.addEventListener("blur", handleBlur);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("keyup", handleKeyUp);
      window.removeEventListener("blur", handleBlur);
    };
  }, []);

  const openSearch = () => {
    setSearchOpen(true);
    window.requestAnimationFrame(() => {
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
    });
  };

  const closeSearch = () => {
    setSearchQuery("");
    setSearchOpen(false);
    setSettledVisibleCount(SETTLED_INITIAL_COUNT);
  };

  const openNewThread = (prompt?: string) => {
    const resolvedProjectId = resolveNewThreadProjectId(orderedProjects ?? [], { activeProjectId });
    if (!resolvedProjectId) return;
    if (isMobile) setOpenMobile(false);
    navigate({
      to: "/project/$projectId",
      params: { projectId: resolvedProjectId },
      ...(prompt ? { search: { prompt } } : {}),
    });
  };

  const runThreadAction = async (action: () => Promise<unknown>, failMessage: string) => {
    setActionError(null);
    try {
      await action();
    } catch (error) {
      setActionError(error instanceof Error ? error.message : failMessage);
    }
  };

  const leaveIfActive = (thread: WorkspaceThread) => {
    if (thread.threadId !== activeThreadId) return;
    const next = [...pinned, ...active].find((candidate) => candidate.threadId !== thread.threadId);
    if (next) {
      activateThread(next);
    } else {
      navigate({ to: "/project/$projectId", params: { projectId: thread.projectId } });
    }
  };

  const commitRename = (thread: WorkspaceThread) => {
    const title = renamingTitle.trim();
    setRenamingThreadId(null);
    if (!title || title === thread.title) return;
    return runThreadAction(
      () => updateTitle({ threadId: thread.threadId, title }),
      "Could not rename the thread.",
    );
  };

  const updateSettlement = (thread: WorkspaceThread, settledValue: boolean) => runThreadAction(async () => {
    await setSettlement({ threadId: thread.threadId, settled: settledValue });
    if (settledValue) leaveIfActive(thread);
  }, "Could not update the thread.");

  const updatePinned = (thread: WorkspaceThread, pinnedValue: boolean) => runThreadAction(
    () => setPinned({ threadId: thread.threadId, pinned: pinnedValue }),
    "Could not update the thread pin.",
  );

  const markUnread = (thread: WorkspaceThread) => {
    if (thread.threadId === activeThreadId) keptUnreadThreadIdRef.current = thread.threadId;
    return runThreadAction(
      () => setUnread({ threadId: thread.threadId, unread: true }),
      "Could not mark the thread unread.",
    );
  };

  const snoozeThread = (thread: WorkspaceThread, until: number) => runThreadAction(async () => {
    await setSnoozedUntil({ threadId: thread.threadId, snoozedUntil: until });
    leaveIfActive(thread);
  }, "Could not snooze the thread.");

  const wakeThread = (thread: WorkspaceThread) => runThreadAction(
    () => setSnoozedUntil({ threadId: thread.threadId, snoozedUntil: null }),
    "Could not wake the thread.",
  );

  const regenerateTitle = async (thread: WorkspaceThread) => {
    if (regeneratingThreadIds.has(thread.threadId)) return;
    setRegeneratingThreadIds((current) => new Set(current).add(thread.threadId));
    setActionError(null);
    try {
      await requestGeneratedThreadTitle({
        projectId: thread.projectId,
        threadId: thread.threadId,
        regenerate: true,
      });
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "Could not regenerate the title.");
    } finally {
      setRegeneratingThreadIds((current) => {
        const next = new Set(current);
        next.delete(thread.threadId);
        return next;
      });
    }
  };

  const confirmDeleteThread = async () => {
    if (!pendingDeleteThread) return;
    const thread = pendingDeleteThread;
    setDeletingThreadId(thread.threadId);
    setActionError(null);
    try {
      await deleteThreadWithCleanup(thread.projectId, thread.threadId);
      setPendingDeleteThread(null);
      if (thread.threadId === activeThreadId) {
        navigate({ to: "/project/$projectId", params: { projectId: thread.projectId } });
      }
      router.invalidate();
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "Could not delete the thread.");
    } finally {
      setDeletingThreadId(null);
    }
  };

  const togglePilot = (pilotThreadId: string) => setCollapsedPilotIds((current) => {
    const next = new Set(current);
    if (!next.delete(pilotThreadId)) next.add(pilotThreadId);
    return next;
  });

  const confirmDemotePilot = () => {
    const pilot = pendingDemotePilot;
    if (!pilot) return;
    setPendingDemotePilot(null);
    return runThreadAction(() => demotePilot({ threadId: pilot.threadId }), "Could not demote the Pilot.");
  };

  const renderThreadRow = (thread: WorkspaceThread, options: ThreadRowOptions) => (
    <ThreadRow
      key={thread.threadId}
      thread={thread}
      hoverCard={hoverCard}
      crew={options.crew}
      moveTargets={(threads ?? []).filter((pilot) =>
        pilot.pilot
        && pilot.projectId === thread.projectId
        && !pilot.pilot.archivedAt
        && pilot.threadId !== thread.pilotThreadId)}
      onPromote={options.crew ? undefined : () => setPilotDialog({
        kind: "promote",
        threadId: thread.threadId,
        projectId: thread.projectId,
        title: thread.title ?? "",
      })}
      onMoveToPilot={(pilotThreadId) => void runThreadAction(
        () => addToCrew({ pilotThreadId, threadId: thread.threadId }),
        "Could not add the thread to the crew.",
      )}
      onRemoveFromCrew={options.crew
        ? () => void runThreadAction(() => removeFromCrew({ threadId: thread.threadId }), "Could not remove the thread from the crew.")
        : undefined}
      project={projectsById.get(thread.projectId)}
      active={thread.threadId === activeThreadId}
      settled={options.settled}
      snoozed={options.snoozed}
      shortcut={options.shortcut}
      isRenaming={renamingThreadId === thread.threadId}
      isRegeneratingTitle={regeneratingThreadIds.has(thread.threadId)}
      snoozePresets={snoozePresets}
      renamingTitle={renamingThreadId === thread.threadId ? renamingTitle : ""}
      onRenamingTitleChange={setRenamingTitle}
      onActivate={() => activateThread(thread)}
      onPrefetch={() => {
        void prefetchThread(convex, thread.threadId);
        void router.preloadRoute({
          to: "/project/$projectId/thread/$threadId",
          params: { projectId: thread.projectId, threadId: thread.threadId },
        });
      }}
      onRename={() => {
        setRenamingThreadId(thread.threadId);
        setRenamingTitle(thread.title ?? "");
      }}
      onCancelRename={() => setRenamingThreadId(null)}
      onCommitRename={() => void commitRename(thread)}
      onPin={(pinnedValue) => void updatePinned(thread, pinnedValue)}
      onRegenerateTitle={() => void regenerateTitle(thread)}
      onMarkUnread={() => void markUnread(thread)}
      onSnooze={(until) => void snoozeThread(thread, until)}
      onWake={() => void wakeThread(thread)}
      onSettle={(settledValue) => void updateSettlement(thread, settledValue)}
      onDelete={() => setPendingDeleteThread(thread)}
    />
  );

  return (
    <>
      <Sidebar collapsible="icon" variant="inset">
        <SidebarHeader className="h-12 shrink-0 justify-center gap-0 px-3 py-0 group-data-[collapsible=icon]:px-0">
          <div className="flex min-w-0 items-center gap-1 group-data-[collapsible=icon]:justify-center">
            <button
              type="button"
              onClick={toggleSidebar}
              aria-label="Toggle sidebar"
              title="Toggle sidebar (⌘B)"
              className="inline-flex size-8 shrink-0 items-center justify-center rounded-[6px] transition hover:bg-sidebar-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-sidebar-ring/50"
            >
              <AutoprIcon className="size-6 text-sidebar-foreground" />
            </button>
            <span className="flex-1 group-data-[collapsible=icon]:hidden" />
            <button
              type="button"
              onClick={() => (searchOpen ? closeSearch() : openSearch())}
              aria-label="Search threads"
              aria-pressed={searchOpen}
              title="Filter threads"
              className={cn(sidebarIconButtonClassName, searchOpen && "bg-sidebar-accent text-sidebar-foreground", "group-data-[collapsible=icon]:hidden")}
            >
              <Search className="size-[18px]" aria-hidden="true" />
            </button>
            <button
              type="button"
              onClick={() => openNewThread()}
              disabled={!orderedProjects?.length}
              aria-label="New thread"
              title="New thread (⌘⇧O)"
              className={cn(sidebarIconButtonClassName, "group-data-[collapsible=icon]:hidden")}
            >
              <SquarePen className="size-[18px]" aria-hidden="true" />
            </button>
            <button
              type="button"
              onClick={toggleSidebar}
              aria-label="Collapse sidebar"
              title="Collapse sidebar (⌘B)"
              className={cn(sidebarIconButtonClassName, "hidden md:inline-flex group-data-[collapsible=icon]:hidden")}
            >
              <PanelLeft className="size-[18px]" aria-hidden="true" />
            </button>
          </div>
        </SidebarHeader>

        <SidebarContent className="min-h-0 overflow-hidden group-data-[collapsible=icon]:items-center">
          <div className="hidden flex-col items-center gap-2 py-3 group-data-[collapsible=icon]:flex">
            <button
              type="button"
              onClick={() => openNewThread()}
              disabled={!orderedProjects?.length}
              aria-label="New thread"
              title="New thread (⌘⇧O)"
              className={sidebarIconButtonClassName}
            >
              <SquarePen className="size-[18px]" aria-hidden="true" />
            </button>
            <SidebarPageLinks
              pages={sidebarPages}
              pullsProjectId={pullsProjectId}
              onPullsPage={onPullsPage}
              collapsed
              onOpenSettings={onOpenSettings}
            />
          </div>

          <div className="flex min-h-0 flex-1 flex-col group-data-[collapsible=icon]:hidden">
            <SidebarSearchField
              open={searchOpen}
              query={searchQuery}
              inputRef={searchInputRef}
              onQueryChange={(query) => {
                setSearchQuery(query);
                setSettledVisibleCount(SETTLED_INITIAL_COUNT);
              }}
              onClose={closeSearch}
              onCollapse={() => setSearchOpen(false)}
            />

            <SidebarPagesNav
              visible={preferences.sidebarPagesAtTop}
              className="shrink-0 px-2 pb-1 pt-1"
              pages={sidebarPages}
              pullsProjectId={pullsProjectId}
              onPullsPage={onPullsPage}
              onOpenSettings={onOpenSettings}
            />

            <div className="minimal-scrollbar min-h-0 flex-1 overflow-y-auto px-2 pb-3">
              {listState === "empty" || listState === "ready" ? (
                <SidebarPilotsSection
                  count={pilots.length}
                  onCreatePilot={() => setPilotDialog({ kind: "create", projectId: activeProjectId })}
                >
                  {pilots.map((pilot) => {
                    const visibleCrew = pilot.pilot?.archivedAt ? [] : crewByPilot.get(pilot.threadId) ?? [];
                    return (
                      <PilotRow
                        key={pilot.threadId}
                        pilot={pilot}
                        active={pilot.threadId === activeThreadId}
                        expanded={!collapsedPilotIds.has(pilot.threadId)}
                        crewCount={visibleCrew.length}
                        workingCount={visibleCrew.filter((thread) => activeRun(thread)).length}
                        isRenaming={renamingThreadId === pilot.threadId}
                        renamingTitle={renamingThreadId === pilot.threadId ? renamingTitle : ""}
                        onRenamingTitleChange={setRenamingTitle}
                        onCommitRename={() => void commitRename(pilot)}
                        onCancelRename={() => setRenamingThreadId(null)}
                        onToggle={() => togglePilot(pilot.threadId)}
                        onActivate={() => activateThread(pilot)}
                        onPrefetch={() => void prefetchThread(convex, pilot.threadId)}
                        onRename={() => {
                          setRenamingThreadId(pilot.threadId);
                          setRenamingTitle(pilot.title ?? "");
                        }}
                        onArchive={(archived) => void runThreadAction(
                          () => fetchJson(threadApi(pilot.projectId, pilot.threadId), {
                            method: "POST",
                            headers: { "content-type": "application/json" },
                            body: JSON.stringify({ action: "set_pilot_archived", archived }),
                            errorMessage: "Could not update the Pilot.",
                          }),
                          "Could not update the Pilot.",
                        )}
                        onDemote={() => setPendingDemotePilot(pilot)}
                        onDelete={() => setPendingDeleteThread(pilot)}
                      >
                        {visibleCrew.map((thread) => renderThreadRow(thread, { settled: false, snoozed: false, crew: true }))}
                      </PilotRow>
                    );
                  })}
                </SidebarPilotsSection>
              ) : null}

              <div className="flex h-10 items-center gap-1.5 px-2">
                <h2 className="min-w-0 flex-1 truncate text-[13px] font-medium text-sidebar-foreground">
                  Threads
                </h2>
                <button
                  type="button"
                  onClick={() => openNewThread()}
                  disabled={!orderedProjects?.length}
                  aria-label="New thread"
                  title="New thread (⌘⇧O)"
                  className={sectionActionClassName}
                >
                  <Plus className="size-3.5" aria-hidden="true" />
                </button>
              </div>

              {listState === "ready" ? (
                <SidebarThreadList
                  pinned={pinned}
                  active={active}
                  snoozed={snoozed}
                  settled={settled}
                  visibleSnoozed={visibleSnoozed}
                  visibleSettled={visibleSettled}
                  hiddenSettledCount={hiddenSettledCount}
                  moreSettled={moreSettled}
                  showJumpHints={showJumpHints}
                  nowTimestamp={nowTimestamp}
                  snoozedShelfExpanded={snoozedShelfExpanded}
                  settledExpanded={settledExpanded}
                  onToggleSnoozedShelf={() => setSnoozedShelfExpanded((expanded) => !expanded)}
                  onToggleSettled={() => setSettledExpanded((expanded) => !expanded)}
                  onShowMoreSettled={() => {
                    setSettledVisibleCount((count) => count + SETTLED_PAGE_COUNT);
                    if (moreSettled) settledPages.loadMore(SETTLED_PAGE_COUNT);
                  }}
                  renderThreadRow={renderThreadRow}
                />
              ) : (
                <SidebarThreadsPlaceholder
                  state={listState}
                  searchQuery={searchQuery}
                  onCreateProject={onCreateProject}
                  onStartThread={() => openNewThread()}
                />
              )}
            </div>
          </div>
        </SidebarContent>

        <SidebarFooter className="border-t border-sidebar-border/70 p-2">
          <SidebarMenu>
            <SidebarMenuItem>
              <div className="flex h-9 items-center gap-0.5 px-1 [&_:is(a,button)]:size-7 group-data-[collapsible=icon]:flex-col group-data-[collapsible=icon]:h-auto group-data-[collapsible=icon]:px-0">
                <WorkOSUserButton className="size-8 group-data-[collapsible=icon]:hidden" />
                <span className="flex-1 group-data-[collapsible=icon]:hidden" />
                {preferences.sidebarPagesAtTop ? null : (
                  <nav aria-label="Pages" className="flex items-center gap-0.5 group-data-[collapsible=icon]:hidden">
                    <SidebarPageLinks
                      pages={sidebarPages}
                      pullsProjectId={pullsProjectId}
                      onPullsPage={onPullsPage}
                      collapsed
                      onOpenSettings={onOpenSettings}
                    />
                  </nav>
                )}
                <button
                  type="button"
                  onClick={() => onOpenSettings()}
                  className={sidebarIconButtonClassName}
                  aria-label="Settings"
                  title="Settings (⌘,)"
                >
                  <Settings className="size-[18px]" aria-hidden="true" />
                </button>
                <ModeToggle className="size-8 text-sidebar-foreground/60 hover:bg-sidebar-accent hover:text-sidebar-foreground group-data-[collapsible=icon]:hidden" />
              </div>
            </SidebarMenuItem>
            <SidebarMenuItem className="hidden group-data-[collapsible=icon]:block">
              <div className="flex h-9 items-center justify-center">
                <ModeToggle className="size-8 text-sidebar-foreground/70 hover:bg-[color:var(--project-selected)] hover:text-sidebar-foreground" />
              </div>
            </SidebarMenuItem>
            <SidebarMenuItem className="hidden group-data-[collapsible=icon]:block">
              <div className="flex h-9 items-center justify-center">
                <WorkOSUserButton className="size-8" />
              </div>
            </SidebarMenuItem>
          </SidebarMenu>
        </SidebarFooter>
      </Sidebar>

      <ThreadHoverCard
        handle={hoverCard}
        disabled={isMobile}
        threads={threads ?? []}
        shortcutThreads={visibleThreads}
        repoNameOf={(projectId) => projectName(projectsById.get(projectId)?.repoFullName ?? "Project")}
      />
      <CommandPalette
        open={paletteOpen}
        onOpenChange={setPaletteOpen}
        onQueryChange={setPaletteQuery}
        canStartThread={Boolean(orderedProjects?.length)}
        threads={(threads ?? []).map((thread) => ({
          threadId: thread.threadId,
          title: thread.title,
          projectLabel: projectName(projectsById.get(thread.projectId)?.repoFullName ?? "Project"),
        }))}
        onOpenThread={(threadId) => {
          const thread = threads?.find((candidate) => candidate.threadId === threadId);
          if (thread) activateThread(thread);
        }}
        onNewThread={openNewThread}
        onOpenSettings={() => onOpenSettings()}
      />
      <DeleteThreadDialog
        thread={pendingDeleteThread}
        error={actionError}
        deleting={Boolean(deletingThreadId)}
        onOpenChange={(open) => {
          if (!open) {
            setPendingDeleteThread(null);
            setActionError(null);
          }
        }}
        onCancel={() => setPendingDeleteThread(null)}
        onConfirm={() => void confirmDeleteThread()}
      />
      <DemotePilotDialog
        pilot={pendingDemotePilot}
        onOpenChange={(open) => { if (!open) setPendingDemotePilot(null); }}
        onCancel={() => setPendingDemotePilot(null)}
        onConfirm={() => void confirmDemotePilot()}
      />
      <PilotDialog
        target={pilotDialog}
        projects={projects ?? []}
        onClose={() => setPilotDialog(null)}
        onDone={({ projectId, threadId }) => {
          setPilotDialog(null);
          if (isMobile) setOpenMobile(false);
          void navigate({ to: "/project/$projectId/thread/$threadId", params: { projectId, threadId } });
        }}
      />
      <SidebarActionError error={actionError} hidden={Boolean(pendingDeleteThread)} />
    </>
  );
}
