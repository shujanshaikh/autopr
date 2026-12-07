import { describe, expect, it } from "vite-plus/test";

import { harnessSystemPrompt } from "./system-prompt";

describe("harnessSystemPrompt", () => {
  it("adds each model family's own guidance on finishing and reporting", () => {
    const claude = harnessSystemPrompt({ toolNames: ["run"], family: "claude" });
    const gpt = harnessSystemPrompt({ toolNames: ["run"], family: "gpt" });
    expect(claude).toContain("Do not stop while you still owe work the user asked for");
    expect(claude).not.toContain("Bias towards action");
    expect(gpt).toContain("Bias towards action");
    expect(gpt).toContain("the user's first look at your work");
    expect(harnessSystemPrompt({ toolNames: ["run"] })).not.toContain("Finishing work:");
  });

  it("explains only the tools the model was given", () => {
    expect(harnessSystemPrompt({ toolNames: ["run", "apply_patch"] })).toContain("Use apply_patch to create, update and delete files");
    expect(harnessSystemPrompt({ toolNames: ["run", "edit_file"] })).not.toContain("apply_patch");
  });

  it("is the same text for every turn of a model, so the provider can cache it", () => {
    const options = { toolNames: ["run", "read_file"], family: "claude" as const };
    expect(harnessSystemPrompt(options)).toBe(harnessSystemPrompt(options));
    expect(harnessSystemPrompt(options)).not.toMatch(/\d{4}-\d{2}-\d{2}/);
  });
});
