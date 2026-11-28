// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { DEFAULT_PROJECT_SETTINGS } from "@autopr/backend/convex/lib/projectSettings";
import { ProjectAgentSettingsForm } from "./project-agent-settings";

vi.mock("#/lib/favorite-models", () => ({ useFavoriteModels: () => ({ favoriteKeys: [], toggleFavorite: vi.fn() }) }));

describe("project settings form", () => {
  afterEach(cleanup);

  it("turns recording off when computer use is disabled and saves the selected workspace", async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    render(<ProjectAgentSettingsForm settings={{ ...DEFAULT_PROJECT_SETTINGS, demoEnabled: true }} models={[]} demoAvailable onSave={onSave} />);
    fireEvent.click(screen.getByRole("checkbox", { name: "Computer use" }));
    expect(screen.getByRole("checkbox", { name: "Demo recording" }).getAttribute("aria-disabled")).toBe("true");
    fireEvent.change(screen.getByRole("combobox", { name: "Workspace" }), { target: { value: "worktree" } });
    fireEvent.click(screen.getByRole("button", { name: "Save settings" }));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith({ ...DEFAULT_PROJECT_SETTINGS, computerUseEnabled: false, demoEnabled: false, workspaceMode: "worktree" }));
  });

  it("keeps edits visible after a failed save and supports resetting inherited defaults", async () => {
    const onSave = vi.fn().mockRejectedValueOnce(new Error("Could not save settings.")).mockResolvedValue(undefined);
    render(<ProjectAgentSettingsForm settings={DEFAULT_PROJECT_SETTINGS} models={[]} demoAvailable={false} onSave={onSave} />);
    fireEvent.click(screen.getByRole("checkbox", { name: "Subagents" }));
    fireEvent.click(screen.getByRole("button", { name: "Save settings" }));
    await screen.findByRole("alert");
    expect(screen.getByRole("checkbox", { name: "Subagents" }).getAttribute("aria-checked")).toBe("false");
    fireEvent.click(screen.getByRole("button", { name: "Reset defaults" }));
    await waitFor(() => expect(onSave).toHaveBeenLastCalledWith(null));
  });

  it("keeps the planning model separate from the building model and can fall back to it", async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    const building = { provider: "openai-codex", modelId: "gpt-5.5", reasoningEffort: "high" } as const;
    const planning = { provider: "xai", modelId: "grok-4.3" } as const;
    render(<ProjectAgentSettingsForm
      settings={{ ...DEFAULT_PROJECT_SETTINGS, model: building, planningModel: planning }}
      models={[{ ...building, key: "openai-codex:gpt-5.5", label: "GPT-5.5" }, { ...planning, key: "xai:grok-4.3", label: "Grok 4.3" }]}
      demoAvailable={false}
      onSave={onSave}
    />);
    expect(screen.getByText("Building model")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Use building model" }));
    expect(screen.getByText("Plans each change with the building model.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Save settings" }));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith({ ...DEFAULT_PROJECT_SETTINGS, model: building, planningModel: undefined }));
  });

  it("explains Auto with the user's own scorecard and saves it per role", async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    const score = {
      provider: "xai", modelId: "grok-4.3", samples: 6, medianDurationMs: 12_400, tokensPerCall: 3_420,
      readsPerEdit: 2, toolErrorsPerCall: 0, fixLoops: 3, convergedFixLoops: 2, eligible: true, score: 1,
    } as const;
    render(<ProjectAgentSettingsForm
      settings={DEFAULT_PROJECT_SETTINGS}
      models={[]}
      scorecards={{
        planner: { role: "planner", models: [score], recommended: { provider: "xai", modelId: "grok-4.3" } },
        builder: { role: "builder", models: [] },
      }}
      demoAvailable={false}
      onSave={onSave}
    />);
    expect(screen.getByRole("list", { name: "Planning model scorecard" }).textContent)
      .toContain("6 runs · 12s · 3.4k tok/call · 2.0 reads/edit · 2/3 fix loops green");
    const [buildingAuto, planningAuto] = screen.getAllByRole("checkbox", { name: "Auto" });
    if (!buildingAuto || !planningAuto) throw new Error("expected an Auto toggle per role");
    fireEvent.click(planningAuto);
    expect(screen.getByText("Picks grok-4.3 from your runs.")).toBeTruthy();
    fireEvent.click(buildingAuto);
    expect(screen.getByText("Not enough runs yet. Uses the model above.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Save settings" }));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith({ ...DEFAULT_PROJECT_SETTINGS, autoModel: true, autoPlanningModel: true }));
  });
});
