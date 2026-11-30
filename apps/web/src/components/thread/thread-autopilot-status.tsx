import type { Doc } from "@autopr/backend/convex/_generated/dataModel";
import { autopilotStatus, type AutopilotStatusTone } from "@autopr/backend/convex/lib/autopilot";
import { cn } from "@autopr/ui/lib/utils";
import { Bot } from "lucide-react";
import { threadApi } from "@autopr/shared/web-api";
import { useState } from "react";

import { fetchJson } from "#/lib/fetch-json";

const toneText: Record<AutopilotStatusTone, string> = {
  neutral: "text-muted-foreground",
  success: "text-[color:var(--framer-success)]",
  warning: "text-[color:var(--framer-gradient-orange)]",
  danger: "text-[color:var(--framer-gradient-coral)]",
};

export function ThreadAutopilotStatus({ thread, compact = false }: {
  thread: Pick<Doc<"threads">, "projectId" | "threadId" | "autopilot" | "pullRequestNumber">;
  compact?: boolean;
}) {
  const [saving, setSaving] = useState(false);
  if (thread.pullRequestNumber === undefined) return null;
  const status = autopilotStatus(thread.autopilot) ?? { label: "Autopilot off", tone: "neutral" as const };
  const enabled = Boolean(thread.autopilot?.enabled);
  const description = enabled
    ? `Autopilot keeps working on PR #${thread.pullRequestNumber} until CI is green, review is clean and there are no conflicts. Turn it off.`
    : `Turn on autopilot: CI failures, review comments and merge conflicts on PR #${thread.pullRequestNumber} wake this thread.`;

  return (
    <button
      type="button"
      disabled={saving}
      onClick={() => {
        setSaving(true);
        void fetchJson(threadApi(thread.projectId, thread.threadId), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "set_autopilot", enabled: !enabled }),
          errorMessage: "Could not change autopilot.",
        }).catch(() => undefined).finally(() => setSaving(false));
      }}
      className={cn(
        "h-7 shrink-0 items-center gap-1.5 rounded-[var(--radius-pill)] border border-transparent font-mono text-[11px]",
        compact ? "inline-flex size-9 justify-center rounded-[10px] lg:hidden" : "ml-1 hidden px-2 lg:inline-flex",
        "transition-colors duration-200 ease-out hover:border-[color:var(--project-line)] hover:bg-[color:var(--project-panel-soft)]",
        "focus-visible:outline-none focus-visible:ring-[1.5px] focus-visible:ring-[color:var(--cohere-form-focus)] disabled:cursor-wait",
      )}
      aria-label={description}
      aria-pressed={enabled}
      title={description}
    >
      {compact ? (
        <Bot className={cn("size-3.5", enabled ? toneText[status.tone] : "text-muted-foreground")} aria-hidden />
      ) : (
        <>
          <span className="text-muted-foreground">Autopilot</span>
          {enabled ? <span className={cn("font-medium", toneText[status.tone])}>{status.label}</span> : <span className="text-muted-foreground">off</span>}
        </>
      )}
    </button>
  );
}
