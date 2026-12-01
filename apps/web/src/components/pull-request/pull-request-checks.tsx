import { cn } from "@autopr/ui/lib/utils";
import { Check, ChevronDown, CircleAlert, CircleCheck, Clock3, ExternalLink, Minus } from "lucide-react";
import { useState } from "react";

import type { GithubPullRequestCheck } from "#/lib/github-api";
import { useProjectPullRequestChecks } from "#/lib/project-pull-requests";
import { PullRequestProperty } from "./pull-request-property";

const PRESENTATION = {
  success: { Icon: Check, tone: "text-emerald-600 dark:text-emerald-400", label: "Passed" },
  failure: { Icon: CircleAlert, tone: "text-destructive", label: "Failed" },
  pending: { Icon: Clock3, tone: "text-amber-600 dark:text-amber-400", label: "Pending" },
  neutral: { Icon: Minus, tone: "text-muted-foreground", label: "Skipped" },
};

export function PullRequestChecks({
  projectId,
  number,
  headSha,
  htmlUrl,
  onFixChecks,
  fixChecksDisabled,
}: {
  projectId: string;
  number: number;
  headSha: string;
  htmlUrl: string;
  onFixChecks?: (checkNames: string[]) => void;
  fixChecksDisabled?: boolean;
}) {
  const query = useProjectPullRequestChecks(projectId, number, headSha);
  const [expanded, setExpanded] = useState<boolean>();
  const checks = query.data?.checks ?? [];
  const { failedChecks, summaryStatus, summary, attention } = summarizeChecks(checks);
  const open = expanded ?? attention;

  return (
    <section aria-label="Checks">
      <PullRequestProperty icon={CircleCheck} label="Checks">
        <ChecksSummary
          query={query}
          empty={checks.length === 0}
          open={open}
          summary={summary}
          summaryStatus={summaryStatus}
          onToggle={() => setExpanded(!open)}
        />
        {failedChecks.length > 0 && onFixChecks ? (
          <button
            type="button"
            disabled={fixChecksDisabled}
            onClick={() => onFixChecks(failedChecks.map((check) => check.name))}
            className="h-6 shrink-0 rounded-md border border-destructive/40 bg-destructive/10 px-2 text-[11px] font-medium text-destructive hover:bg-destructive/15 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
          >
            Fix in thread
          </button>
        ) : null}
        <a href={`${htmlUrl}/checks`} target="_blank" rel="noreferrer" className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-[color:var(--project-panel-soft)] hover:text-foreground" aria-label="Open checks on GitHub"><ExternalLink className="size-3" aria-hidden="true" /></a>
      </PullRequestProperty>
      {open && checks.length > 0 ? (
        <ul className="mb-1 ml-[calc(7.5rem+0.75rem)] mt-1 divide-y divide-border/40 rounded-lg border border-border/70 max-sm:ml-0">
          {checks.map((check) => (
            <CheckRow key={check.id} check={check} onFixChecks={onFixChecks} fixChecksDisabled={fixChecksDisabled} />
          ))}
        </ul>
      ) : null}
      {query.data?.truncated ? <p className="ml-[calc(7.5rem+0.75rem)] mt-1 text-xs text-amber-600 dark:text-amber-400">Showing a partial list. Open GitHub for all checks.</p> : null}
    </section>
  );
}

function summarizeChecks(checks: readonly GithubPullRequestCheck[]) {
  const failedChecks = checks.filter((check) => check.status === "failure");
  const count = (status: keyof typeof PRESENTATION) => checks.filter((check) => check.status === status).length;
  const failed = failedChecks.length;
  const pending = count("pending");
  const summaryStatus: keyof typeof PRESENTATION = failed > 0 ? "failure" : pending > 0 ? "pending" : "success";
  const summary = [
    failed ? `${failed} failed` : "",
    pending ? `${pending} pending` : "",
    count("success") ? `${count("success")} passed` : "",
    count("neutral") ? `${count("neutral")} skipped` : "",
  ].filter(Boolean).join(", ");
  return { failedChecks, summaryStatus, summary, attention: failed > 0 || pending > 0 };
}

function ChecksSummary({
  query,
  empty,
  open,
  summary,
  summaryStatus,
  onToggle,
}: {
  query: Pick<ReturnType<typeof useProjectPullRequestChecks>, "isPending" | "error" | "refetch">;
  empty: boolean;
  open: boolean;
  summary: string;
  summaryStatus: keyof typeof PRESENTATION;
  onToggle: () => void;
}) {
  if (query.isPending) return <span role="status" className="text-muted-foreground">Loading checks…</span>;
  if (query.error) {
    return (
      <span role="alert" className="text-muted-foreground">Checks unavailable. <button type="button" onClick={() => void query.refetch()} className="text-foreground underline underline-offset-4">Retry</button></span>
    );
  }
  if (empty) return <span className="text-muted-foreground">No checks reported</span>;
  const { Icon: SummaryIcon, tone: summaryTone } = PRESENTATION[summaryStatus];
  return (
    <button type="button" aria-expanded={open} onClick={onToggle} className="inline-flex min-w-0 items-center gap-1.5 rounded-md hover:text-foreground">
      <SummaryIcon className={cn("size-3.5 shrink-0", summaryTone)} aria-hidden="true" />
      <span className="truncate">{summary}</span>
      <ChevronDown className={cn("size-3.5 shrink-0 text-muted-foreground transition-transform", !open && "-rotate-90")} aria-hidden="true" />
    </button>
  );
}

function CheckRow({
  check,
  onFixChecks,
  fixChecksDisabled,
}: {
  check: GithubPullRequestCheck;
  onFixChecks?: (checkNames: string[]) => void;
  fixChecksDisabled?: boolean;
}) {
  const { Icon, tone, label } = PRESENTATION[check.status];
  const tooltip = check.output?.title ?? check.output?.summary ?? check.description;
  return (
    <li className="flex items-center gap-2 px-3 py-2 text-xs" title={tooltip}>
      <Icon className={cn("size-3.5 shrink-0", tone)} aria-hidden="true" />
      {check.url ? <a href={check.url} target="_blank" rel="noreferrer" className="min-w-0 flex-1 truncate text-foreground hover:underline">{check.name}</a> : <span className="min-w-0 flex-1 truncate text-foreground">{check.name}</span>}
      {check.status === "failure" && onFixChecks ? (
        <button
          type="button"
          disabled={fixChecksDisabled}
          onClick={() => onFixChecks([check.name])}
          className="shrink-0 text-[11px] text-destructive underline underline-offset-4 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
        >
          Fix
        </button>
      ) : null}
      <span className={cn("shrink-0 text-[11px]", tone)}>{label}</span>
    </li>
  );
}
