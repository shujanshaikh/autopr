import { cn } from "@autopr/ui/lib/utils";

import { CHATGPT_LIMIT_MESSAGE, CHATGPT_USAGE_URL } from "#/lib/chatgpt-usage";
import type { ModelConnectionIssue } from "#/lib/model-providers";

const labels: Record<ModelConnectionIssue, string> = {
  "plan-limit": CHATGPT_LIMIT_MESSAGE,
  "missing-key": "Connect a model provider in Settings → Models before sending a prompt.",
  unavailable: "Could not load models. Check your connections in Settings → Models.",
};

export function ModelConnectionNotice({
  issue,
  className,
}: {
  issue?: ModelConnectionIssue;
  className?: string;
}) {
  if (!issue) {
    return null;
  }

  const unavailable = issue === "unavailable";

  return (
    <div
      role={unavailable ? "alert" : "status"}
      className={cn(
        "flex min-h-7 items-center gap-2 border-b border-border/70 bg-muted/25 px-3 py-1.5 font-mono text-[10px] uppercase tracking-[0.14em] text-muted-foreground",
        unavailable && "bg-destructive/5 text-destructive",
        className,
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          "size-1.5 shrink-0",
          unavailable ? "bg-destructive" : "bg-[color:var(--cohere-coral)]",
        )}
      />
      <span className="min-w-0 leading-tight">{labels[issue]}</span>
      {issue === "plan-limit" ? (
        <a href={CHATGPT_USAGE_URL} target="_blank" rel="noreferrer" className="shrink-0 underline">Manage usage</a>
      ) : null}
    </div>
  );
}
