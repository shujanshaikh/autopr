import { getAgentModelOptions } from "@autopr/backend/convex/lib/agentModels";
import { useQuery } from "@tanstack/react-query";
import type { Effect } from "effect";
import { useEffect, useMemo, useState } from "react";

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

const LAST_STATUS_KEY = "autopr:model-providers";

type ProviderStatus = { connected: false } | { connected: true; models?: string[] };
type LastStatus = { codex: ProviderStatus; grok: ProviderStatus };

const providerStatus = (status: CodexStatus | GrokStatus): ProviderStatus =>
  status.connected ? { connected: true, models: status.models ? [...status.models] : undefined } : { connected: false };

function readLastStatus(): LastStatus | undefined {
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(LAST_STATUS_KEY) ?? "null");
    return value && typeof value === "object" && "codex" in value && "grok" in value ? value as LastStatus : undefined;
  } catch {
    return undefined;
  }
}

export function useModelProviders(enabled: boolean) {
  const codexStatusQuery = useCodexStatus(enabled);
  const grokStatusQuery = useGrokStatus(enabled);
  const [lastStatus] = useState(readLastStatus);
  const codexStatus = codexStatusQuery.data ? providerStatus(codexStatusQuery.data) : codexStatusQuery.isPending ? lastStatus?.codex : undefined;
  const grokStatus = grokStatusQuery.data ? providerStatus(grokStatusQuery.data) : grokStatusQuery.isPending ? lastStatus?.grok : undefined;
  useEffect(() => {
    if (!codexStatusQuery.data || !grokStatusQuery.data) return;
    try {
      window.localStorage.setItem(LAST_STATUS_KEY, JSON.stringify({
        codex: providerStatus(codexStatusQuery.data),
        grok: providerStatus(grokStatusQuery.data),
      } satisfies LastStatus));
    } catch {
      return;
    }
  }, [codexStatusQuery.data, grokStatusQuery.data]);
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
    modelsLoaded: codexModels !== undefined && grokModels !== undefined,
    connected,
    issue,
  };
}
