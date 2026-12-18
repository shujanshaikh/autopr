import { api } from "@autopr/backend/convex/_generated/api";
import { catalogModel } from "@autopr/backend/convex/lib/agentModels";
import type { GithubPullRequestSummary } from "@autopr/backend/convex/lib/gitStatus";
import { storedAgentProvider } from "@autopr/backend/convex/lib/projectSettings";
import type { ThreadListRow } from "@autopr/backend/convex/lib/threadListRow";
import { formatRelativeTime } from "@autopr/shared/relative-time";
import { HoverCard, HoverCardContent, type HoverCardHandle } from "@autopr/ui/components/hover-card";
import { Link } from "@tanstack/react-router";
import { useQuery } from "convex/react";
import { Folder } from "lucide-react";
import { useRef } from "react";

import { UserAvatar } from "#/components/auth/user-avatar";
import { AnthropicLogo } from "#/components/icons/anthropic-logo";
import { BoatLogo } from "#/components/icons/boat-logo";
import { OpenAILogo } from "#/components/icons/openai-logo";
import { PullRequestStatus } from "#/components/pull-request/pull-request-status";
import { useHarnessStatus } from "#/lib/model-providers";
import { useProjectPullRequest } from "#/lib/project-pull-requests";
import { pullRequestState } from "#/lib/pull-request-review";

const SWITCH_DELAY_MS = 150;

function ThreadPullRequest({
  projectId,
  number,
  known,
  onOpen,
}: {
  projectId: string;
  number: number;
  known: Pick<GithubPullRequestSummary, "title" | "state" | "draft"> | undefined;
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
        <PullRequestStatus state={detail ? pullRequestState(detail) : known?.state === "open" && known.draft ? "draft" : known?.state ?? "unknown"} />
        <span className="shrink-0 tabular-nums text-muted-foreground">#{number}</span>
        <span className="fade-truncate min-w-0 flex-1 font-medium">{detail?.title ?? known?.title}</span>
        {detail ? (
          <>
            <span className="shrink-0 tabular-nums">
              <span className="text-[color:var(--diff-added)]">+{detail.additions.toLocaleString()}</span>{" "}
              <span className="text-[color:var(--diff-deleted)]">-{detail.deletions.toLocaleString()}</span>
            </span>
            <img src={detail.author.avatarUrl} alt="" title={detail.author.login} className="size-5 shrink-0 rounded-full bg-muted object-cover" />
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
  const { data: status } = useHarnessStatus(true);
  const provider = storedAgentProvider(thread.agentProvider);
  const modelId = details?.agentModel;
  const ModelLogo = provider === "anthropic" ? AnthropicLogo : OpenAILogo;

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
        {provider && modelId ? (
          <span className="inline-flex min-w-0 items-center gap-1.5">
            <ModelLogo className="size-3.5 shrink-0" />
            <span className="truncate">{catalogModel(status?.catalog ?? undefined, provider, modelId)?.label ?? modelId}</span>
          </span>
        ) : null}
      </div>
      {thread.pullRequest ? (
        <ThreadPullRequest
          projectId={thread.projectId}
          number={thread.pullRequest.number}
          known={details?.gitStatus?.pullRequest ?? details?.pullRequest?.imported}
          onOpen={onOpenPullRequest}
        />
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
  const switchTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined);

  return (
    <HoverCard
      handle={handle}
      onOpenChange={(open, details) => {
        const row = details.trigger;
        const hovered = details.reason === "trigger-hover";
        if (!open && hovered && switchTimerRef.current) {
          details.cancel();
          return;
        }
        clearTimeout(switchTimerRef.current);
        switchTimerRef.current = undefined;
        if (!open || !row) return;
        if (disabled || row.querySelector("[data-popup-open], input")) {
          details.cancel();
          handle.close();
        } else if (hovered && handle.isOpen) {
          details.cancel();
          switchTimerRef.current = setTimeout(() => {
            switchTimerRef.current = undefined;
            if (row.matches(":hover")) handle.open(row.id);
            else if (!document.querySelector("[data-slot^='hover-card']:hover")) handle.close();
          }, SWITCH_DELAY_MS);
        }
      }}
    >
      {({ payload: threadId }) => {
        const thread = threads.find((candidate) => candidate.threadId === threadId);
        if (!thread) return null;
        const index = shortcutThreads.findIndex((candidate) => candidate.threadId === threadId);
        return (
          <HoverCardContent>
            <ThreadSummary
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
