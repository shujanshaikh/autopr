// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { getAgentModelOptions, parseHarnessCatalog } from "@autopr/backend/convex/lib/agentModels";

const favorites = vi.hoisted(() => ({ keys: [] as string[], toggle: vi.fn() }));

vi.mock("#/lib/favorite-models", () => ({
  useFavoriteModels: () => ({ favoriteKeys: favorites.keys, toggleFavorite: favorites.toggle }),
}));

const { AgentModelPicker } = await import("./agent-model-picker");

const catalog = parseHarnessCatalog({
  "claude-code": {
    default: "sonnet",
    models: [{ id: "sonnet", label: "Sonnet", credentialIds: ["anthropic-api-key"], reasoningEffort: { supported: ["low", "high"], default: "high" } }],
  },
  codex: {
    default: "gpt-6-sol",
    models: ["gpt-6-sol", "gpt-6-astra", "gpt-6-luna"].map((id) => ({
      id,
      label: id.replace("gpt-6-", "GPT-6 ").replace(/ (\w)/, (letter) => letter.toUpperCase()),
      credentialIds: ["openai-api-key"],
    })),
  },
});
const models = getAgentModelOptions(catalog);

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
  it("shows every Codex model and selects Luna", async () => {
    const onValueChange = vi.fn();
    render(<AgentModelPicker models={models} value="codex:gpt-6-sol" onValueChange={onValueChange} />);
    fireEvent.click(screen.getByRole("button", { name: /choose model/i }));
    expect(await screen.findByText("GPT-6 Astra")).toBeTruthy();
    fireEvent.click(screen.getByText("GPT-6 Luna"));
    expect(onValueChange).toHaveBeenCalledWith("codex:gpt-6-luna");
  });

  it("lists both harnesses' models together and jumps between them from the rail", async () => {
    const onValueChange = vi.fn();
    render(<AgentModelPicker models={models} value="codex:gpt-6-sol" onValueChange={onValueChange} />);

    fireEvent.click(screen.getByRole("button", { name: /choose model/i }));
    expect(await screen.findByRole("option", { name: /GPT-6 Sol/ })).toBeTruthy();
    expect(screen.getByRole("option", { name: /Sonnet/ })).toBeTruthy();

    const claudeRail = screen.getByRole("button", { name: "Claude Code" });
    fireEvent.click(claudeRail);
    expect(claudeRail.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("region", { name: "Sonnet details" })).toBeTruthy();

    fireEvent.click(screen.getByRole("option", { name: /Sonnet/ }));
    expect(onValueChange).toHaveBeenCalledWith("claude-code:sonnet");
  });

  it("shows reasoning effort inline and changes it from the picker", async () => {
    const onEffortChange = vi.fn();
    render(
      <AgentModelPicker
        models={models}
        value="claude-code:sonnet"
        onValueChange={vi.fn()}
        reasoning={{ efforts: ["low", "high"], value: "high", onValueChange: onEffortChange }}
      />,
    );

    const trigger = screen.getByRole("button", { name: "Choose model, currently Sonnet with High reasoning" });
    expect(trigger.textContent).toContain("High");
    fireEvent.click(trigger);
    fireEvent.click(await screen.findByRole("radio", { name: "Low" }));

    expect(onEffortChange).toHaveBeenCalledWith("low");
  });

  it("adds the highlighted model to favorites and lists favorites first", async () => {
    const { rerender } = render(
      <AgentModelPicker models={models} value="codex:gpt-6-sol" onValueChange={vi.fn()} />,
    );

    fireEvent.click(screen.getByRole("button", { name: /choose model/i }));
    const details = await screen.findByRole("region", { name: "GPT-6 Sol details" });
    fireEvent.click(within(details).getByRole("button", { name: "Add to favorites" }));
    expect(favorites.toggle).toHaveBeenCalledWith("codex:gpt-6-sol", true);

    favorites.keys = ["claude-code:sonnet"];
    rerender(<AgentModelPicker models={models} value="codex:gpt-6-sol" onValueChange={vi.fn()} />);

    const options = screen.getAllByRole("option").map((option) => option.textContent);
    expect(options[0]).toContain("Sonnet");
    expect(screen.getByRole("button", { name: "Favorites" })).toBeTruthy();
  });
});
