import { api } from "@autopr/backend/convex/_generated/api";
import { catalogModel, PROVIDER_LABELS } from "@autopr/backend/convex/lib/agentModels";
import { storedAgentProvider, type AgentProvider } from "@autopr/backend/convex/lib/projectSettings";
import type { ThreadListRow } from "@autopr/backend/convex/lib/threadListRow";
import { formatRelativeTime } from "@autopr/shared/relative-time";
import { HoverCard, HoverCardContent, type HoverCardHandle } from "@autopr/ui/components/hover-card";
import { Link } from "@tanstack/react-router";
import { useQuery } from "convex/react";
import { Folder } from "lucide-react";
import { useEffect, useRef, type ComponentProps } from "react";

import { UserAvatar } from "#/components/auth/user-avatar";
import { AnthropicLogo } from "#/components/icons/anthropic-logo";
import { BoatLogo } from "#/components/icons/boat-logo";
import { OpenAILogo } from "#/components/icons/openai-logo";
import { PullRequestStatus } from "#/components/pull-request/pull-request-status";
import { useHarnessStatus } from "#/lib/model-providers";
import { useProjectPullRequest } from "#/lib/project-pull-requests";
import { pullRequestState } from "#/lib/pull-request-review";

const SWITCH_DELAY_MS = 150;

type PullRequestPreview = {
  title?: string;
  state: ComponentProps<typeof PullRequestStatus>["state"];
};

function ThreadModel({ provider, modelId }: { provider: AgentProvider; modelId: string | undefined }) {
  const { data: status } = useHarnessStatus(true);
  const Logo = provider === "anthropic" ? AnthropicLogo : OpenAILogo;
  const label = modelId ? catalogModel(status?.catalog ?? undefined, provider, modelId)?.label ?? modelId : PROVIDER_LABELS[provider];
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5">
      <Logo className="size-3.5 shrink-0" />
      <span className="truncate">{label}</span>
    </span>
  );
}

function ThreadPullRequest({
  projectId,
  number,
  known,
  onOpen,
}: {
  projectId: string;
  number: number;
  known: PullRequestPreview;
  onOpen: () => void;
}) {
  const detail = useProjectPullRequest(projectId, number).data?.pullRequest;
  return (
    <div className="mt-3.5">
      <p className="text-[12px] text-muted-foreground">Pull request</p>
      <Link
        to="/project/$projectId/pulls"
        params={{ projectId }}
        search={{ number }}
        onClick={onOpen}
        className="-mx-2 mt-1 flex h-8 items-center gap-2.5 rounded-md px-2 text-[13px] outline-none transition-colors hover:bg-foreground/[0.05] focus-visible:ring-1 focus-visible:ring-ring/50"
      >
        <PullRequestStatus state={detail ? pullRequestState(detail) : known.state} />
        <span className="shrink-0 tabular-nums text-muted-foreground">#{number}</span>
        <span className="fade-truncate min-w-0 flex-1 font-medium">{detail?.title ?? known.title ?? "Open pull request"}</span>
        {detail ? (
          <>
            <span className="shrink-0 tabular-nums">
              <span className="text-emerald-600 dark:text-emerald-400">+{detail.additions.toLocaleString()}</span>{" "}
              <span className="text-destructive">-{detail.deletions.toLocaleString()}</span>
            </span>
            {detail.author.avatarUrl ? (
              <img
                src={detail.author.avatarUrl}
                alt={detail.author.login}
                title={detail.author.login}
                className="size-5 shrink-0 rounded-full bg-muted object-cover"
              />
            ) : null}
          </>
        ) : null}
      </Link>
    </div>
  );
}

