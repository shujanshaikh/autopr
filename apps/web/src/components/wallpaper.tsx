import type { WallpaperEffect } from "@autopr/backend/convex/lib/userPreferences";
import { cn } from "@autopr/ui/lib/utils";
import { useState } from "react";

const DITHER_LEVELS = "0 0.33 0.67 1";

export function Wallpaper({ url, effect, onError }: { url: string; effect: WallpaperEffect; onError?: () => void }) {
  const [loaded, setLoaded] = useState(false);

  return (
    <div
      aria-hidden="true"
      className={cn(
        "pointer-events-none absolute inset-0 overflow-hidden transition-opacity duration-300 motion-reduce:transition-none",
        loaded ? "opacity-100" : "opacity-0",
      )}
    >
      {effect === "dither" ? (
        <svg className="absolute size-0">
          <filter id="wallpaper-dither" colorInterpolationFilters="sRGB">
            <feComponentTransfer>
              <feFuncR type="discrete" tableValues={DITHER_LEVELS} />
              <feFuncG type="discrete" tableValues={DITHER_LEVELS} />
              <feFuncB type="discrete" tableValues={DITHER_LEVELS} />
            </feComponentTransfer>
          </filter>
        </svg>
      ) : null}
      <div className="wallpaper absolute inset-0 overflow-hidden" data-effect={effect}>
        <img src={url} alt="" className="wallpaper-image" onLoad={() => setLoaded(true)} onError={onError} />
      </div>
      <div className="wallpaper-scrim absolute inset-0" />
    </div>
  );
}
