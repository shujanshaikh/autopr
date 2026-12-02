import { useMemo } from "react";

import {
  formatReasoningEffort,
  HARNESS_LABELS,
  type AgentModelOption,
} from "@autopr/backend/convex/lib/agentModels";
import { type ReasoningEffort } from "@autopr/backend/convex/lib/projectSettings";
import { MenuSheet, type MenuAnchor, type MenuOption } from "./MenuSheet";

const AUTO_MODEL_ID = "auto";

export function ModelMenu({
  visible,
  models,
  selectedModel,
  anchor,
  onSelectModel,
  onClose,
}: {
  visible: boolean;
  models: readonly AgentModelOption[];
  selectedModel: string | undefined;
  anchor?: MenuAnchor | null;
  onSelectModel: (model: string) => void;
  onClose: () => void;
}) {
  const options = useMemo<MenuOption[]>(() => {
    if (models.length === 0) {
      return [{ id: AUTO_MODEL_ID, label: "Auto model", selected: true }];
    }
    return models.map((model) => ({
      id: model.key,
      label: `${model.label} · ${HARNESS_LABELS[model.provider]}`,
      selected: model.key === selectedModel,
    }));
  }, [models, selectedModel]);

  return (
    <MenuSheet
      anchor={anchor}
      onClose={onClose}
      onSelect={(id) => {
        if (id === AUTO_MODEL_ID && models.length === 0) return;
        onSelectModel(id);
      }}
      options={options}
      title="Model"
      visible={visible}
    />
  );
}

export function ReasoningMenu({
  visible,
  efforts,
  defaultEffort,
  selectedEffort,
  anchor,
  onSelectEffort,
  onClose,
}: {
  visible: boolean;
  efforts: readonly ReasoningEffort[];
  defaultEffort: ReasoningEffort | undefined;
  selectedEffort: ReasoningEffort | undefined;
  anchor?: MenuAnchor | null;
  onSelectEffort: (effort: ReasoningEffort) => void;
  onClose: () => void;
}) {
  const options = useMemo<MenuOption[]>(
    () => efforts.map((effort) => ({
      id: effort,
      label: effort === defaultEffort
        ? `${formatReasoningEffort(effort)} (default)`
        : formatReasoningEffort(effort),
      selected: effort === selectedEffort,
    })),
    [defaultEffort, efforts, selectedEffort],
  );

  return (
    <MenuSheet
      anchor={anchor}
      onClose={onClose}
      onSelect={(id) => onSelectEffort(id as ReasoningEffort)}
      options={options}
      title="Reasoning"
      visible={visible}
    />
  );
}
