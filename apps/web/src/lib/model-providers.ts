import { useMemo } from "react";

import { getAgentModelOptions } from "#/lib/agent-models";
import { useCodexStatus } from "#/lib/codex-status";
import { useGrokStatus } from "#/lib/grok-status";

export type ModelConnectionIssue = "disconnected" | "unavailable";

/**
 * The models the user can prompt with across ChatGPT and Grok. `issue` explains
 * why no provider is usable; `modelsLoaded` turns true once both lists arrived.
 */
export function useModelProviders(enabled: boolean) {
  const codexStatusQuery = useCodexStatus(enabled);
  const grokStatusQuery = useGrokStatus(enabled);
  const codexModels = codexStatusQuery.data?.models;
  const grokModels = grokStatusQuery.data?.models;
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
