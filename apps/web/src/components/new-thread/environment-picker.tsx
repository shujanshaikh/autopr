import { Button } from "@autopr/ui/components/button";
import { Popover, PopoverContent, PopoverTrigger } from "@autopr/ui/components/popover";
import { cn } from "@autopr/ui/lib/utils";
import { ChevronDown, Loader2, Play, Sailboat, Square } from "lucide-react";

import { ghostPickerClassName } from "#/components/new-thread/new-thread-canvas";

export type SandboxRuntimeState = "started" | "stopped" | "unknown";

const RUNTIME_LABELS = {
  started: "Running",
  stopped: "Stopped",
  unknown: "Status unknown",
} satisfies Record<SandboxRuntimeState, string>;

export function EnvironmentPicker({
  runtimeStatus,
  isBusy = false,
  canToggle = false,
  onToggle,
}: {
  runtimeStatus?: SandboxRuntimeState;
  isBusy?: boolean;
  canToggle?: boolean;
  onToggle?: () => void;
}) {
  const statusLabel = isBusy ? "Checking…" : runtimeStatus ? RUNTIME_LABELS[runtimeStatus] : undefined;
  const started = runtimeStatus === "started";

  return (
    <Popover>
      <PopoverTrigger
        type="button"
        aria-label={`Sandbox: Boat${statusLabel ? `, ${statusLabel.toLowerCase()}` : ""}`}
        className={ghostPickerClassName}
      >
        <Sailboat className="size-3.5 shrink-0 opacity-80" aria-hidden="true" />
        <span className="truncate">Boat</span>
        {runtimeStatus && !isBusy ? <StatusDot status={runtimeStatus} /> : null}
        <ChevronDown className="size-3.5 shrink-0 opacity-60" aria-hidden="true" />
      </PopoverTrigger>
      <PopoverContent side="bottom" align="start" sideOffset={6} className="w-72 gap-0 p-1.5">
        <div className="px-2.5 pt-1 pb-1.5">
          <p className="text-[13px] text-foreground">Boat sandbox</p>
          <p className="text-[11px] text-muted-foreground">Desktop, terminal, previews, and env vars</p>
        </div>
        {statusLabel ? (
          <div className="mx-1 mt-1.5 flex items-center justify-between gap-2 border-t border-border px-1.5 pt-2.5 pb-1">
            <span className="inline-flex items-center gap-2 text-xs text-muted-foreground">
              {isBusy ? <Loader2 className="size-3 animate-spin" aria-hidden="true" /> : runtimeStatus ? <StatusDot status={runtimeStatus} /> : null}
              {statusLabel}
            </span>
            {onToggle ? (
              <Button type="button" size="sm" variant={started ? "outline" : "default"} disabled={!canToggle || isBusy} onClick={onToggle} className="h-7 gap-1.5 text-xs">
                {started ? <Square className="size-3" aria-hidden="true" /> : <Play className="size-3" aria-hidden="true" />}
                {started ? "Stop sandbox" : "Start sandbox"}
              </Button>
            ) : null}
          </div>
        ) : null}
      </PopoverContent>
    </Popover>
  );
}

function StatusDot({ status }: { status: SandboxRuntimeState }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "size-1.5 shrink-0 rounded-full",
        status === "started" && "bg-[color:var(--framer-success)]",
        status === "unknown" && "bg-amber-500",
        status === "stopped" && "bg-muted-foreground/50",
      )}
    />
  );
}
