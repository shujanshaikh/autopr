import { isNativeSandboxProvider, sandboxProviderLabel, sandboxProviders, type SandboxProvider } from "@autopr/config/sandbox-providers";
import { Button } from "@autopr/ui/components/button";
import { Popover, PopoverContent, PopoverTrigger } from "@autopr/ui/components/popover";
import { cn } from "@autopr/ui/lib/utils";
import { Check, ChevronDown, Loader2, Play, Square } from "lucide-react";

import { ghostPickerClassName } from "#/components/new-thread/new-thread-canvas";
import { SandboxProviderLabel } from "#/components/sandbox-provider-label";

export type SandboxRuntimeState = "started" | "stopped" | "archived" | "unknown";

const RUNTIME_LABELS = {
  started: "Running",
  stopped: "Stopped",
  archived: "Archived",
  unknown: "Status unknown",
} satisfies Record<SandboxRuntimeState, string>;

function providerSummary(provider: SandboxProvider) {
  return isNativeSandboxProvider(provider) ? "Desktop, previews, and env vars" : "Commands, files, and git";
}

export function EnvironmentPicker({
  provider = "daytona",
  runtimeStatus,
  isBusy = false,
  canToggle = false,
  onToggle,
  onProviderChange,
}: {
  provider?: SandboxProvider;
  runtimeStatus?: SandboxRuntimeState;
  isBusy?: boolean;
  canToggle?: boolean;
  onToggle?: () => void;
  onProviderChange?: (provider: SandboxProvider) => void;
}) {
  const label = sandboxProviderLabel(provider);
  const statusLabel = isBusy ? "Checking…" : runtimeStatus ? RUNTIME_LABELS[runtimeStatus] : undefined;
  const started = runtimeStatus === "started";

  return (
    <Popover>
      <PopoverTrigger
        type="button"
        aria-label={`Sandbox: ${label}${statusLabel ? `, ${statusLabel.toLowerCase()}` : ""}`}
        className={ghostPickerClassName}
      >
        <SandboxProviderLabel provider={provider} iconOnly className="opacity-80" />
        <span className="truncate">{label}</span>
        {runtimeStatus && !isBusy ? <StatusDot status={runtimeStatus} /> : null}
        <ChevronDown className="size-3.5 shrink-0 opacity-60" aria-hidden="true" />
      </PopoverTrigger>
      <PopoverContent side="bottom" align="start" sideOffset={6} className="w-72 gap-0 p-1.5">
        <p className="px-2.5 pt-1 pb-1.5 text-[11px] text-muted-foreground">
          {onProviderChange ? "Run this repository on" : "This repository runs on"}
        </p>
        <div role="radiogroup" aria-label="Sandbox provider">
          {sandboxProviders.map((option) => {
            const selected = option === provider;
            return (
              <button
                key={option}
                type="button"
                role="radio"
                aria-checked={selected}
                disabled={!onProviderChange && !selected}
                onClick={() => onProviderChange?.(option)}
                className={cn(
                  "flex w-full items-center gap-2.5 rounded-md px-2.5 py-1.5 text-left text-[13px] outline-none transition-colors focus-visible:bg-muted",
                  onProviderChange && "hover:bg-muted",
                  "disabled:opacity-40",
                )}
              >
                <SandboxProviderLabel provider={option} iconOnly className="w-6 justify-center" />
                <span className="min-w-0 flex-1">
                  <span className="block text-foreground">{sandboxProviderLabel(option)}</span>
                  <span className="block truncate text-[11px] text-muted-foreground">{providerSummary(option)}</span>
                </span>
                <Check className={cn("size-3.5 shrink-0", selected ? "opacity-100" : "opacity-0")} aria-hidden="true" />
              </button>
            );
          })}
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
        (status === "stopped" || status === "archived") && "bg-muted-foreground/50",
      )}
    />
  );
}
