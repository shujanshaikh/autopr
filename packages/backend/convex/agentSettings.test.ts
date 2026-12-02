import { describe, expect, it } from "vite-plus/test";

import { DEFAULT_PROJECT_SETTINGS, type ProjectSettings } from "./lib/projectSettings";
import { fakeDb, handlerOf } from "./lib/fakeDb.test-helper";
import { updateAgentSettings } from "./projects";
import { create, createFromGithubPullRequest, setAgentModelSelection } from "./threads";

const update = handlerOf(updateAgentSettings);
const createThread = handlerOf(create);
const createPullRequestThread = handlerOf(createFromGithubPullRequest);
const setModel = handlerOf(setAgentModelSelection);

const settings: ProjectSettings = {
  model: { provider: "codex", modelId: "gpt-5.6-sol", reasoningEffort: "max" },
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
  it("persists a reasoning effort the model supports", async () => {
    const { ctx, project } = context();
    await update(ctx, { projectId: "project-1", settings });
    expect(project().agentSettings).toEqual(settings);
  });

  it("saves a legacy Ultra choice as Max so old settings stay editable", async () => {
    const { ctx, project } = context();
    const ultra = { provider: "codex" as const, modelId: "gpt-5.6-sol", reasoningEffort: "ultra" as const };
    await update(ctx, { projectId: "project-1", settings: { ...settings, model: ultra } });
    expect(project().agentSettings).toEqual(settings);
  });

  it("saves a legacy ChatGPT model as Codex and drops a retired Grok model", async () => {
    const { ctx, project } = context();
    await update(ctx, { projectId: "project-1", settings: { ...settings, model: { provider: "openai-codex", modelId: "gpt-5.6-sol" } } });
    expect(project().agentSettings).toMatchObject({ model: { provider: "codex", modelId: "gpt-5.6-sol" } });
    await update(ctx, { projectId: "project-1", settings: { ...settings, model: { provider: "xai", modelId: "grok-4" } } });
    expect((project().agentSettings as ProjectSettings).model).toBeUndefined();
  });

  it("copies project defaults into new threads and preserves existing threads after settings change", async () => {
    const { ctx, threads } = context(settings);
    await createThread(ctx, { projectId: "project-1" });
    expect(threads()[0]).toMatchObject({
      agentProvider: "codex", agentModel: "gpt-5.6-sol", agentReasoningEffort: "max",
      workspaceMode: "worktree", agentSettings: settings,
    });
    await update(ctx, { projectId: "project-1", settings: DEFAULT_PROJECT_SETTINGS });
    await createThread(ctx, { projectId: "project-1" });
    expect(threads()[0]?.agentSettings).toEqual(settings);
    expect(threads()[1]).toMatchObject({ workspaceMode: "worktree", agentSettings: DEFAULT_PROJECT_SETTINGS });
  });

  it("starts pull request threads on the project's model and reasoning", async () => {
    const { ctx, threads } = context(settings);
    const repository = { repositoryId: 1, repositoryFullName: "o/app", cloneUrl: "https://github.com/o/app.git", sha: "abc" };
    await createPullRequestThread(ctx, {
      projectId: "project-1",
      pullRequest: {
        number: 7, title: "Fix", author: "me", state: "open", draft: false, htmlUrl: "https://github.com/o/app/pull/7",
        head: { ...repository, branch: "fix", branchAvailable: true, canPush: true }, base: { ...repository, branch: "main" }, isFork: false,
      },
    });
    expect(threads()[0]).toMatchObject({ agentProvider: "codex", agentModel: "gpt-5.6-sol", agentReasoningEffort: "max" });
  });

  it("uses explicit thread overrides without carrying reasoning from a different project model", async () => {
    const { ctx, threads } = context(settings);
    await createThread(ctx, {
      projectId: "project-1", agentProvider: "claude-code", agentModel: "opus-5-5",
    });
    expect(threads()[0]).toMatchObject({ agentProvider: "claude-code", agentModel: "opus-5-5" });
    expect(threads()[0]?.agentReasoningEffort).toBeUndefined();
  });

  it("inherits reasoning when a client sends the project model without an effort", async () => {
    const { ctx, threads } = context(settings);
    await createThread(ctx, { projectId: "project-1", agentProvider: "codex", agentModel: "gpt-5.6-sol" });
    expect(threads()[0]?.agentReasoningEffort).toBe("max");
  });

  it("resets defaults and keeps legacy projects usable", async () => {
    const { ctx, project, threads } = context(settings);
    await update(ctx, { projectId: "project-1", settings: null });
    expect(project().agentSettings).toBeUndefined();
    await createThread(ctx, { projectId: "project-1" });
    expect(threads()[0]).toMatchObject({ workspaceMode: "worktree", agentSettings: DEFAULT_PROJECT_SETTINGS });
  });

  it("only lets the project owner save defaults", async () => {
    const { ctx, project } = context(undefined, { signedInAs: "someone-else" });
    await expect(update(ctx, { projectId: "project-1", settings })).rejects.toThrow("UNAUTHORIZED");
    expect(project().agentSettings).toBeUndefined();
  });
});

describe("per-turn model selection", () => {
  it("keeps a thread's reasoning only while its model stays the same", async () => {
    const { ctx, threads } = context({ ...settings, model: { provider: "openai-codex", modelId: "gpt-5.6-sol", reasoningEffort: "ultra" } });
    const threadId = await createThread(ctx, { projectId: "project-1" });
    expect(threads()[0]).toMatchObject({ agentProvider: "codex", agentModel: "gpt-5.6-sol", agentReasoningEffort: "max" });

    await setModel(ctx, { threadId, provider: "codex", model: "gpt-5.6-sol" });
    expect(threads()[0]?.agentReasoningEffort).toBe("max");

    await setModel(ctx, { threadId, provider: "claude-code", model: "opus-5-5" });
    expect(threads()[0]).toMatchObject({ agentProvider: "claude-code", agentModel: "opus-5-5" });
    expect(threads()[0]?.agentReasoningEffort).toBeUndefined();
  });
});
