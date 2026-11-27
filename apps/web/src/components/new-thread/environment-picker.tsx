import { isNativeSandboxProvider, sandboxProviderLabel, type SandboxProvider } from "@autopr/config/sandbox-providers";
import { Button } from "@autopr/ui/components/button";
import { Popover, PopoverContent, PopoverTrigger } from "@autopr/ui/components/popover";
import { cn } from "@autopr/ui/lib/utils";
import { ChevronDown, Cloud, Loader2, Play, Square } from "lucide-react";

import { ghostPickerClassName } from "#/components/new-thread/new-thread-canvas";

export type SandboxRuntimeState = "started" | "stopped" | "archived" | "unknown";

const RUNTIME_LABELS = {
  started: "Running",
  stopped: "Stopped",
  archived: "Archived",
  unknown: "Status unknown",
} satisfies Record<SandboxRuntimeState, string>;

export function EnvironmentPicker({
  provider,
  runtimeStatus,
  isBusy,
  canToggle,
  onToggle,
}: {
  provider?: SandboxProvider;
  runtimeStatus: SandboxRuntimeState | undefined;
  isBusy: boolean;
  canToggle: boolean;
  onToggle?: () => void;
}) {
  const label = provider ? sandboxProviderLabel(provider) : "Cloud";
  const statusLabel = isBusy ? "Checking…" : runtimeStatus ? RUNTIME_LABELS[runtimeStatus] : undefined;
  const started = runtimeStatus === "started";

  return (
    <Popover>
      <PopoverTrigger
        type="button"
        aria-label={`Environment: ${label}${statusLabel ? `, ${statusLabel.toLowerCase()}` : ""}`}
        className={ghostPickerClassName}
      >
        <Cloud className="size-3.5 shrink-0" aria-hidden="true" />
        <span className="truncate">{label}</span>
        {runtimeStatus && !isBusy ? <StatusDot status={runtimeStatus} /> : null}
        <ChevronDown className="size-3.5 shrink-0 opacity-60" aria-hidden="true" />
      </PopoverTrigger>
      <PopoverContent side="top" align="start" sideOffset={6} className="w-72 space-y-3 p-3">
        <div className="space-y-1">
          <p className="text-sm font-medium text-foreground">{label} sandbox</p>
          <p className="text-xs leading-5 text-muted-foreground">
            {provider
              ? isNativeSandboxProvider(provider)
                ? "A cloud machine with a desktop, previews, and env vars. It stops itself when idle."
                : "A cloud machine for commands, files, and git. It stops itself when idle."
              : "Choose a repository to create its cloud sandbox."}
          </p>
        </div>
        {statusLabel ? (
          <div className="flex items-center justify-between gap-2 border-t border-border pt-3">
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
        (status === "stopped" || status === "archived") && "bg-muted-foreground/50",
      )}
    />
  );
}
