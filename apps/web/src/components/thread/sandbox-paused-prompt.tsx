import { cn } from "@autopr/ui/lib/utils";

export function SandboxPausedPrompt({ className, onResume }: { className?: string; onResume: () => void }) {
  return (
    <div className={cn("flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-8 text-center", className)}>
      <p className="text-[13px] text-muted-foreground" role="status">Paused while you were away, so the sandbox can sleep.</p>
      <button
        type="button"
        onClick={onResume}
        className="inline-flex h-8 items-center rounded-md border border-border bg-background px-3 text-[13px] font-medium text-foreground/85 transition-colors hover:bg-foreground/[0.04] hover:text-foreground"
      >
        Resume
      </button>
    </div>
  );
}
