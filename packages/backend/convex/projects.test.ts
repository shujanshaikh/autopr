import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { Doc } from "./_generated/dataModel";
import { fakeDb, handlerOf } from "./lib/fakeDb.test-helper";
import { MARK_OPENED_THROTTLE_MS, mostRecentProject, shouldSkipMarkOpened } from "./lib/projectRecency";
import { get, latest, list, markOpened } from "./projects";

const getProject = handlerOf(get);
const latestProject = handlerOf(latest);
const listProjects = handlerOf(list);
const markProjectOpened = handlerOf(markOpened);

const defined = (value: unknown) => JSON.parse(JSON.stringify(value)) as unknown;

function fullProject(overrides: Partial<Doc<"projects">> = {}) {
  return {
    projectId: "project-1",
    authorId: "owner",
    githubUrl: "https://github.com/acme/widget",
    cloneUrl: "https://github.com/acme/widget.git",
    repoFullName: "acme/widget",
    repoOwner: "acme",
    repoName: "widget",
    repoBranch: "main",
    githubProvider: "oauth" as const,
    githubRepositoryId: 42,
    defaultBranch: "main",
    currentBranch: "feat/dashboard",
    sandboxCacheKey: "project-1",
    sandboxId: "sandbox-1",
    sandboxName: "widget-sandbox",
    sandboxWorkDir: "/home/user/widget",
    sandboxStatus: "ready" as const,
    sandboxRuntimeStatus: "started" as const,
    sandboxEnvironmentVariables: [
      { envName: "DATABASE_URL", updatedAt: 100 },
      { envName: "OPENAI_API_KEY", updatedAt: 100 },
    ],
    sandboxEnvironmentRevision: 3,
    setupSnapshot: {
      snapshotId: "snap-1",
      setupHash: "abc123",
      createdAt: 200,
      baseBranch: "main",
      baseSha: "deadbeef",
    },
    repoSkills: [
      { name: "deploy", description: "Deploy to production", path: ".agents/skills/deploy/SKILL.md" },
      { name: "lint", description: "Run workspace lints", path: ".agents/skills/lint/SKILL.md" },
    ],
    agentSettings: {
      model: { provider: "anthropic", modelId: "claude-opus-5-5", reasoningEffort: "high" },
      subAgentsEnabled: true,
    },
    createdAt: 10,
    updatedAt: 20,
    lastOpenedAt: 30,
    ...overrides,
  };
}

