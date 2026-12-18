import type { CrewReportEntry } from "@autopr/shared/pilot";
import { cn } from "@autopr/ui/lib/utils";
import { Link, useParams } from "@tanstack/react-router";
import { ChevronRight, GitPullRequest } from "@autopr/ui/components/icons";
import type { ReactNode } from "react";

const STATUS: Record<string, { label: string; className: string }> = {
  working: { label: "Working again", className: "text-foreground" },
  failed: { label: "Failed", className: "text-destructive" },
  archived: { label: "Settled", className: "text-muted-foreground" },
};
const FINISHED = { label: "Finished", className: "text-muted-foreground" };

export function CrewReportCard({ reports, children }: { reports: ReadonlyArray<CrewReportEntry>; children: ReactNode }) {
  const projectId = useParams({ strict: false, select: (params): unknown => Reflect.get(params, "projectId") });
  return (
    <div className="w-full min-w-0 overflow-hidden rounded-[var(--radius-lg)] border border-border/60 bg-muted/25 text-left">
      <p className="px-3.5 pt-2.5 text-[11px] font-medium uppercase tracking-[0.12em] text-muted-foreground">
        Crew report
      </p>
      <ul className="px-1.5 pb-1.5 pt-1">
        {reports.map((report) => {
          const status = STATUS[report.status] ?? FINISHED;
          return (
            <li key={report.threadId} className="flex min-h-9 items-center gap-3 rounded-md px-2">
              {typeof projectId === "string" ? (
                <Link
                  to="/project/$projectId/thread/$threadId"
                  params={{ projectId, threadId: report.threadId }}
                  className="min-w-0 flex-1 truncate text-[13.5px] font-medium text-foreground hover:underline"
                >
                  {report.title}
                </Link>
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
              <span className={cn("shrink-0 text-[12px]", status.className)}>{status.label}</span>
            </li>
          );
        })}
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
