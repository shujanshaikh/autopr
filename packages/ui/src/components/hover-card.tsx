"use client";

import { PreviewCard as HoverCardPrimitive } from "@base-ui/react/preview-card";

import { cn } from "@autopr/ui/lib/utils";

type HoverCardHandle<Payload> = HoverCardPrimitive.Handle<Payload>;

const createHoverCardHandle = HoverCardPrimitive.createHandle;

function HoverCard<Payload>(props: HoverCardPrimitive.Root.Props<Payload>) {
  return <HoverCardPrimitive.Root {...props} />;
}

function HoverCardTrigger<Payload>(props: HoverCardPrimitive.Trigger.Props<Payload>) {
  return <HoverCardPrimitive.Trigger data-slot="hover-card-trigger" {...props} />;
}

function HoverCardContent({
  className,
  side = "bottom",
  sideOffset = 8,
  align = "center",
  alignOffset = 0,
  ...props
}: HoverCardPrimitive.Popup.Props &
  Pick<
    HoverCardPrimitive.Positioner.Props,
    "align" | "alignOffset" | "side" | "sideOffset"
  >) {
  return (
    <HoverCardPrimitive.Portal data-slot="hover-card-portal">
      <HoverCardPrimitive.Positioner
        align={align}
        alignOffset={alignOffset}
        side={side}
        sideOffset={sideOffset}
        collisionPadding={8}
        className="isolate z-50"
      >
        <HoverCardPrimitive.Popup
          data-slot="hover-card-content"
          className={cn(
            "w-72 origin-(--transform-origin) rounded-[var(--radius-lg)] border border-border bg-popover p-4 text-popover-foreground shadow-lg outline-none duration-100",
            "data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0",
            className,
          )}
          {...props}
        />
      </HoverCardPrimitive.Positioner>
    </HoverCardPrimitive.Portal>
  );
}

export { createHoverCardHandle, HoverCard, HoverCardContent, HoverCardTrigger };
export type { HoverCardHandle };
