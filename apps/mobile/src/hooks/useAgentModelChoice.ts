import type { CodexReasoningEffort } from "@autopr/backend/convex/lib/codexModels";
import type { ProjectSettings } from "@autopr/backend/convex/lib/projectSettings";
import { useState } from "react";

import { resolveAgentDefaults } from "../lib/agentDefaults";
import { ProviderStatus } from "../api/schemas";
import { useWebQuery } from "./useWebQuery";

export function useAgentModelChoice(savedModel: ProjectSettings["model"]) {
  const [modelChoice, setModelChoice] = useState<string>();
  const [reasoningChoice, setReasoningChoice] = useState<CodexReasoningEffort>();
  const codex = useWebQuery(["codex", "status"], "/api/codex/status", ProviderStatus, { staleTime: 60_000 });
  const defaults = resolveAgentDefaults({
    savedModel,
    modelChoice,
    reasoningChoice,
    codexModels: codex.data?.models,
  });
  const grok = useWebQuery(["grok", "status"], "/api/grok/status", ProviderStatus, {
    enabled: defaults.provider === "xai",
    staleTime: 60_000,
  });
  return {
    ...defaults,
    connected: defaults.provider === "xai" ? grok.data?.connected : codex.data?.connected,
    setModelChoice,
    setReasoningChoice,
  };
}
