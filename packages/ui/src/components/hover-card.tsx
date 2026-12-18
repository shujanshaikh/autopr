"use client";

import { PreviewCard as HoverCardPrimitive } from "@base-ui/react/preview-card";
import type { ReactNode } from "react";

type HoverCardHandle<Payload> = HoverCardPrimitive.Handle<Payload>;

const createHoverCardHandle = HoverCardPrimitive.createHandle;
const HoverCard = HoverCardPrimitive.Root;

function HoverCardTrigger<Payload>(props: HoverCardPrimitive.Trigger.Props<Payload>) {
  return <HoverCardPrimitive.Trigger data-slot="hover-card-trigger" {...props} />;
}

function HoverCardContent({ children }: { children: ReactNode }) {
  return (
    <HoverCardPrimitive.Portal>
      <HoverCardPrimitive.Positioner side="right" align="start" sideOffset={10} collisionPadding={8} className="isolate z-50">
        <HoverCardPrimitive.Popup
          data-slot="hover-card-content"
          className="w-[27rem] max-w-(--available-width) rounded-[var(--radius-xl)] border border-border bg-popover px-4 py-3.5 text-popover-foreground shadow-lg outline-none duration-100 data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0"
        >
          {children}
        </HoverCardPrimitive.Popup>
      </HoverCardPrimitive.Positioner>
    </HoverCardPrimitive.Portal>
  );
}

export { createHoverCardHandle, HoverCard, HoverCardContent, HoverCardTrigger };
export type { HoverCardHandle };
