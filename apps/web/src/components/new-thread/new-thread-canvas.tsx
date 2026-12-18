import type { ReactNode } from "react";

import { MobileSidebarTrigger } from "#/components/mobile-sidebar-trigger";
import { CanvasBackground } from "#/components/new-thread/canvas-background";

export const ghostPickerClassName =
  "inline-flex h-7 min-w-0 shrink-0 items-center gap-1.5 rounded-[var(--radius-md)] px-2 text-[13px] text-muted-foreground outline-none transition-colors hover:bg-muted/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/45 disabled:cursor-not-allowed disabled:opacity-45 aria-expanded:bg-muted/60 aria-expanded:text-foreground data-popup-open:bg-muted/60 data-popup-open:text-foreground";

export function NewThreadCanvas({
  heading,
  toolbar,
  children,
  footer,
}: {
  heading?: { kicker?: string; title: string };
  toolbar: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
}) {
  return (
    <div className="new-thread-canvas relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      <CanvasBackground />
      <div className="minimal-scrollbar relative flex min-h-0 flex-1 flex-col overflow-y-auto">
        <div className="new-thread-menu z-10 flex h-14 shrink-0 items-center pl-1.5 pr-2 md:hidden [&_button]:text-muted-foreground">
          <MobileSidebarTrigger className="mr-auto" />
        </div>
        <div className="flex flex-1 flex-col px-3 pt-4 pb-[max(0.5rem,env(safe-area-inset-bottom))] sm:px-8 md:py-12">
          <div className="flex-1" />
          <div className="mx-auto w-full max-w-[46rem]">
            {heading ? (
              <div className="px-1 pb-6 md:hidden">
                {heading.kicker ? <p className="truncate font-mono text-[11px] text-muted-foreground">{heading.kicker}</p> : null}
                <h1 className="mt-1.5 text-[1.75rem] font-semibold leading-[1.15] tracking-[-0.02em] text-balance text-foreground">{heading.title}</h1>
              </div>
            ) : null}
            <div className="new-thread-toolbar flex min-w-0 flex-wrap items-center gap-x-0.5 gap-y-1 pb-2">{toolbar}</div>
            {children}
            <div className="relative">
              <div className="md:absolute md:inset-x-0 md:top-0">{footer}</div>
            </div>
          </div>
          <div className="flex-1 max-md:hidden" />
        </div>
      </div>
    </div>
  );
}
