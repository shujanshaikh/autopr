import { getAgentModelOptions } from "@autopr/backend/convex/lib/agentModels";
import { useQuery } from "@tanstack/react-query";
import type { Effect } from "effect";
import { useAuth } from "@workos/authkit-tanstack-react-start/client";
import { useEffect, useMemo } from "react";

import type { getCodexConnectionStatus } from "#/lib/codex-auth-server";
import { fetchJson } from "#/lib/fetch-json";
import type { getAuthenticatedGrokConnectionStatus } from "#/lib/grok-auth-server";

export type CodexStatus = Effect.Success<ReturnType<typeof getCodexConnectionStatus>>;
export type GrokStatus = Effect.Success<typeof getAuthenticatedGrokConnectionStatus>;

export function useCodexStatus(enabled: boolean) {
  return useQuery({
    queryKey: ["codex", "status"],
    enabled,
    retry: false,
    queryFn: () => fetchJson<CodexStatus>("/api/codex/status"),
  });
}

export function useGrokStatus(enabled: boolean) {
  return useQuery({
    queryKey: ["grok", "status"],
    enabled,
    retry: false,
    queryFn: () => fetchJson<GrokStatus>("/api/grok/status"),
  });
}

export type ModelConnectionIssue = "disconnected" | "unavailable";

type ProviderStatus = { connected: false } | { connected: true; models?: string[] };

const providerStatus = (status: CodexStatus | GrokStatus): ProviderStatus =>
  status.connected ? { connected: true, models: status.models ? [...status.models] : undefined } : { connected: false };

function readLastStatus(key: string | undefined): ProviderStatus | undefined {
  if (!key) return undefined;
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(key) ?? "null");
    return value && typeof value === "object" && "connected" in value ? value as ProviderStatus : undefined;
  } catch {
    return undefined;
  }
}

function useLastKnownStatus(
  query: { data?: CodexStatus | GrokStatus; isPending: boolean },
  provider: "codex" | "grok",
  userId: string | undefined,
) {
  const key = userId ? `autopr:model-provider:${provider}:${userId}` : undefined;
  const last = useMemo(() => readLastStatus(key), [key]);
  useEffect(() => {
    if (!key || !query.data) return;
    try {
      window.localStorage.setItem(key, JSON.stringify(providerStatus(query.data)));
    } catch {
      return;
    }
  }, [key, query.data]);
  return query.data ? providerStatus(query.data) : query.isPending ? last : undefined;
}

export function useModelProviders(enabled: boolean) {
  const userId = useAuth().user?.id;
  const codexStatusQuery = useCodexStatus(enabled);
  const grokStatusQuery = useGrokStatus(enabled);
  const codexStatus = useLastKnownStatus(codexStatusQuery, "codex", userId);
  const grokStatus = useLastKnownStatus(grokStatusQuery, "grok", userId);
  const codexModels = codexStatus?.connected ? codexStatus.models : undefined;
  const grokModels = grokStatus?.connected ? grokStatus.models : undefined;
  const modelOptions = useMemo(
    () => getAgentModelOptions({ codexModels, grokModels }),
    [codexModels, grokModels],
  );
  const connected = codexStatus?.connected === true || grokStatus?.connected === true;
  const issue: ModelConnectionIssue | undefined =
    !connected && (codexStatusQuery.isError || grokStatusQuery.isError)
      ? "unavailable"
      : codexStatusQuery.data?.connected === false && grokStatusQuery.data?.connected === false
        ? "disconnected"
        : undefined;

  return {
    modelOptions,
    modelsLoaded: Boolean(codexStatusQuery.data?.connected && codexStatusQuery.data.models)
      && Boolean(grokStatusQuery.data?.connected && grokStatusQuery.data.models),
    connected,
    issue,
  };
}
