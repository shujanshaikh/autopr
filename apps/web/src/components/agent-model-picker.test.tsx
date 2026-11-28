// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { getAgentModelOptions } from "@autopr/backend/convex/lib/agentModels";

const favorites = vi.hoisted(() => ({ keys: [] as string[], toggle: vi.fn() }));

vi.mock("#/lib/favorite-models", () => ({
  useFavoriteModels: () => ({ favoriteKeys: favorites.keys, toggleFavorite: favorites.toggle }),
}));

const { AgentModelPicker } = await import("./agent-model-picker");

const models = [
  {
    key: "openai-codex:gpt-5.6-sol",
    provider: "openai-codex" as const,
    modelId: "gpt-5.6-sol",
    label: "GPT-5.6-Sol",
  },
  {
    key: "xai:grok-4",
    provider: "xai" as const,
    modelId: "grok-4",
    label: "Grok-4",
  },
];

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  Object.defineProperty(Element.prototype, "scrollIntoView", {
    configurable: true,
    value: vi.fn(),
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  favorites.keys = [];
  favorites.toggle.mockClear();
});

describe("AgentModelPicker", () => {
  it("shows all discovered GPT-6 models and selects Luna", async () => {
    const onValueChange = vi.fn();
    render(
      <AgentModelPicker
        models={getAgentModelOptions({ codexModels: ["gpt-6-sol", "gpt-6-astra", "gpt-6-luna"] })}
        value="openai-codex:gpt-6-sol"
        onValueChange={onValueChange}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /choose model/i }));
    expect(await screen.findByText("GPT-6-Astra")).toBeTruthy();
    fireEvent.click(screen.getByText("GPT-6-Luna"));
    expect(onValueChange).toHaveBeenCalledWith("openai-codex:gpt-6-luna");
  });

  it("lists every provider's models together and jumps between them from the rail", async () => {
    const onValueChange = vi.fn();
    render(
      <AgentModelPicker
        models={models}
        value="openai-codex:gpt-5.6-sol"
        onValueChange={onValueChange}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /choose model/i }));
    expect(await screen.findByRole("option", { name: /GPT-5\.6-Sol/ })).toBeTruthy();
    expect(screen.getByRole("option", { name: /Grok-4/ })).toBeTruthy();

    const grokRail = screen.getByRole("button", { name: "SuperGrok" });
    fireEvent.click(grokRail);
    expect(grokRail.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("region", { name: "Grok-4 details" })).toBeTruthy();

    fireEvent.click(screen.getByRole("option", { name: /Grok-4/ }));
    expect(onValueChange).toHaveBeenCalledWith("xai:grok-4");
  });

  it("shows reasoning effort inline and changes it from the picker", async () => {
    const onEffortChange = vi.fn();
    render(
      <AgentModelPicker
        models={models}
        value="openai-codex:gpt-5.6-sol"
        onValueChange={vi.fn()}
        reasoning={{ efforts: ["low", "medium", "high"], value: "high", onValueChange: onEffortChange }}
      />,
    );

    const trigger = screen.getByRole("button", { name: "Choose model, currently GPT-5.6-Sol with High reasoning" });
    expect(trigger.textContent).toContain("High");
    fireEvent.click(trigger);
    fireEvent.click(await screen.findByRole("radio", { name: "Low" }));

    expect(onEffortChange).toHaveBeenCalledWith("low");
  });

  it("adds the highlighted model to favorites and lists favorites first", async () => {
    const { rerender } = render(
      <AgentModelPicker models={models} value="openai-codex:gpt-5.6-sol" onValueChange={vi.fn()} />,
    );

    fireEvent.click(screen.getByRole("button", { name: /choose model/i }));
    const details = await screen.findByRole("region", { name: "GPT-5.6-Sol details" });
    fireEvent.click(within(details).getByRole("button", { name: "Add to favorites" }));
    expect(favorites.toggle).toHaveBeenCalledWith("openai-codex:gpt-5.6-sol", true);

    favorites.keys = ["xai:grok-4"];
    rerender(<AgentModelPicker models={models} value="openai-codex:gpt-5.6-sol" onValueChange={vi.fn()} />);

    const options = screen.getAllByRole("option").map((option) => option.textContent);
    expect(options[0]).toContain("Grok-4");
    expect(screen.getByRole("button", { name: "Favorites" })).toBeTruthy();
  });
});
