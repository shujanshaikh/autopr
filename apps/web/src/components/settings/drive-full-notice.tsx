import type { ReactNode } from "react";

export function DriveFullNotice({ action }: { action?: ReactNode }) {
  return (
    <div role="status" className="flex items-start gap-3 rounded-lg border border-destructive/25 bg-destructive/5 px-4 py-3 text-xs leading-5">
      <div className="min-w-0 flex-1">
        <p className="text-[13px] font-medium text-destructive">Drive is full</p>
        <p className="text-muted-foreground">
          Autopr can't save new Drive changes until you free space. Deleting files frees space immediately.
        </p>
      </div>
      {action}
    </div>
  );
}
