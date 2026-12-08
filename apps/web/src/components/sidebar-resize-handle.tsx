import { useSidebar } from "@autopr/ui/components/sidebar";
import { useCallback, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";

const STORAGE_KEY = "autopr.sidebarWidth";
const DEFAULT_WIDTH = 288;
const MIN_WIDTH = 220;
const MAX_WIDTH = 480;
const KEYBOARD_STEP = 16;

const clampWidth = (width: number) => Math.round(Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, width)));

export const sidebarWidthValue = (width: number) => `min(${width}px, 45vw)`;

function readStoredWidth() {
  try {
    const stored = Number(window.localStorage.getItem(STORAGE_KEY));
    return stored > 0 ? clampWidth(stored) : DEFAULT_WIDTH;
  } catch {
    return DEFAULT_WIDTH;
  }
}

export function useSidebarWidth() {
  const [width, setWidth] = useState(readStoredWidth);
  const changeWidth = useCallback((next: number) => {
    const clamped = clampWidth(next);
    setWidth(clamped);
    try {
      window.localStorage.setItem(STORAGE_KEY, String(clamped));
    } catch {
      return;
    }
  }, []);
  return [width, changeWidth] as const;
}

export function SidebarResizeHandle({ width, onWidthChange }: { width: number; onWidthChange: (width: number) => void }) {
  const { state } = useSidebar();
  const drag = useRef<{ offset: number; width?: number }>(undefined);

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const { currentTarget } = event;
    currentTarget.setPointerCapture(event.pointerId);
    drag.current = { offset: event.clientX - currentTarget.getBoundingClientRect().right };
    currentTarget.parentElement?.setAttribute("data-sidebar-resizing", "");
  };

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (!drag.current) return;
    drag.current.width = clampWidth(event.clientX - drag.current.offset);
    event.currentTarget.parentElement?.style.setProperty("--sidebar-width", sidebarWidthValue(drag.current.width));
  };

  const handleDragEnd = (event: PointerEvent<HTMLDivElement>) => {
    const dragged = drag.current?.width;
    drag.current = undefined;
    event.currentTarget.parentElement?.removeAttribute("data-sidebar-resizing");
    if (dragged !== undefined) onWidthChange(dragged);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.key === "ArrowLeft" ? -KEYBOARD_STEP : event.key === "ArrowRight" ? KEYBOARD_STEP : 0;
    if (!step) return;
    event.preventDefault();
    onWidthChange(event.currentTarget.getBoundingClientRect().right + step);
  };

  if (state === "collapsed") return null;

  return (
    <div
      role="separator"
      tabIndex={0}
      aria-label="Resize sidebar"
      aria-orientation="vertical"
      aria-valuemin={MIN_WIDTH}
      aria-valuemax={MAX_WIDTH}
      aria-valuenow={width}
      title="Drag to resize, double-click to reset"
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onLostPointerCapture={handleDragEnd}
      onDoubleClick={() => onWidthChange(DEFAULT_WIDTH)}
      onKeyDown={handleKeyDown}
      className="group/resize fixed inset-y-0 left-(--sidebar-width) z-20 hidden w-2 -translate-x-full cursor-col-resize touch-none outline-none md:block"
    >
      <span
        aria-hidden="true"
        className="absolute inset-y-4 left-1/2 w-0.5 -translate-x-1/2 rounded-full transition-colors group-hover/resize:bg-foreground/20 group-focus-visible/resize:bg-ring group-active/resize:bg-foreground/35"
      />
    </div>
  );
}
