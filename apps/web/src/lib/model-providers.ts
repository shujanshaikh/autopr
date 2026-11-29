import { getAgentModelOptions } from "@autopr/backend/convex/lib/agentModels";
import { useQuery } from "@tanstack/react-query";
import type { Effect } from "effect";
import { useMemo } from "react";

import type { getAnthropicConnectionStatus } from "#/lib/anthropic-model-server";
import type { getCodexConnectionStatus } from "#/lib/codex-auth-server";
import { fetchJson } from "#/lib/fetch-json";
import type { getAuthenticatedGrokConnectionStatus } from "#/lib/grok-auth-server";

export type CodexStatus = Effect.Success<ReturnType<typeof getCodexConnectionStatus>>;
export type GrokStatus = Effect.Success<typeof getAuthenticatedGrokConnectionStatus>;
export type AnthropicStatus = Effect.Success<typeof getAnthropicConnectionStatus>;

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

export function useAnthropicStatus(enabled: boolean) {
  return useQuery({
    queryKey: ["anthropic", "status"],
    enabled,
    retry: false,
    queryFn: () => fetchJson<AnthropicStatus>("/api/anthropic/status"),
  });
}

export type ModelConnectionIssue = "disconnected" | "unavailable";

export function useModelProviders(enabled: boolean) {
  const codexStatusQuery = useCodexStatus(enabled);
  const grokStatusQuery = useGrokStatus(enabled);
  const anthropicStatusQuery = useAnthropicStatus(enabled);
  const codexModels = codexStatusQuery.data?.connected ? codexStatusQuery.data.models : undefined;
  const grokModels = grokStatusQuery.data?.connected ? grokStatusQuery.data.models : undefined;
  const claudeModels = anthropicStatusQuery.data?.connected ? anthropicStatusQuery.data.models : undefined;
  const modelOptions = useMemo(
    () => getAgentModelOptions({ codexModels, grokModels, claudeModels }),
    [codexModels, grokModels, claudeModels],
  );
  const statusQueries = [codexStatusQuery, grokStatusQuery, anthropicStatusQuery];
  const connected = statusQueries.some((query) => query.data?.connected === true);
  const issue: ModelConnectionIssue | undefined =
    !connected && statusQueries.some((query) => query.isError)
      ? "unavailable"
      : statusQueries.every((query) => query.data?.connected === false)
        ? "disconnected"
        : undefined;

  return {
    modelOptions,
    modelsLoaded: statusQueries.every((query) => query.data !== undefined),
    connected,
    issue,
  };
}
