// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { DEFAULT_PROJECT_SETTINGS } from "@autopr/backend/convex/lib/projectSettings";
import { ProjectAgentSettingsForm } from "./project-agent-settings";

vi.mock("#/lib/favorite-models", () => ({ useFavoriteModels: () => ({ favoriteKeys: [], toggleFavorite: vi.fn() }) }));

describe("project settings form", () => {
  afterEach(cleanup);

  it("has no computer use toggle and saves demo recording on its own", async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    render(<ProjectAgentSettingsForm settings={DEFAULT_PROJECT_SETTINGS} models={[]} demoAvailable onSave={onSave} />);
    expect(screen.queryByRole("switch", { name: "Computer use" })).toBeNull();
    fireEvent.click(screen.getByRole("switch", { name: "Demo recording" }));
    fireEvent.click(screen.getByRole("button", { name: "Save settings" }));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith({ ...DEFAULT_PROJECT_SETTINGS, demoEnabled: true }));
  });

  it("keeps edits visible after a failed save and supports resetting inherited defaults", async () => {
    const onSave = vi.fn().mockRejectedValueOnce(new Error("Could not save settings.")).mockResolvedValue(undefined);
    render(<ProjectAgentSettingsForm settings={DEFAULT_PROJECT_SETTINGS} models={[]} demoAvailable={false} onSave={onSave} />);
    fireEvent.click(screen.getByRole("switch", { name: "Subagents" }));
    fireEvent.click(screen.getByRole("button", { name: "Save settings" }));
    await screen.findByRole("alert");
    expect(screen.getByRole("switch", { name: "Subagents" }).getAttribute("aria-checked")).toBe("false");
    fireEvent.click(screen.getByRole("button", { name: "Reset defaults" }));
    await waitFor(() => expect(onSave).toHaveBeenLastCalledWith(null));
  });

  it("shows the user's own scorecard for the building model", () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    const score = {
      provider: "claude-code", modelId: "opus-5-5", samples: 6, medianDurationMs: 12_400, tokensPerCall: 3_420,
      readsPerEdit: 2, toolErrorsPerCall: 0, fixLoops: 3, convergedFixLoops: 2, eligible: true, score: 1,
    } as const;
    render(<ProjectAgentSettingsForm
      settings={DEFAULT_PROJECT_SETTINGS}
      models={[]}
      scorecards={{ builder: { role: "builder", models: [score], recommended: { provider: "claude-code", modelId: "opus-5-5" } } }}
      demoAvailable={false}
      onSave={onSave}
    />);
    expect(screen.getByRole("list", { name: "Building model scorecard" }).textContent)
      .toContain("6 runs · 12s · 3.4k tok/call · 2.0 reads/edit · 2/3 fix loops green");
    expect(screen.queryByRole("switch", { name: "Auto" })).toBeNull();
  });
});
