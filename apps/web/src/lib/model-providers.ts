import {
  getAgentModelOptions,
  HARNESS_KEYS,
  type HarnessCatalog,
  type HarnessKeyName,
} from "@autopr/backend/convex/lib/agentModels";
import { AGENT_PROVIDERS } from "@autopr/backend/convex/lib/projectSettings";
import { useQuery } from "@tanstack/react-query";
import { useAuth } from "@workos/authkit-tanstack-react-start/client";
import { useEffect, useMemo } from "react";

import { fetchJson } from "#/lib/fetch-json";

export type HarnessKeyHints = Partial<Record<HarnessKeyName, { hint: string }>>;

export type HarnessStatus = {
  keys: HarnessKeyHints;
  catalog: HarnessCatalog | null;
};

export const HARNESS_STATUS_QUERY_KEY = ["harness", "status"] as const;

function readLastStatus(key: string | undefined): HarnessStatus | undefined {
  if (!key) return undefined;
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(key) ?? "null");
    return value && typeof value === "object" && "keys" in value && "catalog" in value ? value as HarnessStatus : undefined;
  } catch {
    return undefined;
  }
}

export function useHarnessStatus(enabled: boolean) {
  const userId = useAuth().user?.id;
  const cacheKey = userId ? `autopr:harness-status:${userId}` : undefined;
  const query = useQuery({
    queryKey: [...HARNESS_STATUS_QUERY_KEY, userId],
    enabled,
    retry: false,
    staleTime: 60_000,
    placeholderData: () => readLastStatus(cacheKey),
    queryFn: () => fetchJson<HarnessStatus>("/api/harness/status", { errorMessage: "Could not load your agent keys." }),
  });
  useEffect(() => {
    if (!cacheKey || !query.data || query.isPlaceholderData) return;
    try {
      window.localStorage.setItem(cacheKey, JSON.stringify(query.data));
    } catch {
      return;
    }
  }, [cacheKey, query.data, query.isPlaceholderData]);
  return query;
}

export type ModelConnectionIssue = "missing-key" | "unavailable";

export function useModelProviders(enabled: boolean) {
  const status = useHarnessStatus(enabled);
  const keys = status.data?.keys;
  const catalog = status.data?.catalog ?? undefined;
  const harnesses = useMemo(() => AGENT_PROVIDERS.filter((harness) => keys?.[HARNESS_KEYS[harness].name]), [keys]);
  const modelOptions = useMemo(() => getAgentModelOptions(catalog, harnesses), [catalog, harnesses]);
  const issue: ModelConnectionIssue | undefined = status.isError || (status.data && !catalog)
    ? "unavailable"
    : status.data && harnesses.length === 0
      ? "missing-key"
      : undefined;

  return {
    modelOptions,
    modelsLoaded: Boolean(catalog) && !status.isPlaceholderData,
    connected: harnesses.length > 0,
    issue,
  };
}
