import { describe, expect, it } from "vite-plus/test";

import { DEFAULT_PROJECT_SETTINGS, type ProjectSettings } from "./lib/projectSettings";
import { fakeDb, handlerOf } from "./lib/fakeDb.test-helper";
import { updateAgentSettings } from "./projects";
import { create, createFromGithubPullRequest, setAgentModelSelection, setDemoEnabled } from "./threads";

const update = handlerOf(updateAgentSettings);
const createThread = handlerOf(create);
const createPullRequestThread = handlerOf(createFromGithubPullRequest);
const setDemo = handlerOf(setDemoEnabled);
const setModel = handlerOf(setAgentModelSelection);

const settings: ProjectSettings = {
  model: { provider: "openai-codex", modelId: "gpt-5.6-sol", reasoningEffort: "max" },
  workspaceMode: "worktree", computerUseEnabled: false, subAgentsEnabled: false, demoEnabled: false,
};

function context(agentSettings?: ProjectSettings, options: { labs?: boolean; signedInAs?: string } = {}) {
  const { db, rows } = fakeDb({
    projects: [{
      projectId: "project-1", authorId: "owner", sandboxStatus: "ready",
      repoName: "app", currentBranch: "main", sandboxWorkDir: "/workspace/app", agentSettings,
    }],
    userSettings: [{ authorId: "owner", demoRecordingExperimentEnabled: options.labs ?? false }],
  });
  const ctx = {
    db,
    auth: { getUserIdentity: async () => ({ subject: options.signedInAs ?? "owner" }) },
  };
  return { ctx, project: () => rows("projects")[0]!, threads: () => rows("threads") };
}