function context(projects: Array<Record<string, unknown>>, signedInAs: string | null = "owner") {
  const { db, rows } = fakeDb({ projects });
  const patch = vi.spyOn(db, "patch");
  const ctx = {
    db,
    auth: { getUserIdentity: async () => (signedInAs ? { subject: signedInAs } : null) },
  };
  return { ctx, patch, projects: () => rows("projects") as unknown as Doc<"projects">[] };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("projects queries", () => {
  it("projects projects.list to only the fields UI callers read", async () => {
    const { ctx } = context([
      fullProject(),
      fullProject({ projectId: "project-other", authorId: "someone-else", repoFullName: "other/repo" }),
    ]);

    const rows = await listProjects(ctx, {});

    expect(defined(rows)).toEqual([
      {
        projectId: "project-1",
        repoFullName: "acme/widget",
        repoOwner: "acme",
        repoName: "widget",
        repoBranch: "main",
        defaultBranch: "main",
        currentBranch: "feat/dashboard",
        agentSettings: {
          model: { provider: "anthropic", modelId: "claude-opus-5-5", reasoningEffort: "high" },
          subAgentsEnabled: true,
        },
        updatedAt: 20,
        lastOpenedAt: 30,
      },
    ]);
  });

  it("returns an empty list for unauthenticated callers", async () => {
    const { ctx } = context([fullProject()], null);
    expect(await listProjects(ctx, {})).toEqual([]);
  });

  it("projects projects.latest to only projectId for the most recent project", async () => {
    const { ctx } = context([
      fullProject({ projectId: "project-1", updatedAt: 100, lastOpenedAt: 200 }),
      fullProject({ projectId: "project-2", updatedAt: 500, lastOpenedAt: undefined }),
      fullProject({ projectId: "project-3", authorId: "someone-else", updatedAt: 999, lastOpenedAt: 999 }),
    ]);

    expect(defined(await latestProject(ctx, {}))).toEqual({ projectId: "project-2" });
  });

  it("returns null from projects.latest when unauthenticated or empty", async () => {
    expect(await latestProject(context([fullProject()], null).ctx, {})).toBeNull();
    expect(await latestProject(context([]).ctx, {})).toBeNull();
  });

  it("omits repoSkills and unread legacy fields from projects.get while keeping server and UI fields", async () => {
    const { ctx, projects } = context([fullProject()]);
    const stored = projects()[0]!;

    const result = await getProject(ctx, { projectId: "project-1" });

    expect(defined(result)).toEqual({
      _id: stored._id,
      _creationTime: stored._creationTime,
      projectId: "project-1",
      authorId: "owner",
      githubUrl: "https://github.com/acme/widget",
      cloneUrl: "https://github.com/acme/widget.git",
      repoFullName: "acme/widget",
      repoOwner: "acme",
      repoName: "widget",
      repoBranch: "main",
      defaultBranch: "main",
      currentBranch: "feat/dashboard",
      sandboxCacheKey: "project-1",
      sandboxWorkDir: "/home/user/widget",
      sandboxEnvironmentVariables: [
        { envName: "DATABASE_URL", updatedAt: 100 },
        { envName: "OPENAI_API_KEY", updatedAt: 100 },
      ],
      sandboxEnvironmentRevision: 3,
      setupSnapshot: {
        snapshotId: "snap-1",
        setupHash: "abc123",
        createdAt: 200,
        baseBranch: "main",
        baseSha: "deadbeef",
      },
      agentSettings: {
        model: { provider: "anthropic", modelId: "claude-opus-5-5", reasoningEffort: "high" },
        subAgentsEnabled: true,
      },
      createdAt: 10,
      updatedAt: 20,
      lastOpenedAt: 30,
    });
    expect(result).not.toHaveProperty("repoSkills");
    expect(result).not.toHaveProperty("githubProvider");
    expect(result).not.toHaveProperty("githubRepositoryId");
    expect(result).not.toHaveProperty("sandboxId");
    expect(result).not.toHaveProperty("sandboxName");
    expect(result).not.toHaveProperty("sandboxStatus");
    expect(result).not.toHaveProperty("sandboxRuntimeStatus");
  });

  it("returns null from projects.get when unauthenticated or not owned", async () => {
    expect(await getProject(context([fullProject()], null).ctx, { projectId: "project-1" })).toBeNull();
    expect(await getProject(context([fullProject()], "someone-else").ctx, { projectId: "project-1" })).toBeNull();
  });
});

describe("projects.markOpened", () => {
  it("stamps lastOpenedAt on first open and skips redundant writes within the throttle window", async () => {
    const now = vi.spyOn(Date, "now");
    const { ctx, patch, projects } = context([
      fullProject({ projectId: "project-1", updatedAt: 1_000, lastOpenedAt: undefined }),
    ]);

    now.mockReturnValue(10_000);
    await markProjectOpened(ctx, { projectId: "project-1" });
    expect(patch).toHaveBeenCalledTimes(1);
    expect(projects()[0]?.lastOpenedAt).toBe(10_000);

    now.mockReturnValue(10_000 + MARK_OPENED_THROTTLE_MS - 1);
    await markProjectOpened(ctx, { projectId: "project-1" });
    expect(patch).toHaveBeenCalledTimes(1);
    expect(projects()[0]?.lastOpenedAt).toBe(10_000);

    now.mockReturnValue(10_000 + MARK_OPENED_THROTTLE_MS);
    await markProjectOpened(ctx, { projectId: "project-1" });
    expect(patch).toHaveBeenCalledTimes(2);
    expect(projects()[0]?.lastOpenedAt).toBe(10_000 + MARK_OPENED_THROTTLE_MS);
  });

  it("updates lastOpenedAt when switching to another project even within 5 minutes so projects.latest stays accurate", async () => {
    const now = vi.spyOn(Date, "now");
    const { ctx, patch } = context([
      fullProject({ projectId: "project-a", updatedAt: 1_000, lastOpenedAt: 10_000 }),
      fullProject({ projectId: "project-b", updatedAt: 1_000, lastOpenedAt: 5_000 }),
    ]);

    now.mockReturnValue(20_000);
    await markProjectOpened(ctx, { projectId: "project-a" });
    expect(patch).toHaveBeenCalledTimes(0);
    expect(await latestProject(ctx, {})).toEqual({ projectId: "project-a" });

    now.mockReturnValue(30_000);
    await markProjectOpened(ctx, { projectId: "project-b" });
    expect(patch).toHaveBeenCalledTimes(1);
    expect(await latestProject(ctx, {})).toEqual({ projectId: "project-b" });

    now.mockReturnValue(40_000);
    await markProjectOpened(ctx, { projectId: "project-b" });
    expect(patch).toHaveBeenCalledTimes(1);

    now.mockReturnValue(50_000);
    await markProjectOpened(ctx, { projectId: "project-a" });
    expect(patch).toHaveBeenCalledTimes(2);
    expect(await latestProject(ctx, {})).toEqual({ projectId: "project-a" });
  });

  it("patches to break recency ties and ignores other users' projects", async () => {
    const now = vi.spyOn(Date, "now");
    const { ctx, patch } = context([
      fullProject({ projectId: "project-a", updatedAt: 1_000, lastOpenedAt: 10_000 }),
      fullProject({ projectId: "project-b", updatedAt: 1_000, lastOpenedAt: 10_000 }),
      fullProject({ projectId: "project-other", authorId: "someone-else", updatedAt: 99_999, lastOpenedAt: 99_999 }),
    ]);

    now.mockReturnValue(15_000);
    await markProjectOpened(ctx, { projectId: "project-b" });
    expect(patch).toHaveBeenCalledTimes(1);
    expect(await latestProject(ctx, {})).toEqual({ projectId: "project-b" });

    now.mockReturnValue(20_000);
    await markProjectOpened(ctx, { projectId: "project-b" });
    expect(patch).toHaveBeenCalledTimes(1);
  });

  it("rejects unauthorized markOpened calls", async () => {
    const { ctx, patch } = context([fullProject()], "someone-else");
    await expect(markProjectOpened(ctx, { projectId: "project-1" })).rejects.toThrow("UNAUTHORIZED");
    expect(patch).not.toHaveBeenCalled();
  });
});

describe("projectRecency helpers", () => {
  it("picks the most recent project by lastOpenedAt falling back to updatedAt", () => {
    const projects = [
      { projectId: "a", updatedAt: 100, lastOpenedAt: 50 },
      { projectId: "b", updatedAt: 200 },
      { projectId: "c", updatedAt: 10, lastOpenedAt: 150 },
    ];
    expect(mostRecentProject(projects)?.projectId).toBe("b");
  });

  it("evaluates shouldSkipMarkOpened against throttle window and competing projects", () => {
    const a = { projectId: "a", updatedAt: 100, lastOpenedAt: 10_000 };
    const b = { projectId: "b", updatedAt: 100, lastOpenedAt: 9_000 };
    expect(shouldSkipMarkOpened(a, [a, b], 10_000 + MARK_OPENED_THROTTLE_MS - 1)).toBe(true);
    expect(shouldSkipMarkOpened(a, [a, b], 10_000 + MARK_OPENED_THROTTLE_MS)).toBe(false);
    expect(shouldSkipMarkOpened(b, [a, b], 11_000)).toBe(false);
    expect(shouldSkipMarkOpened({ projectId: "c", updatedAt: 20_000 }, [a, b], 21_000)).toBe(false);
  });
});
