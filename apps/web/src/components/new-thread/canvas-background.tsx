import { useState } from "react";

import { Wallpaper } from "#/components/wallpaper";
import { useWallpaper } from "#/lib/wallpaper";

export function CanvasBackground() {
  const { key, url, missing, effect } = useWallpaper();
  const [failedUrl, setFailedUrl] = useState<string>();

  if (!key || missing || (url && url === failedUrl)) {
    return <div aria-hidden="true" className="new-thread-dots pointer-events-none absolute inset-0" />;
  }
  return url ? <Wallpaper key={key} url={url} effect={effect} onError={() => setFailedUrl(url)} /> : null;
}
