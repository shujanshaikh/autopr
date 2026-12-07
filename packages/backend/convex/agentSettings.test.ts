import { describe, expect, it } from "vite-plus/test";

import { DEFAULT_PROJECT_SETTINGS, type ProjectSettings } from "./lib/projectSettings";
import { fakeDb, handlerOf } from "./lib/fakeDb.test-helper";
import { updateAgentSettings } from "./projects";
import { create, setAgentModelSelection } from "./threads";

const update = handlerOf(updateAgentSettings);
const createThread = handlerOf(create);
const setModel = handlerOf(setAgentModelSelection);

const settings: ProjectSettings = {
  model: { provider: "openai", modelId: "gpt-5.6-sol", reasoningEffort: "max" },
  subAgentsEnabled: false,
};

function context(agentSettings?: ProjectSettings, options: { signedInAs?: string } = {}) {
  const { db, rows } = fakeDb({
    projects: [{
      projectId: "project-1", authorId: "owner",
      repoName: "app", currentBranch: "main", sandboxWorkDir: "/workspace/app", agentSettings,
    }],
  });
  const ctx = {
    db,
    auth: { getUserIdentity: async () => ({ subject: options.signedInAs ?? "owner" }) },
  };
  return { ctx, project: () => rows("projects")[0]!, threads: () => rows("threads") };
}

describe("project agent settings", () => {
  it("copies project defaults into new threads and preserves existing threads after settings change", async () => {
    const { ctx, threads } = context(settings);
    await createThread(ctx, { projectId: "project-1" });
    expect(threads()[0]).toMatchObject({
      agentProvider: "openai", agentModel: "gpt-5.6-sol", agentReasoningEffort: "max",
      workspaceMode: "worktree", agentSettings: settings,
    });
    await update(ctx, { projectId: "project-1", settings: DEFAULT_PROJECT_SETTINGS });
    await createThread(ctx, { projectId: "project-1" });
    expect(threads()[0]?.agentSettings).toEqual(settings);
    expect(threads()[1]).toMatchObject({ workspaceMode: "worktree", agentSettings: DEFAULT_PROJECT_SETTINGS });
  });

  it("uses explicit thread overrides without carrying reasoning from a different project model", async () => {
    const { ctx, threads } = context(settings);
    await createThread(ctx, {
      projectId: "project-1", agentProvider: "anthropic", agentModel: "opus-5-5",
    });
    expect(threads()[0]).toMatchObject({ agentProvider: "anthropic", agentModel: "opus-5-5" });
    expect(threads()[0]?.agentReasoningEffort).toBeUndefined();
  });

  it("only lets the project owner save defaults", async () => {
    const { ctx, project } = context(undefined, { signedInAs: "someone-else" });
    await expect(update(ctx, { projectId: "project-1", settings })).rejects.toThrow("UNAUTHORIZED");
    expect(project().agentSettings).toBeUndefined();
  });
});

describe("project defaults saved before Autopr ran its own harness", () => {
  it("start new threads on the provider behind the Claude Code or Codex harness they named", async () => {
    const claudeCode = context({ ...settings, model: { provider: "claude-code", modelId: "sonnet" } });
    await createThread(claudeCode.ctx, { projectId: "project-1" });
    expect(claudeCode.threads()[0]).toMatchObject({ agentProvider: "anthropic", agentModel: "sonnet" });

    const codex = context({ ...settings, model: { provider: "codex", modelId: "gpt-5.5" } });
    await createThread(codex.ctx, { projectId: "project-1" });
    expect(codex.threads()[0]).toMatchObject({ agentProvider: "openai", agentModel: "gpt-5.5" });
  });
});

describe("per-turn model selection", () => {
  it("keeps a thread's reasoning only while its model stays the same", async () => {
    const { ctx, threads } = context({ ...settings, model: { provider: "openai-codex", modelId: "gpt-5.6-sol", reasoningEffort: "ultra" } });
    const threadId = await createThread(ctx, { projectId: "project-1" });
    expect(threads()[0]).toMatchObject({ agentProvider: "openai", agentModel: "gpt-5.6-sol", agentReasoningEffort: "max" });

    await setModel(ctx, { threadId, provider: "openai", model: "gpt-5.6-sol" });
    expect(threads()[0]?.agentReasoningEffort).toBe("max");

    await setModel(ctx, { threadId, provider: "anthropic", model: "opus-5-5" });
    expect(threads()[0]).toMatchObject({ agentProvider: "anthropic", agentModel: "opus-5-5" });
    expect(threads()[0]?.agentReasoningEffort).toBeUndefined();
  });
});
