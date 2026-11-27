import { getAgentModelOptions } from "@autopr/backend/convex/lib/agentModels";
import { useQuery } from "@tanstack/react-query";
import type { Effect } from "effect";
import { useMemo } from "react";

import type { getCodexConnectionStatus } from "#/lib/codex-auth-server";
import { fetchJson } from "#/lib/fetch-json";
import type { getAuthenticatedGrokConnectionStatus } from "#/lib/grok-auth-server";

/** GET /api/codex/status */
export type CodexStatus = Effect.Success<ReturnType<typeof getCodexConnectionStatus>>;
/** GET /api/grok/status */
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

/**
 * The models the user can prompt with across ChatGPT and Grok. `issue` explains
 * why no provider is usable; `modelsLoaded` turns true once both lists arrived.
 */
export function useModelProviders(enabled: boolean) {
  const codexStatusQuery = useCodexStatus(enabled);
  const grokStatusQuery = useGrokStatus(enabled);
  const codexModels = codexStatusQuery.data?.connected ? codexStatusQuery.data.models : undefined;
  const grokModels = grokStatusQuery.data?.connected ? grokStatusQuery.data.models : undefined;
  const modelOptions = useMemo(
    () => getAgentModelOptions({ codexModels, grokModels }),
    [codexModels, grokModels],
  );
  const connected = codexStatusQuery.data?.connected === true || grokStatusQuery.data?.connected === true;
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
