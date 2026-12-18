import { cn } from "@autopr/ui/lib/utils";
import type { ReactNode } from "react";

export function TileRadio({
  name,
  label,
  checked,
  onSelect,
  className,
  children,
}: {
  name: string;
  label: string;
  checked: boolean;
  onSelect: () => void;
  className?: string;
  children: ReactNode;
}) {
  return (
    <label className={cn("group flex min-w-0 cursor-pointer flex-col items-center gap-1.5", className)}>
      <input type="radio" name={name} checked={checked} onChange={onSelect} className="peer sr-only" />
      <span className="relative block w-full overflow-hidden rounded-md border border-border/80 transition-colors peer-not-checked:group-hover:border-foreground/30 peer-checked:border-primary peer-checked:ring-1 peer-checked:ring-primary peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-foreground">
        {children}
      </span>
      <span className="max-w-full truncate text-xs text-muted-foreground peer-checked:text-foreground">{label}</span>
    </label>
  );
}