function ThreadSummary({
  thread,
  repoName,
  shortcut,
  onOpenPullRequest,
}: {
  thread: ThreadListRow;
  repoName: string;
  shortcut: string | undefined;
  onOpenPullRequest: () => void;
}) {
  const details = useQuery(api.threads.get, { threadId: thread.threadId });
  const provider = storedAgentProvider(details?.agentProvider ?? thread.agentProvider);
  const checked = details?.gitStatus?.pullRequest;
  const number = thread.pullRequest?.number ?? checked?.number;
  const imported = details?.pullRequest?.imported ?? thread.pullRequest?.imported;
  const source = checked?.number === number ? checked : imported;
  const known: PullRequestPreview = {
    title: source && "title" in source ? source.title : undefined,
    state: source?.state === "open" && source.draft ? "draft" : source?.state ?? "unknown",
  };

  return (
    <>
      <div className="flex min-w-0 items-center gap-2 text-[13px] text-muted-foreground">
        <UserAvatar className="size-5" />
        <span className="min-w-0 flex-1 truncate">
          {thread.featureBranch ?? `Updated ${formatRelativeTime(thread.updatedAt, { suffix: true })}`}
        </span>
        {shortcut ? (
          <kbd className="shrink-0 rounded-[5px] bg-foreground/[0.08] px-1.5 py-0.5 font-sans text-[12px] tabular-nums">{shortcut}</kbd>
        ) : null}
      </div>
      <p className="mt-2 line-clamp-2 text-[14px] font-medium leading-snug [overflow-wrap:anywhere]">{thread.title}</p>
      <div className="mt-1.5 flex min-w-0 items-center gap-3.5 text-[13px] text-muted-foreground">
        <span className="inline-flex min-w-0 items-center gap-1.5">
          <Folder className="size-3.5 shrink-0" strokeWidth={1.5} aria-hidden="true" />
          <span className="truncate">{repoName}</span>
        </span>
        <span className="inline-flex shrink-0 items-center gap-1.5">
          <BoatLogo className="size-3" />
          Boat
        </span>
        {provider ? <ThreadModel provider={provider} modelId={details?.agentModel} /> : null}
      </div>
      {number !== undefined ? (
        <ThreadPullRequest projectId={thread.projectId} number={number} known={known} onOpen={onOpenPullRequest} />
      ) : null}
    </>
  );
}

export function ThreadHoverCard({
  handle,
  disabled,
  threads,
  shortcutThreads,
  repoNameOf,
}: {
  handle: HoverCardHandle<string>;
  disabled: boolean;
  threads: readonly ThreadListRow[];
  shortcutThreads: readonly ThreadListRow[];
  repoNameOf: (projectId: string) => string;
}) {
  const popupRef = useRef<HTMLDivElement>(null);
  const switchTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(switchTimerRef.current), []);

  const switchUnlessPassingThrough = (row: Element) => {
    switchTimerRef.current = setTimeout(() => {
      switchTimerRef.current = undefined;
      if (row.matches(":hover")) handle.open(row.id);
      else if (!popupRef.current?.matches(":hover") && !document.querySelector("[data-slot='hover-card-trigger']:hover")) handle.close();
    }, SWITCH_DELAY_MS);
  };

  return (
    <HoverCard
      handle={handle}
      onOpenChange={(open, details) => {
        if (!open && details.reason === "trigger-hover" && switchTimerRef.current !== undefined) {
          details.cancel();
          return;
        }
        clearTimeout(switchTimerRef.current);
        switchTimerRef.current = undefined;
        if (!open) return;
        const row = details.trigger;
        if (disabled || row?.querySelector("[data-popup-open], input")) {
          details.cancel();
          if (handle.isOpen) handle.close();
        } else if (row && handle.isOpen && details.reason === "trigger-hover") {
          details.cancel();
          switchUnlessPassingThrough(row);
        }
      }}
    >
      {({ payload: threadId }) => {
        const thread = threads.find((candidate) => candidate.threadId === threadId);
        if (!thread) return null;
        const index = shortcutThreads.findIndex((candidate) => candidate.threadId === threadId);
        return (
          <HoverCardContent ref={popupRef} side="right" align="start" sideOffset={10} className="w-[27rem] max-w-(--available-width) rounded-[var(--radius-xl)] px-4 py-3.5">
            <ThreadSummary
              key={thread.threadId}
              thread={thread}
              repoName={repoNameOf(thread.projectId)}
              shortcut={index >= 0 && index < 9 ? `⌘${index + 1}` : undefined}
              onOpenPullRequest={() => handle.close()}
            />
          </HoverCardContent>
        );
      }}
    </HoverCard>
  );
}
