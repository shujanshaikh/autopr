import { api } from "@autopr/backend/convex/_generated/api";
import { cn } from "@autopr/ui/lib/utils";
import { useNavigate } from "@tanstack/react-router";
import { useQuery } from "convex/react";
import { Timer } from "lucide-react";

export function ThreadAutomationsStatus({ threadId }: { threadId: string }) {
  const navigate = useNavigate();
  const automations = useQuery(api.automations.list, { threadId });
  const current = automations?.filter((automation) => automation.status !== "done") ?? [];
  if (current.length === 0) return null;
  const active = current.filter((automation) => automation.status === "active").length;
  const failing = current.some((automation) => automation.runs[0]?.outcome === "failed");
  const description = `${current.map(({ name, status }) => status === "paused" ? `${name} (paused)` : name).join(", ")}. Open Automations.`;
  return (
    <button
      type="button"
      title={description}
      aria-label={`Automations in this thread: ${description}`}
      onClick={() => void navigate({ to: ".", search: (prev) => ({ ...prev, settings: "automations" }), replace: true })}
      className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-[10px] px-2 font-mono text-[11px] text-muted-foreground outline-none transition-colors hover:bg-[color:var(--project-panel-soft)] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/45 lg:h-8 lg:rounded-[8px]"
    >
      <Timer className={cn("size-3.5", failing ? "text-destructive" : active > 0 && "text-foreground")} aria-hidden="true" />
      <span className="tabular-nums">{active > 0 ? active : "paused"}</span>
    </button>
  );
}
