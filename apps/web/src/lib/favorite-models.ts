import { api } from "@autopr/backend/convex/_generated/api";
import { useMutation, useQuery } from "convex/react";
import { useCallback } from "react";

import { useSignedIn } from "#/lib/signed-in";

const NO_FAVORITES: readonly string[] = [];

export function useFavoriteModels() {
  const isAuthenticated = useSignedIn();
  const settings = useQuery(api.userSettings.get, isAuthenticated ? {} : "skip");
  const setFavoriteModel = useMutation(api.userSettings.setFavoriteModel).withOptimisticUpdate((store, args) => {
    const current = store.getQuery(api.userSettings.get, {});
    if (!current) return;
    const others = current.favoriteModelKeys.filter((key) => key !== args.modelKey);
    store.setQuery(api.userSettings.get, {}, {
      ...current,
      favoriteModelKeys: args.favorite ? [...others, args.modelKey] : others,
    });
  });

  const toggleFavorite = useCallback((modelKey: string, favorite: boolean) => {
    void setFavoriteModel({ modelKey, favorite });
  }, [setFavoriteModel]);

  return {
    favoriteKeys: settings?.favoriteModelKeys ?? NO_FAVORITES,
    toggleFavorite,
  };
}
