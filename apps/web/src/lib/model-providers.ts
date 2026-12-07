import { getAgentModelOptions, type ModelCatalog } from "@autopr/backend/convex/lib/agentModels";
import { AGENT_PROVIDERS, type AgentProvider } from "@autopr/backend/convex/lib/projectSettings";
import { useQuery } from "@tanstack/react-query";
import { useAuth } from "@workos/authkit-tanstack-react-start/client";
import { useEffect, useMemo } from "react";

import { fetchJson } from "#/lib/fetch-json";

export type HarnessKeyHints = Partial<Record<AgentProvider, { hint: string }>>;

export type HarnessStatus = {
  keys: HarnessKeyHints;
  catalog: ModelCatalog | null;
};

export const HARNESS_STATUS_QUERY_KEY = ["harness", "status"] as const;

function readLastStatus(key: string | undefined): HarnessStatus | undefined {
  if (!key) return undefined;
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(key) ?? "null");
    if (!value || typeof value !== "object" || !("keys" in value) || !("catalog" in value)) return undefined;
    const { catalog } = value;
    const current = catalog === null || (typeof catalog === "object" && AGENT_PROVIDERS.every((provider) => provider in catalog));
    return current ? value as HarnessStatus : undefined;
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
  const providers = useMemo(() => AGENT_PROVIDERS.filter((provider) => keys?.[provider]), [keys]);
  const modelOptions = useMemo(() => getAgentModelOptions(catalog, providers), [catalog, providers]);
  const issue: ModelConnectionIssue | undefined = status.isError || (status.data && !catalog)
    ? "unavailable"
    : status.data && providers.length === 0
      ? "missing-key"
      : undefined;

  return {
    modelOptions,
    modelsLoaded: Boolean(catalog) && !status.isPlaceholderData,
    connected: providers.length > 0,
    issue,
  };
}
