import { type PilotFace as Face, DEFAULT_PILOT_FACE, isPilotFace } from "@autopr/shared/pilot";
import { cn } from "@autopr/ui/lib/utils";
import { Compass, Flag, Globe, type LucideIcon, Map as MapIcon, Navigation, Plane, Radar, Rocket } from "lucide-react";
import type { CSSProperties } from "react";

const FACE_ICONS: Record<Face, LucideIcon> = {
  plane: Plane,
  compass: Compass,
  navigation: Navigation,
  radar: Radar,
  rocket: Rocket,
  globe: Globe,
  flag: Flag,
  map: MapIcon,
};

export function pilotHue(name: string) {
  let hash = 0;
  for (const char of name) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return hash % 360;
}

export function PilotFace({
  face,
  name,
  className,
}: {
  face: string | undefined;
  name: string;
  className?: string;
}) {
  const Icon = FACE_ICONS[isPilotFace(face) ? face : DEFAULT_PILOT_FACE];
  return (
    <span
      aria-hidden="true"
      style={{ "--face-hue": pilotHue(name) } as CSSProperties}
      className={cn(
        "inline-flex size-5 shrink-0 items-center justify-center rounded-[6px] bg-[oklch(0.6_0.12_var(--face-hue)/0.16)] text-[oklch(0.48_0.14_var(--face-hue))] dark:text-[oklch(0.8_0.1_var(--face-hue))]",
        className,
      )}
    >
      <Icon className="size-[62%]" strokeWidth={2.1} />
    </span>
  );
}
