import { getAgentModelOptions, HARNESS_KEYS, parseHarnessCatalog } from "@autopr/backend/convex/lib/agentModels";
import { AGENT_PROVIDERS, type ProjectSettings, type ReasoningEffort } from "@autopr/backend/convex/lib/projectSettings";
import { useMemo, useState } from "react";

import { HarnessStatus } from "../api/schemas";
import { resolveAgentDefaults } from "../lib/agentDefaults";
import { useWebQuery } from "./useWebQuery";

export const MODEL_ISSUE_COPY = {
  "missing-key": "Add an Anthropic or OpenAI API key in Settings → Models on the web",
  unavailable: "Could not load your agent keys or the model list",
} as const;

export function useHarnessStatus() {
  return useWebQuery(["harness", "status"], "/api/harness/status", HarnessStatus, { staleTime: 60_000 });
}

export function useAgentModelChoice(savedModel: ProjectSettings["model"]) {
  const [modelChoice, setModelChoice] = useState<string>();
  const [reasoningChoice, setReasoningChoice] = useState<ReasoningEffort>();
  const status = useHarnessStatus();
  const keys = status.data?.keys;
  const catalog = status.data?.catalog;
  const harnesses = useMemo(() => AGENT_PROVIDERS.filter((harness) => keys?.[HARNESS_KEYS[harness].name]), [keys]);
  const options = useMemo(
    () => catalog ? getAgentModelOptions(parseHarnessCatalog(catalog), harnesses) : [],
    [catalog, harnesses],
  );
  const issue: keyof typeof MODEL_ISSUE_COPY | undefined = status.isError || (status.data && !catalog)
    ? "unavailable"
    : status.data && harnesses.length === 0 ? "missing-key" : undefined;
  return {
    ...resolveAgentDefaults({ savedModel, modelChoice, reasoningChoice, options }),
    connected: status.data ? harnesses.length > 0 : undefined,
    issue,
    setModelChoice,
    setReasoningChoice,
  };
}
