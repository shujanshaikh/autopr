import { api } from "@autopr/backend/convex/_generated/api";
import { isSubagentTool } from "@autopr/shared/agent-contract";
import { subagentLabel, type SubagentReportEntry, type SubagentStatus } from "@autopr/shared/subagent";
import { cn } from "@autopr/ui/lib/utils";
import { useQuery } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { ChevronDown, ChevronRight, GitPullRequest, Network, X } from "lucide-react";
import { type ReactNode, useState } from "react";

export type ThreadSubagent = FunctionReturnType<typeof api.subagents.list>[number];

export type ThreadSubagentLink = { threadId: string; path: string; title: string };

export type OpenSubagent = (link: ThreadSubagentLink) => void;

const STATUS: Record<SubagentStatus, { label: string; dot: string; text: string }> = {
  draft: { label: "Draft", dot: "border border-muted-foreground/60 bg-transparent", text: "text-muted-foreground/70" },
  working: { label: "Working", dot: "animate-pulse bg-foreground/80", text: "text-foreground/85" },
  waiting: { label: "Waiting", dot: "bg-foreground/45", text: "text-muted-foreground" },
  idle: { label: "Idle", dot: "bg-muted-foreground/45", text: "text-muted-foreground/70" },
  done: { label: "Done", dot: "bg-emerald-500", text: "text-muted-foreground/70" },
  failed: { label: "Failed", dot: "bg-destructive", text: "text-destructive" },
};

export function subagentStatusLabel(status: SubagentStatus) {
  return STATUS[status].label;
}

export function SubagentStatusDot({ status, className }: { status: SubagentStatus; className?: string }) {
  return <span className={cn("inline-block size-1.5 shrink-0 rounded-full", STATUS[status].dot, className)} aria-hidden="true" />;
}

export function useThreadSubagents(threadId: string, enabled = true) {
  return useQuery(api.subagents.list, enabled ? { threadId } : "skip");
}

export function findSubagent(subagents: ReadonlyArray<ThreadSubagent> | undefined, ref: string) {
  const path = ref.replace(/^subagent\s+/i, "").trim();
  const prefix = subagents?.[0]?.path.split(".").slice(0, -1).join(".");
  return subagents?.find((subagent) => subagent.path === path || (prefix && subagent.path === `${prefix}.${path}`));
}

export function subagentRefOf(slug: string, input: unknown, output: unknown) {
  if (!isSubagentTool(slug) || slug === "subagent_list") return undefined;
  const ref = typeof input === "object" && input !== null && "subagent" in input ? input.subagent : undefined;
  if (typeof ref === "string" && ref.trim()) return ref;
  const drafted = typeof output === "string" ? /Subagent (\d+(?:\.\d+)*)/.exec(output) : null;
  return drafted?.[1];
}

export function subagentLink(subagent: Pick<ThreadSubagent, "threadId" | "path" | "title">): ThreadSubagentLink {
  return { threadId: subagent.threadId, path: subagent.path, title: subagent.title };
}

function SubagentRow({ subagent, onOpen }: { subagent: ThreadSubagent; onOpen?: OpenSubagent | undefined }) {
  const status = STATUS[subagent.status];
  const content = (
    <>
      <SubagentStatusDot status={subagent.status} />
      <span className="shrink-0 tabular-nums text-muted-foreground/70">{subagent.path}</span>
      <span className={cn("min-w-0 flex-1 truncate", subagent.status === "working" ? "text-foreground/90" : "text-muted-foreground/80")}>
        {subagent.title}
      </span>
      {subagent.pullRequest ? (
        <span className="inline-flex shrink-0 items-center gap-0.5 tabular-nums text-muted-foreground/60">
          <GitPullRequest className="size-3" aria-hidden="true" />
          {subagent.pullRequest.number}
        </span>
      ) : null}
      <span className={cn("shrink-0 text-[10.5px]", status.text)}>{status.label}</span>
    </>
  );
  return onOpen ? (
    <button
      type="button"
      title={`Open ${subagentLabel(subagent.path)}`}
      className="-mx-1.5 flex min-h-7 w-[calc(100%+0.75rem)] items-center gap-2 rounded-[var(--radius-md)] px-1.5 text-left transition-colors hover:bg-muted/45 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/45"
      onClick={() => onOpen(subagentLink(subagent))}
    >
      {content}
    </button>
  ) : (
    <div className="flex min-h-7 items-center gap-2">{content}</div>
  );
}

