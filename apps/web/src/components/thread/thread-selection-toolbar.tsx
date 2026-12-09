import { cn } from "@autopr/ui/lib/utils";
import { MessagesSquare, Quote } from "lucide-react";
import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";


const TOOLBAR_GAP = 8;
const EDGE_GUTTER = 8;

type SelectionSnapshot = { text: string; rect: DOMRect; bounds: DOMRect };

function quoteSourceOf(node: Node | null, container: HTMLElement) {
  const element = node instanceof Element ? node : node?.parentElement;
  const source = element?.closest("[data-quote-source]");
  return source && container.contains(source) ? source : null;
}

function readSelection(container: HTMLElement): SelectionSnapshot | null {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return null;
  const source = quoteSourceOf(selection.anchorNode, container);
  if (!source || source !== quoteSourceOf(selection.focusNode, container)) return null;
  const text = selection.toString();
  if (!text.trim()) return null;
  const rect = selection.getRangeAt(0).getBoundingClientRect();
  const bounds = container.getBoundingClientRect();
  if (rect.bottom < bounds.top || rect.top > bounds.bottom) return null;
  return { text, rect, bounds };
}

function toolbarPosition(snapshot: SelectionSnapshot, size: { width: number; height: number }) {
  const { rect, bounds } = snapshot;
  const below = rect.bottom + TOOLBAR_GAP;
  const fitsBelow = below + size.height <= Math.min(bounds.bottom, window.innerHeight) - EDGE_GUTTER;
  const above = rect.top - TOOLBAR_GAP - size.height;
  const top = fitsBelow || above < bounds.top ? Math.min(below, window.innerHeight - size.height - EDGE_GUTTER) : above;
  const maxLeft = window.innerWidth - size.width - EDGE_GUTTER;
  return { top: Math.max(EDGE_GUTTER, top), left: Math.max(EDGE_GUTTER, Math.min(rect.left, maxLeft)) };
}

function useQuotableSelection(containerRef: RefObject<HTMLElement | null>) {
  const [snapshot, setSnapshot] = useState<SelectionSnapshot | null>(null);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    let pointerSelecting = false;
    const update = () => setSnapshot(readSelection(container));
    const onPointerDown = (event: PointerEvent) => {
      if (event.button !== 0) return;
      pointerSelecting = true;
      setSnapshot(null);
    };
    const onPointerUp = () => {
      if (!pointerSelecting) return;
      pointerSelecting = false;
      update();
    };
    const onSelectionChange = () => {
      if (!pointerSelecting) update();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setSnapshot(null);
    };

    container.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("pointerup", onPointerUp);
    document.addEventListener("pointercancel", onPointerUp);
    document.addEventListener("selectionchange", onSelectionChange);
    document.addEventListener("keydown", onKeyDown);
    container.addEventListener("scroll", update, true);
    window.addEventListener("resize", update);
    return () => {
      container.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("pointerup", onPointerUp);
      document.removeEventListener("pointercancel", onPointerUp);
      document.removeEventListener("selectionchange", onSelectionChange);
      document.removeEventListener("keydown", onKeyDown);
      container.removeEventListener("scroll", update, true);
      window.removeEventListener("resize", update);
    };
  }, [containerRef]);

  return [snapshot, setSnapshot] as const;
}

const actionClassName =
  "inline-flex h-8 items-center gap-1.5 rounded-[var(--radius-md)] px-2.5 text-[13px] font-medium text-foreground/90 outline-none transition-colors hover:bg-foreground/[0.08] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/45 [&_svg]:size-3.5 [&_svg]:shrink-0 [&_svg]:opacity-80";

export function ThreadSelectionToolbar({
  containerRef,
  onCite,
  onAskInSideThread,
}: {
  containerRef: RefObject<HTMLElement | null>;
  onCite: (text: string) => void;
  onAskInSideThread?: (text: string) => void;
}) {
  const [snapshot, setSnapshot] = useQuotableSelection(containerRef);
  const toolbarRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const toolbar = toolbarRef.current;
    if (!toolbar || !snapshot) return;
    const position = toolbarPosition(snapshot, { width: toolbar.offsetWidth, height: toolbar.offsetHeight });
    toolbar.style.top = `${position.top}px`;
    toolbar.style.left = `${position.left}px`;
    toolbar.style.visibility = "visible";
  }, [snapshot]);

  if (!snapshot) return null;

  const run = (action: (text: string) => void) => {
    action(snapshot.text);
    window.getSelection()?.removeAllRanges();
    setSnapshot(null);
  };

  return createPortal(
    <div
      ref={toolbarRef}
      role="toolbar"
      aria-label="Selection actions"
      style={{ visibility: "hidden" }}
      className={cn(
        "fixed z-50 flex items-center gap-0.5 rounded-[var(--radius-lg)] border border-border/80 bg-popover p-1 text-popover-foreground shadow-lg",
        "animate-in fade-in-0 zoom-in-95 duration-100 motion-reduce:animate-none",
      )}
      onPointerDown={(event) => event.preventDefault()}
    >
      <button type="button" className={actionClassName} onClick={() => run(onCite)}>
        <Quote aria-hidden="true" />
        Cite
      </button>
      {onAskInSideThread ? (
        <button type="button" className={actionClassName} onClick={() => run(onAskInSideThread)}>
          <MessagesSquare aria-hidden="true" />
          Ask in side chat
        </button>
      ) : null}
    </div>,
    document.body,
  );
}
