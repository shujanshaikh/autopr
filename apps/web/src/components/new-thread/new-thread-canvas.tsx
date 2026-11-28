import type { ReactNode } from "react";

export const ghostPickerClassName =
  "inline-flex h-7 min-w-0 shrink-0 items-center gap-1.5 rounded-[var(--radius-md)] px-2 text-[13px] text-muted-foreground outline-none transition-colors hover:bg-muted/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/45 disabled:cursor-not-allowed disabled:opacity-45 aria-expanded:bg-muted/60 aria-expanded:text-foreground data-popup-open:bg-muted/60 data-popup-open:text-foreground";

export function NewThreadCanvas({
  actions,
  toolbar,
  children,
  footer,
}: {
  actions?: ReactNode;
  toolbar: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
}) {
  return (
    <div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      <div aria-hidden="true" className="new-thread-dots pointer-events-none absolute inset-0" />
      <div className="minimal-scrollbar relative flex min-h-0 flex-1 flex-col overflow-y-auto">
        {actions ? (
          <div className="absolute top-0 right-0 z-10 flex h-12 items-center gap-1 px-3 [&_button]:text-muted-foreground">{actions}</div>
        ) : null}
        <div className="flex flex-1 flex-col px-4 py-12 sm:px-8">
          <div className="flex-1" />
          <div className="mx-auto w-full max-w-[46rem]">
            <div className="flex min-w-0 flex-wrap items-center gap-x-0.5 gap-y-1 pb-2">{toolbar}</div>
            {children}
            <div className="relative">
              <div className="absolute inset-x-0 top-0">{footer}</div>
            </div>
          </div>
          <div className="flex-1" />
        </div>
      </div>
    </div>
  );
}