describe("project agent settings", () => {
  it("persists a reasoning effort the model supports", async () => {
    const { ctx, project } = context();
    await update(ctx, { projectId: "project-1", settings });
    expect(project().agentSettings).toEqual(settings);
  });

  it("saves a legacy Ultra choice as Max so old settings stay editable", async () => {
    const { ctx, project } = context();
    const ultra = { provider: "openai-codex" as const, modelId: "gpt-5.6-sol", reasoningEffort: "ultra" as const };
    await update(ctx, { projectId: "project-1", settings: { ...settings, model: ultra, planningModel: ultra } });
    expect(project().agentSettings).toEqual({ ...settings, planningModel: settings.model });
  });

  it("persists a separate planning model", async () => {
    const { ctx, project } = context();
    const withPlanning = { ...settings, planningModel: { provider: "xai" as const, modelId: "grok-4.3" } };
    await update(ctx, { projectId: "project-1", settings: withPlanning });
    expect(project().agentSettings).toEqual(withPlanning);
  });

  it("copies project defaults into new threads and preserves existing threads after settings change", async () => {
    const { ctx, threads } = context(settings);
    await createThread(ctx, { projectId: "project-1" });
    expect(threads()[0]).toMatchObject({
      agentProvider: "openai-codex", agentModel: "gpt-5.6-sol", agentReasoningEffort: "max",
      workspaceMode: "worktree", agentSettings: settings, demoEnabled: false,
    });
    await update(ctx, { projectId: "project-1", settings: DEFAULT_PROJECT_SETTINGS });
    await createThread(ctx, { projectId: "project-1" });
    expect(threads()[0]?.agentSettings).toEqual(settings);
    expect(threads()[1]).toMatchObject({ workspaceMode: "checkout", agentSettings: DEFAULT_PROJECT_SETTINGS });
  });

  it("starts new threads on the best-scoring building model when the project picks Auto", async () => {
    const { ctx, threads } = context({ ...settings, autoModel: true });
    await createThread(ctx, { projectId: "project-1" });
    expect(threads()[0]).toMatchObject({ agentProvider: "openai-codex", agentModel: "gpt-5.6-sol", agentReasoningEffort: "max" });

    for (let index = 0; index < 5; index += 1) {
      await ctx.db.insert("agentRunMetrics", {
        userId: "owner", projectId: "project-1", threadId: "t", assistantMessageId: `m-${index}`, createdAt: index,
        role: "builder", provider: "xai", modelId: "grok-4.3", durationMs: 1_000, modelCalls: 2,
        inputTokens: 100, outputTokens: 10, fileReads: 1, fileEdits: 1, toolErrors: 0,
      });
    }
    await createThread(ctx, { projectId: "project-1" });
    expect(threads()[1]).toMatchObject({ agentProvider: "xai", agentModel: "grok-4.3" });
    expect(threads()[1]?.agentReasoningEffort).toBeUndefined();
  });

  it("keeps the configured reasoning for pull request threads when Auto picks the configured model", async () => {
    const { ctx, threads } = context({ ...settings, autoModel: true });
    for (let index = 0; index < 5; index += 1) {
      await ctx.db.insert("agentRunMetrics", {
        userId: "owner", projectId: "project-1", threadId: "t", assistantMessageId: `m-${index}`, createdAt: index,
        role: "builder", provider: "openai-codex", modelId: "gpt-5.6-sol", durationMs: 1_000, modelCalls: 2,
        inputTokens: 100, outputTokens: 10, fileReads: 1, fileEdits: 1, toolErrors: 0,
      });
    }
    const repository = { repositoryId: 1, repositoryFullName: "o/app", cloneUrl: "https://github.com/o/app.git", sha: "abc" };
    await createPullRequestThread(ctx, {
      projectId: "project-1",
      pullRequest: {
        number: 7, title: "Fix", author: "me", state: "open", draft: false, htmlUrl: "https://github.com/o/app/pull/7",
        head: { ...repository, branch: "fix", branchAvailable: true, canPush: true }, base: { ...repository, branch: "main" }, isFork: false,
      },
    });
    expect(threads()[0]).toMatchObject({ agentProvider: "openai-codex", agentModel: "gpt-5.6-sol", agentReasoningEffort: "max" });
  });

  it("uses explicit thread overrides without carrying reasoning from a different project model", async () => {
    const { ctx, threads } = context(settings);
    await createThread(ctx, {
      projectId: "project-1", agentProvider: "xai", agentModel: "grok-4.3", workspaceMode: "checkout",
    });
    expect(threads()[0]).toMatchObject({ agentProvider: "xai", agentModel: "grok-4.3", workspaceMode: "checkout" });
    expect(threads()[0]?.agentReasoningEffort).toBeUndefined();
  });

  it("inherits reasoning when a client sends the project model without an effort", async () => {
    const { ctx, threads } = context(settings);
    await createThread(ctx, { projectId: "project-1", agentProvider: "openai-codex", agentModel: "gpt-5.6-sol" });
    expect(threads()[0]?.agentReasoningEffort).toBe("max");
  });

  it("resets defaults and keeps legacy projects usable", async () => {
    const { ctx, project, threads } = context(settings);
    await update(ctx, { projectId: "project-1", settings: null });
    expect(project().agentSettings).toBeUndefined();
    await createThread(ctx, { projectId: "project-1" });
    expect(threads()[0]).toMatchObject({ workspaceMode: "checkout", demoEnabled: false, agentSettings: DEFAULT_PROJECT_SETTINGS });
  });

  it("only lets the project owner save defaults", async () => {
    const { ctx, project } = context(undefined, { signedInAs: "someone-else" });
    await expect(update(ctx, { projectId: "project-1", settings })).rejects.toThrow("UNAUTHORIZED");
    expect(project().agentSettings).toBeUndefined();
  });

  it("rejects unsupported reasoning and recording without computer use or Labs access", async () => {
    const { ctx, project, threads } = context(settings);
    await expect(update(ctx, { projectId: "project-1", settings: {
      ...settings, model: { provider: "xai", modelId: "grok-4.3", reasoningEffort: "ultra" },
    } })).rejects.toThrow("INVALID_REASONING_EFFORT");
    await expect(update(ctx, { projectId: "project-1", settings: {
      ...settings, planningModel: { provider: "xai", modelId: "grok-4.3", reasoningEffort: "ultra" },
    } })).rejects.toThrow("INVALID_REASONING_EFFORT");
    await expect(update(ctx, { projectId: "project-1", settings: {
      ...settings, planningModel: { provider: "xai", modelId: " " },
    } })).rejects.toThrow("INVALID_AGENT_MODEL_SELECTION");
    await expect(update(ctx, { projectId: "project-1", settings: { ...settings, demoEnabled: true } })).rejects.toThrow("COMPUTER_USE_DISABLED");
    await expect(update(ctx, { projectId: "project-1", settings: {
      ...settings, computerUseEnabled: true, demoEnabled: true,
    } })).rejects.toThrow("DEMO_RECORDING_EXPERIMENT_DISABLED");
    expect(project().agentSettings).toEqual(settings);
    const threadId = await createThread(ctx, { projectId: "project-1" });
    await expect(setDemo(ctx, { threadId, demoEnabled: true })).rejects.toThrow("COMPUTER_USE_DISABLED");
    expect(threads()[0]?.demoEnabled).toBe(false);
  });

  it("records demos by default only while the author has Labs access", async () => {
    const recording = { ...settings, computerUseEnabled: true, demoEnabled: true };
    const withLabs = context(recording, { labs: true });
    await createThread(withLabs.ctx, { projectId: "project-1" });
    expect(withLabs.threads()[0]?.demoEnabled).toBe(true);

    const withoutLabs = context(recording);
    await createThread(withoutLabs.ctx, { projectId: "project-1" });
    expect(withoutLabs.threads()[0]?.demoEnabled).toBe(false);
  });
});

describe("per-turn model selection", () => {
  it.each([
    { provider: "openai-codex", model: "gpt-5.5", reasoningEffort: undefined },
    { provider: "xai", model: "grok-4", reasoningEffort: undefined },
    { provider: "openai-codex", model: "gpt-5.6-terra", reasoningEffort: "max" },
  ] as const)("keeps saved reasoning compatible after switching to $model", async ({ provider, model, reasoningEffort }) => {
    const { ctx, threads } = context({ ...settings, model: { provider: "openai-codex", modelId: "gpt-5.6-sol", reasoningEffort: "ultra" } });
    const threadId = await createThread(ctx, { projectId: "project-1" });
    await setModel(ctx, { threadId, provider, model });

    expect(threads()[0]).toMatchObject({ agentProvider: provider, agentModel: model });
    expect(threads()[0]?.agentReasoningEffort).toBe(reasoningEffort);
  });
});