export function ThreadSubagentsPanel({ subagents, onOpen }: { subagents: ReadonlyArray<ThreadSubagent>; onOpen?: OpenSubagent | undefined }) {
  const [expandedOverride, setExpandedOverride] = useState<boolean>();
  const [dismissed, setDismissed] = useState(false);
  const working = subagents.filter((subagent) => subagent.status === "working" || subagent.status === "waiting").length;
  const done = subagents.filter((subagent) => subagent.status === "done").length;
  const failed = subagents.filter((subagent) => subagent.status === "failed").length;
  const drafts = subagents.filter((subagent) => subagent.status === "draft").length;
  const expanded = expandedOverride ?? working > 0;
  const current = subagents.find((subagent) => subagent.status === "working") ?? subagents.at(-1);
  const summary = [
    working > 0 ? `${working} working` : undefined,
    done > 0 ? `${done} done` : undefined,
    failed > 0 ? `${failed} failed` : undefined,
    drafts > 0 ? `${drafts} ${drafts === 1 ? "draft" : "drafts"}` : undefined,
  ].filter(Boolean).join(", ") || `${subagents.length} at rest`;

  if (dismissed && working === 0) return null;

  return (
    <div className="autopr-sub-agent-activity relative z-0 -mb-px mx-3 overflow-hidden rounded-t-[16px] border border-b-0">
      <div className="flex min-w-0 items-center">
        <button
          type="button"
          aria-expanded={expanded}
          aria-label={`Subagents: ${summary}`}
          className="flex h-9 min-w-0 flex-1 items-center gap-2 px-3 text-left text-[11px] text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/45"
          onClick={() => setExpandedOverride(!expanded)}
        >
          <Network className="size-3.5 shrink-0" aria-hidden="true" />
          <span className="shrink-0 font-medium text-foreground/90">Subagents</span>
          <span className="min-w-0 flex-1 truncate text-muted-foreground/70">{current?.title}</span>
          <span className="shrink-0 tabular-nums text-muted-foreground/80">{summary}</span>
          <ChevronDown
            className={cn("size-3.5 shrink-0 transition-transform motion-reduce:transition-none", expanded && "rotate-180")}
            aria-hidden="true"
          />
        </button>
        <button
          type="button"
          aria-label="Hide subagents"
          className="mr-1 inline-flex size-7 shrink-0 items-center justify-center rounded-[var(--radius-md)] text-muted-foreground/60 transition-colors hover:bg-muted/45 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/45"
          onClick={() => setDismissed(true)}
        >
          <X className="size-3" aria-hidden="true" />
        </button>
      </div>
      {expanded ? (
        <ul className="max-h-40 list-none overflow-y-auto border-t border-border/45 px-3 py-1.5 text-[11.5px]">
          {subagents.map((subagent) => (
            <li key={subagent.threadId}>
              <SubagentRow subagent={subagent} onOpen={onOpen} />
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

export function ThreadSubagentList({ subagents, onOpen }: { subagents: ReadonlyArray<ThreadSubagent>; onOpen?: OpenSubagent | undefined }) {
  return (
    <ul className="list-none text-[12.5px]">
      {subagents.map((subagent) => (
        <li key={subagent.threadId}>
          <SubagentRow subagent={subagent} onOpen={onOpen} />
        </li>
      ))}
    </ul>
  );
}

export function SubagentReportCard({
  reports,
  onOpen,
  children,
}: {
  reports: ReadonlyArray<SubagentReportEntry>;
  onOpen?: OpenSubagent | undefined;
  children: ReactNode;
}) {
  return (
    <div className="w-full min-w-0 overflow-hidden rounded-[var(--radius-lg)] border border-border/60 bg-muted/25 text-left">
      <p className="px-3.5 pt-2.5 text-[11px] font-medium uppercase tracking-[0.12em] text-muted-foreground">
        Subagent report
      </p>
      <ul className="px-1.5 pb-1.5 pt-1">
        {reports.map((report) => (
          <li key={`${report.threadId}-${report.reportedAt ?? ""}`} className="flex min-h-9 items-center gap-2.5 rounded-md px-2">
            <SubagentStatusDot status={report.status} />
            <span className="shrink-0 text-[12px] tabular-nums text-muted-foreground">{report.path}</span>
            {onOpen ? (
              <button
                type="button"
                className="min-w-0 flex-1 truncate text-left text-[13.5px] font-medium text-foreground hover:underline focus-visible:underline focus-visible:outline-none"
                onClick={() => onOpen({ threadId: report.threadId, path: report.path, title: report.title })}
              >
                {report.title}
              </button>
            ) : (
              <span className="min-w-0 flex-1 truncate text-[13.5px] font-medium text-foreground">{report.title}</span>
            )}
            {report.pullRequest?.url ? (
              <a
                href={report.pullRequest.url}
                target="_blank"
                rel="noreferrer"
                className="inline-flex shrink-0 items-center gap-1 text-[12px] tabular-nums text-muted-foreground hover:text-foreground"
              >
                <GitPullRequest className="size-3.5" aria-hidden="true" />
                #{report.pullRequest.number}
              </a>
            ) : null}
            <span className={cn("shrink-0 text-[12px]", STATUS[report.status].text)}>{STATUS[report.status].label}</span>
          </li>
        ))}
      </ul>
      <details className="group border-t border-border/50">
        <summary className="flex cursor-pointer list-none items-center gap-1 px-3.5 py-2 text-[12px] text-muted-foreground outline-none hover:text-foreground focus-visible:text-foreground [&::-webkit-details-marker]:hidden">
          <ChevronRight className="size-3 transition-transform group-open:rotate-90" aria-hidden="true" />
          What they said
        </summary>
        <div className="px-3.5 pb-3 text-[14px] leading-[1.65] [overflow-wrap:anywhere]">{children}</div>
      </details>
    </div>
  );
}
