import { api } from "@autopr/backend/convex/_generated/api";
import {
  agentModelKey,
  selectAgentModel,
  selectAgentReasoningEffort,
} from "@autopr/backend/convex/lib/agentModels";
import { storedAgentProvider, storedReasoningEffort, type ReasoningEffort } from "@autopr/backend/convex/lib/projectSettings";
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
  initialProvider?: string;
  initialModel?: string;
  initialReasoningEffort?: string;
}) {
  const initialHarness = storedAgentProvider(initialProvider);
  const { modelOptions, modelsLoaded } = useModelProviders(true);
  const [selectedModelChoice, setSelectedModelChoice] = useState<string | undefined>(() =>
    initialHarness && initialModel ? agentModelKey({ provider: initialHarness, modelId: initialModel }) : undefined,
  );
  const setAgentModelSelection = useMutation(api.threads.setAgentModelSelection);
  const selectedModel = useMemo(() => {
    const requested = modelOptions.find((option) => option.key === selectedModelChoice)
      ?? (initialHarness ? { provider: initialHarness, modelId: initialModel } : undefined);
    return selectAgentModel(modelOptions, requested);
  }, [initialHarness, initialModel, modelOptions, selectedModelChoice]);
  const [selectedReasoningEffortChoice, setSelectedReasoningEffortChoice] = useState<ReasoningEffort | undefined>(
    () => storedReasoningEffort(initialReasoningEffort),
  );
  const selectedReasoningEfforts = selectedModel?.reasoningEfforts ?? [];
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
