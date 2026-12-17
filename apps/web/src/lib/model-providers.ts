import { getAgentModelOptions, type ModelCatalog } from "@autopr/backend/convex/lib/agentModels";
import { AGENT_PROVIDERS, type AgentProvider } from "@autopr/backend/convex/lib/projectSettings";
import { useQuery } from "@tanstack/react-query";
import { useAuth } from "@workos/authkit-tanstack-react-start/client";
import { useEffect, useMemo } from "react";

import { fetchJson } from "#/lib/fetch-json";

export type HarnessKeyHints = Partial<Record<AgentProvider, { hint: string }>>;

export type HarnessStatus = {
  keys: HarnessKeyHints;
  chatgptLogin?: boolean;
  chatgptAccount?: string;
  chatgptAccounts?: { clientId: string; label: string }[];
  chatgpt?: "available" | "connected" | "standby" | "unavailable" | "limited";
  catalog: ModelCatalog | null;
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

export function useHarnessStatus(enabled: boolean, staleTime = 60_000) {
  const userId = useAuth().user?.id;
  const cacheKey = userId ? `autopr:model-status:${userId}` : undefined;
  const query = useQuery({
    queryKey: [...HARNESS_STATUS_QUERY_KEY, userId],
    enabled,
    retry: false,
    staleTime,
    placeholderData: () => readLastStatus(cacheKey),
    queryFn: () => fetchJson<HarnessStatus>("/api/harness/status", { errorMessage: "Could not load your model providers." }),
  });
  useEffect(() => {
    if (!cacheKey || !query.data || query.isPlaceholderData) return;
    try {
      const { keys, catalog, chatgpt } = query.data;
      window.localStorage.setItem(cacheKey, JSON.stringify({ keys, catalog, chatgpt }));
    } catch {
      return;
    }
  }, [cacheKey, query.data, query.isPlaceholderData]);
  return query;
}

export type ModelConnectionIssue = "missing-key" | "unavailable" | "plan-limit";

export function useModelProviders(enabled: boolean) {
  const status = useHarnessStatus(enabled);
  const keys = status.data?.keys;
  const catalog = status.data?.catalog ?? undefined;
  const plan = status.data?.chatgpt;
  const providers = useMemo(() => AGENT_PROVIDERS.filter((provider) => {
    if (provider !== "openai" || !plan || plan === "available" || plan === "standby") return keys?.[provider];
    return plan === "connected";
  }), [keys, plan]);
  const modelOptions = useMemo(() => getAgentModelOptions(catalog, providers), [catalog, providers]);
  const issue: ModelConnectionIssue | undefined = status.isError || (status.data && !catalog) || (plan === "unavailable" && !modelOptions.length)
    ? "unavailable"
    : status.data && providers.length === 0
      ? plan === "limited" ? "plan-limit" : "missing-key"
      : undefined;

  return {
    modelOptions,
    modelsLoaded: Boolean(catalog) && !status.isPlaceholderData,
    connected: providers.length > 0,
    issue,
  };
}
