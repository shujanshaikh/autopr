import { api } from "@autopr/backend/convex/_generated/api";
import { userPreferencesFrom, type UserPreferences } from "@autopr/backend/convex/lib/userPreferences";
import { useMutation, useQuery } from "convex/react";
import { useCallback, useMemo } from "react";

import { useSignedIn } from "#/lib/signed-in";

export function useUserPreferences() {
  const isAuthenticated = useSignedIn();
  const settings = useQuery(api.userSettings.get, isAuthenticated ? {} : "skip");
  const setPreferences = useMutation(api.userSettings.setPreferences).withOptimisticUpdate((store, patch) => {
    const current = store.getQuery(api.userSettings.get, {});
    if (current) store.setQuery(api.userSettings.get, {}, { ...current, ...patch });
  });

  const preferences = useMemo(() => userPreferencesFrom(settings), [settings]);
  const update = useCallback((patch: Partial<UserPreferences>) => setPreferences(patch), [setPreferences]);

  return { preferences, loaded: settings !== undefined, update };
}
