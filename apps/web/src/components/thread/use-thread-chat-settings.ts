import { api } from "@autopr/backend/convex/_generated/api";
import {
  agentModelKey,
  getAgentContextLimit,
  selectAgentModel,
  selectAgentReasoningEffort,
} from "@autopr/backend/convex/lib/agentModels";
import type { CodexReasoningEffort } from "@autopr/backend/convex/lib/codexModels";
import { getProjectReasoningEfforts, type AgentProvider } from "@autopr/backend/convex/lib/projectSettings";
import { useMutation } from "convex/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useModelProviders } from "#/lib/model-providers";
import type { AgentChatClientInput } from "#/lib/trigger-agent-contract";

export function useThreadModelSelection({
  threadId,
  initialProvider,
  initialModel,
  initialReasoningEffort,
}: {
  threadId: string;
  initialProvider?: AgentProvider;
  initialModel?: string;
  initialReasoningEffort?: CodexReasoningEffort;
}) {
  const { modelOptions, modelsLoaded } = useModelProviders(true);
  const [selectedModelChoice, setSelectedModelChoice] = useState<string | undefined>(() =>
    initialProvider && initialModel ? agentModelKey({ provider: initialProvider, modelId: initialModel }) : undefined,
  );
  const setAgentModelSelection = useMutation(api.threads.setAgentModelSelection);
  const selectedModel = useMemo(() => {
    const requested = modelOptions.find((option) => option.key === selectedModelChoice)
      ?? (initialModel ? { provider: initialProvider ?? "openai-codex" as const, modelId: initialModel } : undefined);
    return selectAgentModel(modelOptions, requested);
  }, [initialModel, initialProvider, modelOptions, selectedModelChoice]);
  const [selectedReasoningEffortChoice, setSelectedReasoningEffortChoice] = useState<CodexReasoningEffort | undefined>(
    initialReasoningEffort,
  );
  const selectedReasoningEfforts = useMemo(() => getProjectReasoningEfforts(selectedModel), [selectedModel]);
  const selectedReasoningEffort = selectAgentReasoningEffort(selectedModel, selectedReasoningEffortChoice);

  const handleModelSelectionChange = useCallback((value: string) => {
    const model = modelOptions.find((option) => option.key === value);
    if (!model) return;

    setSelectedModelChoice(value);
    void setAgentModelSelection({
      threadId,
      provider: model.provider,
      model: model.modelId,
    }).catch((selectionError) => {
      console.error("Could not save the thread model selection", selectionError);
    });
  }, [modelOptions, setAgentModelSelection, threadId]);

  const sessionClientData = useMemo<AgentChatClientInput>(
    () => ({
      ...(selectedModel ? { provider: selectedModel.provider, model: selectedModel.modelId } : {}),
      ...(selectedReasoningEffort ? { reasoningEffort: selectedReasoningEffort } : {}),
    }),
    [selectedModel, selectedReasoningEffort],
  );

  useEffect(() => {
    if (
      selectedModelChoice &&
      modelsLoaded &&
      !modelOptions.some((option) => option.key === selectedModelChoice)
    ) {
      setSelectedModelChoice(undefined);
    }
  }, [modelsLoaded, modelOptions, selectedModelChoice]);

  return {
    modelOptions,
    selectedModel,
    selectedModelKey: selectedModel ? agentModelKey(selectedModel) : "",
    selectedModelContextLimit: getAgentContextLimit(selectedModel),
    selectedReasoningEfforts,
    selectedReasoningEffort,
    setSelectedReasoningEffortChoice,
    handleModelSelectionChange,
    sessionClientData,
  };
}

export function useDemoRecordingToggle({
  threadId,
  demoEnabled,
  demoRecordingExperimentEnabled,
}: {
  threadId: string;
  demoEnabled?: boolean;
  demoRecordingExperimentEnabled: boolean;
}) {
  const [pendingDemoEnabled, setPendingDemoEnabled] = useState<boolean | undefined>();
  const [demoSaving, setDemoSaving] = useState(false);
  const pendingDemoSaveRef = useRef<Promise<boolean> | null>(null);
  const setDemoEnabled = useMutation(api.threads.setDemoEnabled);

  const toggleDemoEnabled = useCallback(async () => {
    const optimisticDemoEnabled = pendingDemoEnabled ?? Boolean(demoEnabled);

    if (!demoRecordingExperimentEnabled && !optimisticDemoEnabled) {
      return;
    }

    const nextDemoEnabled = !optimisticDemoEnabled;
    setPendingDemoEnabled(nextDemoEnabled);
    setDemoSaving(true);

    const savePromise = setDemoEnabled({ threadId, demoEnabled: nextDemoEnabled })
      .then(() => true)
      .catch((toggleError) => {
        setPendingDemoEnabled(undefined);
        console.error("Failed to update demo mode", toggleError);
        return false;
      });
    pendingDemoSaveRef.current = savePromise;

    try {
      await savePromise;
    } finally {
      if (pendingDemoSaveRef.current === savePromise) {
        pendingDemoSaveRef.current = null;
      }
      setDemoSaving(false);
    }
  }, [demoRecordingExperimentEnabled, pendingDemoEnabled, setDemoEnabled, demoEnabled, threadId]);

  return {
    optimisticDemoEnabled: pendingDemoEnabled ?? Boolean(demoEnabled),
    demoSaving,
    toggleDemoEnabled,
    pendingDemoSaveRef,
  };
}
