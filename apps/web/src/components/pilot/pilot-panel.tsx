import { activeRun } from "@autopr/shared/thread-run";
import { api } from "@autopr/backend/convex/_generated/api";
import { autopilotStatus } from "@autopr/backend/convex/lib/autopilot";
import { MAX_PILOT_AUTOMATIC_TURNS, PILOT_DIGEST_FILE, digestNeedsYou } from "@autopr/shared/pilot";
import { pilotDriveId } from "@autopr/shared/drive";
import { formatRelativeTime } from "@autopr/shared/relative-time";
import { isThreadSettled } from "@autopr/shared/thread-settled";
import { cn } from "@autopr/ui/lib/utils";
import { useQuery as useTanstackQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { useAction, useMutation, useQuery } from "convex/react";
import { CircleAlert, Folder, GitPullRequest, X } from "@autopr/ui/components/icons";
import type { ReactNode } from "react";

import { MessageResponse } from "#/components/ai-elements/message";
import { PilotFace } from "#/components/pilot/pilot-face";
import type { WorkspaceThread } from "#/components/workspace-sidebar";

export type PilotView = "chat" | "overview" | "digest";

const VIEWS: ReadonlyArray<{ id: PilotView; label: string }> = [
  { id: "chat", label: "Chat" },
  { id: "overview", label: "Overview" },
  { id: "digest", label: "Digest" },
];

const TAB = "inline-flex h-8 items-center gap-1.5 rounded-[8px] px-3 text-[13px] font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/45";
const TAB_ON = "bg-[color:var(--project-panel-soft)] text-foreground";
const TAB_OFF = "text-muted-foreground hover:text-foreground";

export function PilotViewTabs({
  view,
  needsYou,
  diffOpen,
  onViewChange,
  onDiffOpenChange,
}: {
  view: PilotView;
  needsYou: number;
  diffOpen: boolean;
  onViewChange: (view: PilotView) => void;
  onDiffOpenChange: (open: boolean) => void;
}) {
  const showingDiff = view === "chat" && diffOpen;
  return (
    <nav
      aria-label="Pilot view"
      className="flex h-11 shrink-0 items-center gap-1 border-b border-[color:var(--project-strong-line)] bg-[color:var(--project-panel)] px-3"
    >
      {VIEWS.map(({ id, label }) => (
        <button
          key={id}
          type="button"
          aria-pressed={view === id}
          onClick={() => {
            onViewChange(id);
            if (id === "chat" && !window.matchMedia("(min-width: 1024px)").matches) onDiffOpenChange(false);
          }}
          className={cn(
            TAB,
            view !== id ? TAB_OFF : id === "chat" && showingDiff ? `${TAB_OFF} lg:bg-[color:var(--project-panel-soft)] lg:text-foreground` : TAB_ON,
            id !== "chat" && "order-1",
          )}
        >
          {label}
          {id === "overview" && needsYou > 0 ? (
            <span className="rounded-full bg-amber-500/15 px-1.5 text-[11px] font-semibold tabular-nums text-amber-700 dark:text-amber-300">
              {needsYou}
            </span>
          ) : null}
        </button>
      ))}
      <button
        type="button"
        aria-pressed={showingDiff}
        onClick={() => {
          onViewChange("chat");
          onDiffOpenChange(true);
        }}
        className={cn(TAB, "lg:hidden", showingDiff ? TAB_ON : TAB_OFF)}
      >
        Diff
      </button>
    </nav>
  );
}

export function usePilotDigest(pilotThreadId: string, enabled: boolean) {
  const drive = pilotDriveId(pilotThreadId);
  const files = useQuery(api.drive.files, enabled ? { drive } : "skip");
  const readText = useAction(api.drive.readText);
  const digestFile = files?.find((file) => file.path === PILOT_DIGEST_FILE);
  const text = useTanstackQuery({
    queryKey: ["pilot-digest", pilotThreadId, digestFile?.updatedAt],
    queryFn: async () => (await readText({ drive, path: PILOT_DIGEST_FILE })).text,
    enabled: Boolean(digestFile),
    staleTime: Number.POSITIVE_INFINITY,
  });
  return {
    loading: enabled && (files === undefined || (Boolean(digestFile) && text.isPending)),
    failed: text.isError,
    markdown: digestFile ? text.data : undefined,
    updatedAt: digestFile?.updatedAt,
    fileCount: files?.length ?? 0,
  };
}

export type PilotDigestState = ReturnType<typeof usePilotDigest>;

function PanelSection({ title, aside, children }: { title: string; aside?: ReactNode; children: ReactNode }) {
  return (
    <section className="space-y-2.5">
      <div className="flex items-baseline gap-2">
        <h2 className="text-[13px] font-medium text-foreground">{title}</h2>
        {aside ? <span className="text-[12px] text-muted-foreground">{aside}</span> : null}
      </div>
      {children}
    </section>
  );
}

const PR_SIGNAL_LABELS = { ready: "ready", failing: "failing", checks: "checks running" } as const;
const PR_TONES = {
  neutral: "text-muted-foreground hover:text-foreground",
  success: "text-[color:var(--framer-success)]",
  warning: "text-amber-600 dark:text-amber-400",
  danger: "text-destructive",
} as const;

const crewStatusLabels = {
  working: "Working",
  failed: "Failed",
  needs_you: "Needs you",
  waiting: "Waiting",
  idle: "Idle",
} as const;

type CrewPullRequest = { number: number; url: string; state: NonNullable<NonNullable<WorkspaceThread["pullRequest"]>["imported"]>["state"] | undefined };
type CrewObservedStatus = ReturnType<typeof autopilotStatus>;
type CrewPullRequestSignal = WorkspaceThread["pullRequestSignal"];

function crewPullRequestTone(observed: CrewObservedStatus | undefined, signal: CrewPullRequestSignal) {
  if (observed) return PR_TONES[observed.tone];
  if (signal === "failing") return PR_TONES.danger;
  return signal === "ready" ? PR_TONES.success : PR_TONES.neutral;
}

function crewPullRequestLabel(pullRequest: CrewPullRequest, observed: CrewObservedStatus | undefined, signal: CrewPullRequestSignal) {
  if (pullRequest.state && pullRequest.state !== "open") return pullRequest.state;
  if (observed) return observed.label;
  return signal ? PR_SIGNAL_LABELS[signal] : null;
}

function crewActivityTone(activity: WorkspaceThread["activity"]) {
  if (activity === "failed") return "text-destructive";
  return activity === "working" ? "text-foreground" : "text-muted-foreground";
}

function CrewPullRequestLink({
  pullRequest,
  observed,
  signal,
}: {
  pullRequest: CrewPullRequest;
  observed: CrewObservedStatus | undefined;
  signal: CrewPullRequestSignal;
}) {
  const label = crewPullRequestLabel(pullRequest, observed, signal);
  return (
    <a
      href={pullRequest.url}
      target="_blank"
      rel="noreferrer"
      className={cn(
        "inline-flex shrink-0 items-center gap-1 text-[12px] tabular-nums hover:underline",
        crewPullRequestTone(observed, signal),
      )}
    >
      <GitPullRequest className="size-3.5" aria-hidden="true" />
      #{pullRequest.number}
      {label === null ? null : <span>{label}</span>}
    </a>
  );
}

function CrewRow({ thread, onRemove }: { thread: WorkspaceThread; onRemove: () => void }) {
  const archived = isThreadSettled(thread);
  const { activity, pullRequestSignal: signal } = thread;
  const pullRequest = thread.pullRequest
    ? { number: thread.pullRequest.number, url: thread.pullRequest.url, state: thread.pullRequest.imported?.state }
    : undefined;
  const observed = thread.autopilot?.enabled ? autopilotStatus(thread.autopilot) : undefined;
  return (
    <li className="group/crew flex min-h-11 items-center gap-3 border-b border-border/60 px-3 py-2 last:border-b-0">
      <div className="min-w-0 flex-1 sm:flex sm:items-center sm:gap-3">
        <div className="min-w-0 sm:flex-1">
          <Link
            to="/project/$projectId/thread/$threadId"
            params={{ projectId: thread.projectId, threadId: thread.threadId }}
            className={cn("block truncate text-[13px] font-medium hover:underline", archived ? "text-muted-foreground" : "text-foreground")}
          >
            {thread.title}
          </Link>
          <p className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground">{thread.featureBranch ?? "no branch"}</p>
        </div>
        <div className="mt-1 flex items-center gap-3 sm:mt-0 sm:shrink-0">
          {pullRequest ? <CrewPullRequestLink pullRequest={pullRequest} observed={observed} signal={signal} /> : null}
          <span className={cn("shrink-0 text-[12px] sm:w-16 sm:text-right", crewActivityTone(activity))}>
            {archived ? "Settled" : crewStatusLabels[activity]}
          </span>
          <span className="hidden w-14 shrink-0 text-right text-[11px] tabular-nums text-muted-foreground sm:inline">{formatRelativeTime(thread.updatedAt)}</span>
        </div>
      </div>
      <button
        type="button"
        aria-label={`Remove ${thread.title} from crew`}
        title="Remove from crew"
        onClick={onRemove}
        className="inline-flex size-6 shrink-0 items-center justify-center rounded-[5px] text-muted-foreground outline-none transition hover:bg-muted hover:text-foreground focus-visible:opacity-100 max-sm:-mr-1.5 max-sm:size-9 pointer-coarse:opacity-100 focus-visible:ring-2 focus-visible:ring-ring/45 group-hover/crew:opacity-100 sm:opacity-0"
      >
        <X className="size-3.5" aria-hidden="true" />
      </button>
    </li>
  );
}

function crewSummary(crewCount: number, working: number) {
  const crewText = crewCount === 0 ? "no crew yet" : `${crewCount} crew ${crewCount === 1 ? "thread" : "threads"}`;
  return { crewText, workingText: working > 0 ? ` · ${working} working` : "" };
}

function PilotStateNotice({ archived, paused }: { archived: boolean; paused: boolean }) {
  if (archived) {
    return (
      <p className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-[12.5px] text-muted-foreground">
        This Pilot is archived, so crew reports do not wake it. Send it a message or unarchive it to resume.
      </p>
    );
  }
  if (!paused) return null;
  return (
    <p className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/[0.07] px-3 py-2 text-[12.5px] text-foreground/85">
      <CircleAlert className="mt-0.5 size-3.5 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden="true" />
      Paused after {MAX_PILOT_AUTOMATIC_TURNS} turns without you. Send the Pilot a message to let it continue.
    </p>
  );
}

function digestStatusText(digest: PilotDigestState, idleText: string) {
  if (digest.loading) return "Loading the digest…";
  return digest.failed ? "Could not load the digest." : idleText;
}

function NeedsYouSection({
  items,
  total,
  digest,
  onViewChange,
}: {
  items: ReadonlyArray<string>;
  total: number;
  digest: PilotDigestState;
  onViewChange: (view: PilotView) => void;
}) {
  return (
    <PanelSection title="Needs you" aside={total > 0 ? `${total}` : undefined}>
      {items.length > 0 ? (
        <ul className="overflow-hidden rounded-lg border border-amber-500/30 bg-amber-500/[0.06]">
          {items.map((item, index) => (
            <li key={`${index}-${item}`} className="border-b border-amber-500/20 px-3 py-2 last:border-b-0">
              <MessageResponse className="!text-[13px]">{item}</MessageResponse>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-[13px] text-muted-foreground">{digestStatusText(digest, "Nothing needs you right now.")}</p>
      )}
      {items.length > 0 ? (
        <p className="text-[12px] text-muted-foreground">
          {total > items.length ? `And ${total - items.length} more in the digest. ` : null}
          Answer in the Pilot's chat.{" "}
          <button type="button" onClick={() => onViewChange("digest")} className="font-medium text-foreground/80 underline-offset-2 hover:underline">
            Open the full digest
          </button>
        </p>
      ) : null}
    </PanelSection>
  );
}

export function PilotOverview({
  pilot,
  crew,
  digest,
  onViewChange,
}: {
  pilot: { threadId: string; title: string; pilot?: { face: string; archivedAt?: number; needsYou?: number; automaticTurns: number } };
  crew: ReadonlyArray<WorkspaceThread>;
  digest: PilotDigestState;
  onViewChange: (view: PilotView) => void;
}) {
  const navigate = useNavigate();
  const removeFromCrew = useMutation(api.pilots.removeFromCrew);
  const needsYou = digest.markdown ? digestNeedsYou(digest.markdown) : [];
  const needsYouTotal = Math.max(needsYou.length, pilot.pilot?.needsYou ?? 0);
  const state = pilot.pilot;
  const paused = (state?.automaticTurns ?? 0) >= MAX_PILOT_AUTOMATIC_TURNS;
  const working = crew.filter((thread) => activeRun(thread)).length;
  const { crewText, workingText } = crewSummary(crew.length, working);

  return (
    <div className="minimal-scrollbar min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto w-full max-w-[720px] space-y-7 px-4 py-5 sm:px-8 sm:py-7">
        <header className="flex items-center gap-3">
          <PilotFace face={state?.face} className="size-10 rounded-[11px]" />
          <div className="min-w-0 flex-1">
            <h1 className="truncate text-[17px] font-semibold tracking-[-0.01em] text-foreground">{pilot.title}</h1>
            <p className="truncate text-[12.5px] text-muted-foreground">
              Pilot · {crewText}
              {workingText}
            </p>
          </div>
          <button
            type="button"
            onClick={() => void navigate({
              to: ".",
              search: (prev) => ({ ...prev, settings: "drive", drive: pilotDriveId(pilot.threadId) }),
              replace: true,
            })}
            className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md border border-border/80 px-3 text-[12px] font-medium text-foreground/85 outline-none transition-colors hover:bg-foreground/[0.05] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
          >
            <Folder className="size-3.5" aria-hidden="true" />
            Drive
            {digest.fileCount > 0 ? <span className="tabular-nums text-muted-foreground">{digest.fileCount}</span> : null}
          </button>
        </header>

        <PilotStateNotice archived={Boolean(state?.archivedAt)} paused={paused} />

        <NeedsYouSection items={needsYou} total={needsYouTotal} digest={digest} onViewChange={onViewChange} />

        <PanelSection title="Crew" aside={crew.length > 0 ? `${crew.length}` : undefined}>
          {crew.length > 0 ? (
            <ul className="overflow-hidden rounded-lg border border-border">
              {crew.map((thread) => (
                <CrewRow key={thread.threadId} thread={thread} onRemove={() => void removeFromCrew({ threadId: thread.threadId })} />
              ))}
            </ul>
          ) : (
            <p className="text-[13px] leading-relaxed text-muted-foreground">
              No crew yet. Tell the Pilot its purpose in chat and it starts threads for the work, or add an existing thread from
              its menu in the sidebar.
            </p>
          )}
        </PanelSection>
      </div>
    </div>
  );
}

export function PilotDigest({ digest }: { digest: PilotDigestState }) {
  return (
    <div className="minimal-scrollbar min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto w-full max-w-[720px] px-4 py-5 sm:px-8 sm:py-7">
        {digest.markdown?.trim() ? (
          <>
            {digest.updatedAt ? (
              <p className="mb-4 text-[12px] text-muted-foreground">Updated {formatRelativeTime(digest.updatedAt, { suffix: true })}</p>
            ) : null}
            <MessageResponse>{digest.markdown}</MessageResponse>
          </>
        ) : (
          <p className="text-[13px] leading-relaxed text-muted-foreground">
            {digest.loading
              ? "Loading the digest…"
              : digest.failed
                ? "Could not load the digest."
                : "No digest yet. The Pilot writes DIGEST.md in its Drive when crew state changes: what needs you, what's new, and what's in progress."}
          </p>
        )}
      </div>
    </div>
  );
}
