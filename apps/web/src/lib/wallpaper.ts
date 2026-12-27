import { api } from "@autopr/backend/convex/_generated/api";
import { useQuery } from "convex/react";

import { useSignedIn } from "#/lib/signed-in";

export function useWallpaper() {
  const isAuthenticated = useSignedIn();
  const settings = useQuery(api.userSettings.get, isAuthenticated ? {} : "skip");
  const key = settings?.activeWallpaperKey ?? undefined;
  const url = useQuery(api.wallpapers.url, key ? { key } : "skip");
  return { key, url: url ?? undefined, missing: url === null, effect: settings?.wallpaperEffect ?? "none" };
}
