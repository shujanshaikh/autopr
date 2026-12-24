// @vitest-environment jsdom

import { getAgentModelOptions, parseModelCatalog, selectAgentReasoningEffort } from "@autopr/backend/convex/lib/agentModels";
import type { ReasoningEffort } from "@autopr/backend/convex/lib/projectSettings";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { AgentModelPicker } from "./agent-model-picker";

vi.mock("#/lib/favorite-models", () => ({
  useFavoriteModels: () => ({ favoriteKeys: [], toggleFavorite: vi.fn() }),
}));

const models = getAgentModelOptions(parseModelCatalog({
  codex: {
    default: "gpt-a",
    models: [
      { id: "gpt-a", label: "GPT A", credentialIds: ["openai-api-key"], reasoningEffort: { supported: ["low", "medium", "high"], default: "medium" } },
      { id: "gpt-b", label: "GPT B", credentialIds: ["openai-api-key"], reasoningEffort: { supported: ["low", "medium", "high", "xhigh"], default: "high" } },
    ],
  },
}));

const selections: { model: string; reasoning: ReasoningEffort | undefined }[] = [];

function Harness() {
  const [modelKey, setModelKey] = useState(models[0]!.key);
  const [reasoningChoice, setReasoningChoice] = useState<ReasoningEffort>();
  const model = models.find((option) => option.key === modelKey);
  const reasoning = selectAgentReasoningEffort(model, reasoningChoice);
  selections.push({ model: modelKey, reasoning });
  return (
    <AgentModelPicker
      models={models}
      value={modelKey}
      onValueChange={setModelKey}
      reasoning={{ efforts: model?.reasoningEfforts ?? [], value: reasoning, onValueChange: setReasoningChoice }}
    />
  );
}

vi.stubGlobal("ResizeObserver", class {
  observe() {}
  unobserve() {}
  disconnect() {}
});
Element.prototype.scrollIntoView = () => {};

function openPicker() {
  fireEvent.click(screen.getByRole("button", { name: /Choose model/ }));
}

afterEach(() => {
  cleanup();
  selections.length = 0;
});

describe("AgentModelPicker", () => {
  it("shortens a long list and finds the rest by searching", async () => {
    const many = getAgentModelOptions({
      openai: { defaultModel: "lab/model-0", models: Array.from({ length: 300 }, (_, index) => ({ id: `lab/model-${index}`, label: `Model ${index}`, reasoningEfforts: [] })) },
    });
    render(<AgentModelPicker models={many} value="openai:lab/model-200" onValueChange={() => {}} />);
    openPicker();
    expect(await screen.findAllByRole("option")).toHaveLength(13);
    expect(screen.getByRole("option", { name: "Model 200" })).toBeTruthy();
    expect(screen.getByText("Search to find 287 more")).toBeTruthy();

    fireEvent.change(screen.getByPlaceholderText("Search models"), { target: { value: "model 299" } });
    expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual(["Model 299"]);
    expect(screen.queryByText(/Search to find/)).toBeNull();
  });

  it("stays open after choosing a model so its reasoning can be set", async () => {
    render(<Harness />);
    openPicker();

    await act(async () => fireEvent.click(await screen.findByRole("option", { name: /GPT B/ })));
    expect(selections.at(-1)).toEqual({ model: models[1]!.key, reasoning: "medium" });
    expect(screen.getByRole("region", { name: "GPT B details" })).toBeTruthy();

    await act(async () => fireEvent.click(screen.getByRole("radio", { name: "Extra high" })));
    expect(selections.at(-1)).toEqual({ model: models[1]!.key, reasoning: "xhigh" });
    expect(screen.getByRole("radio", { name: "Extra high" }).getAttribute("aria-checked")).toBe("true");
  });

  it("shows a model's reasoning before it is chosen and chooses it with the level picked", async () => {
    render(<Harness />);
    openPicker();

    await act(async () => fireEvent.keyDown(await screen.findByRole("option", { name: /GPT A/ }), { key: "ArrowDown" }));
    expect(screen.getByRole("region", { name: "GPT B details" })).toBeTruthy();
    expect(screen.getByRole("radio", { name: "Medium" }).getAttribute("aria-checked")).toBe("true");
    expect(selections.at(-1)).toEqual({ model: models[0]!.key, reasoning: "medium" });

    await act(async () => fireEvent.click(screen.getByRole("radio", { name: "Low" })));
    expect(selections.at(-1)).toEqual({ model: models[1]!.key, reasoning: "low" });
    expect(screen.getByRole("button", { name: /currently GPT B with Low reasoning/ })).toBeTruthy();
  });
});
