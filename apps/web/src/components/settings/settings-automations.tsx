import { api } from "@autopr/backend/convex/_generated/api";
import type { AutomationRun } from "@autopr/backend/convex/lib/automation";
import { describeAutomationTrigger } from "@autopr/shared/automation";
import { formatRelativeTime } from "@autopr/shared/relative-time";
import { Switch } from "@autopr/ui/components/switch";
import { cn } from "@autopr/ui/lib/utils";
import { Link } from "@tanstack/react-router";
import { useMutation, useQuery } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { ChevronRight, Play, Trash2 } from "lucide-react";
import { useState } from "react";

type Automation = FunctionReturnType<typeof api.automations.list>[number];

const buttonClassName =
  "inline-flex h-8 items-center gap-1.5 rounded-md border border-border/80 px-3 text-xs font-medium text-foreground/85 outline-none transition-colors hover:bg-foreground/[0.05] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50";

const OUTCOMES: Record<AutomationRun["outcome"], { label: string; className: string }> = {
  quiet: { label: "Nothing to do", className: "text-muted-foreground" },
  prompted: { label: "Sent a prompt", className: "text-[color:var(--framer-success)]" },
  failed: { label: "Failed", className: "text-destructive" },
};

function statusText({ status, nextRunAt, pausedReason, threadArchived, waiting }: Automation, now: number) {
  if (status === "done") return "Ended";
  if (status === "paused") return pausedReason ? `Paused. ${pausedReason}` : "Paused";
  if (threadArchived) return "Waits while its thread is archived";
  if (waiting) return "Has a prompt for when its thread is free";
  const minutes = Math.ceil(((nextRunAt ?? now) - now) / 60_000);
  if (minutes <= 1) return "Runs within a minute";
  if (minutes < 60) return `Next run in ${minutes}m`;
  return minutes < 48 * 60 ? `Next run in ${Math.round(minutes / 60)}h` : `Next run in ${Math.round(minutes / 1_440)}d`;
}

export function SettingsAutomations() {
  const automations = useQuery(api.automations.list, {});
  if (automations === undefined) return <p className="text-[13px] text-muted-foreground">Loading automations…</p>;
  if (automations.length === 0) {
    return (
      <div className="rounded-lg border border-border/70 bg-card/40 px-4 py-5">
        <p className="text-[13px] font-medium text-foreground">No automations yet</p>
        <p className="mt-1 text-xs leading-5 text-muted-foreground">
          Ask the agent for one in any thread, for example: “Every 5 minutes, check CI on main. If it breaks, find out why and fix it.”
        </p>
      </div>
    );
  }
  return (
    <ul className="divide-y divide-border/60 overflow-hidden rounded-lg border border-border/70 bg-card/40">
      {automations.map((automation) => <AutomationItem key={automation.automationId} automation={automation} />)}
    </ul>
  );
}

function AutomationItem({ automation }: { automation: Automation }) {
  const setActive = useMutation(api.automations.setActive);
  const { automationId, name, runs, status } = automation;
  const [latest] = runs;
  const outcome = latest ? OUTCOMES[latest.outcome] : undefined;
  return (
    <li>
      <div className="flex items-start gap-4 px-4 pt-3">
        <div className="min-w-0 flex-1">
          <p className="truncate text-[13px] font-medium text-foreground">{name}</p>
          <p className="mt-0.5 truncate text-xs leading-5 text-muted-foreground">
            {describeAutomationTrigger(automation.trigger, automation.timezone)} in{" "}
            <Link
              to="/project/$projectId/thread/$threadId"
              params={{ projectId: automation.projectId, threadId: automation.threadId }}
              className="text-foreground/80 hover:underline"
            >
              {automation.threadTitle}
            </Link>
          </p>
          <p className="text-xs leading-5 text-muted-foreground">
            {outcome && latest ? (
              <><span className={outcome.className}>{outcome.label}</span> {formatRelativeTime(latest.startedAt, { suffix: true })} · </>
            ) : null}
            {statusText(automation, Date.now())}
          </p>
        </div>
        <Switch
          aria-label={`Keep ${name} running`}
          className="mt-0.5"
          checked={status === "active"}
          disabled={status === "done"}
          onCheckedChange={(active) => void setActive({ automationId, active })}
        />
      </div>
      <AutomationDetails automation={automation} />
    </li>
  );
}

function AutomationDetails({ automation }: { automation: Automation }) {
  const runNow = useMutation(api.automations.runNow);
  const remove = useMutation(api.automations.remove);
  const [confirming, setConfirming] = useState(false);
  const { automationId, runs } = automation;
  return (
    <details className="group">
      <summary className="flex w-fit cursor-pointer list-none items-center gap-1 px-4 pb-3 pt-1.5 text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:text-foreground [&::-webkit-details-marker]:hidden">
        <ChevronRight className="size-3 transition-transform group-open:rotate-90" aria-hidden="true" />
        Code and runs
      </summary>
      <div className="flex flex-col gap-4 px-4 pb-4">
        <pre className="minimal-scrollbar max-h-72 overflow-auto rounded-md border border-border/60 bg-background/60 p-3 font-mono text-[11.5px] leading-5 text-foreground/90">{automation.code}</pre>
        {runs.length > 0 ? (
          <ul className="flex flex-col gap-2">
            {runs.map((run) => <AutomationRunRow key={run.startedAt} run={run} />)}
          </ul>
        ) : (
          <p className="text-xs text-muted-foreground">It has not run yet.</p>
        )}
        <div className="flex flex-wrap gap-2">
          <button type="button" className={buttonClassName} disabled={automation.status !== "active"} onClick={() => void runNow({ automationId })}>
            <Play className="size-3.5" aria-hidden="true" />
            Run now
          </button>
          <button
            type="button"
            className={cn(buttonClassName, confirming && "border-destructive/50 text-destructive hover:text-destructive")}
            onBlur={() => setConfirming(false)}
            onClick={() => confirming ? void remove({ automationId }) : setConfirming(true)}
          >
            <Trash2 className="size-3.5" aria-hidden="true" />
            {confirming ? "Delete for good" : "Delete"}
          </button>
        </div>
      </div>
    </details>
  );
}

function AutomationRunRow({ run }: { run: AutomationRun }) {
  const outcome = OUTCOMES[run.outcome];
  return (
    <li className="text-xs leading-5">
      <p className="flex gap-2">
        <span className={cn("font-medium", outcome.className)}>{outcome.label}</span>
        <time className="text-muted-foreground" dateTime={new Date(run.startedAt).toISOString()}>{new Date(run.startedAt).toLocaleString()}</time>
      </p>
      {run.detail ? <p className="line-clamp-3 whitespace-pre-wrap text-foreground/80 [overflow-wrap:anywhere]">{run.detail}</p> : null}
      {run.log ? <pre className="max-h-32 overflow-auto whitespace-pre-wrap font-mono text-[11px] text-muted-foreground">{run.log.trimEnd()}</pre> : null}
    </li>
  );
}
