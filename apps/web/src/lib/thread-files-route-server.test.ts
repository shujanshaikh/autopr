import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  signedIn: true,
  awake: true,
  wakes: true,
  thread: {} as Record<string, unknown> | null,
  actions: [] as string[],
  run: vi.fn(),
}));

vi.mock("@workos/authkit-tanstack-react-start", () => ({
  getAuth: async () => mocks.signedIn ? { user: { id: "user-1" }, accessToken: "workos-token" } : { user: null },
}));

vi.mock("convex/nextjs", async (importOriginal) => {
  const { getFunctionName } = await import("convex/server");
  return {
    ...await importOriginal<typeof import("convex/nextjs")>(),
    fetchQuery: async (ref: never) => getFunctionName(ref) === "projects:get"
      ? { projectId: "project-1", defaultBranch: "main" }
      : mocks.thread,
    fetchAction: async (ref: never) => {
      const name = getFunctionName(ref);
      if (name === "boatAccounts:accessToken") return null;
      mocks.actions.push(name);
      if (name === "projectActions:getSandboxRuntimeStatus" && mocks.wakes) mocks.awake = true;
      return null;
    },
  };
});

vi.mock("@autopr/agent/sandbox", async (importOriginal) => {
  const original = await importOriginal<typeof import("@autopr/agent/sandbox")>();
  const { Effect, Layer } = await import("effect");
  const sandbox = { id: "machine-1", keepAlive: Effect.void, attach: Effect.succeed({ run: mocks.run }) };
  return {
    ...original,
    SandboxLayer: Layer.mock(original.Sandboxes)({
      inspect: () => Effect.suspend(() => mocks.awake
        ? Effect.succeed(sandbox as never)
        : Effect.fail(new original.SandboxError({ reason: new original.SandboxRuntimeNotStartedError("stopped") }))),
    }),
  };
});

import { Route } from "#/routes/api/project/$projectId/thread/$threadId/files";

let root = "";

const get = async (search = "") => {
  const handlers = Route.options.server?.handlers;
  if (!handlers || typeof handlers === "function") throw new Error("Expected GET handlers.");
  const response = await handlers.GET?.({
    request: new Request(`https://autopr.test/api/project/project-1/thread/thread-1/files${search}`),
    params: { projectId: "project-1", threadId: "thread-1" },
  } as never) as Response;
  return { status: response.status, body: await response.json() };
};

beforeAll(() => {
  vi.stubEnv("VITE_CONVEX_URL", "https://autopr-test.convex.cloud");
  root = mkdtempSync(join(tmpdir(), "thread-files-route-"));
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { cwd: root });
  git("init", "-q", "-b", "main");
  writeFileSync(join(root, "readme.md"), "hello\n");
  mkdirSync(join(root, "docs"));
  writeFileSync(join(root, "docs/guide.md"), "guide\n");
  git("add", ".");
  git("commit", "-qm", "base");
});
afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});
beforeEach(() => {
  Object.assign(mocks, {
    signedIn: true,
    awake: true,
    wakes: true,
    actions: [],
    thread: {
      threadId: "thread-1", projectId: "project-1", worktreeStatus: "ready", sandboxId: "machine-1",
      baseBranch: "main", featureBranch: "autopr/fix", worktreePath: root, headSha: "abc",
    },
  });
  mocks.run.mockReset();
  mocks.run.mockImplementation(async (command: string, options: { cwd?: string } = {}) => {
    const result = spawnSync("bash", ["-c", command], { cwd: options.cwd ?? root, encoding: "utf8" });
    return { exitCode: result.status, stdout: result.stdout, stderr: result.stderr, output: result.stdout + result.stderr };
  });
});

describe("thread files route", () => {
  it("serves the tree, a folder and a file without waking a running machine", async () => {
    expect(await get()).toMatchObject({ status: 200, body: { files: ["docs/guide.md", "readme.md"] } });
    expect(await get("?path=readme.md")).toMatchObject({ status: 200, body: { kind: "text", content: "hello\n" } });
    expect(await get("?directory=docs")).toMatchObject({ status: 200, body: { paths: ["docs/guide.md"] } });
    expect(mocks.actions).toEqual([]);
  });

  it("wakes a sleeping machine before reading", async () => {
    mocks.awake = false;
    expect(await get()).toMatchObject({ status: 200, body: { files: ["docs/guide.md", "readme.md"] } });
    expect(mocks.actions).toEqual(["projectActions:refreshDesktopActivity", "projectActions:getSandboxRuntimeStatus"]);
  });

  it("reports a machine that does not wake", async () => {
    Object.assign(mocks, { awake: false, wakes: false });
    expect(await get()).toMatchObject({ status: 502, body: { code: "THREAD_FILES_READ_FAILED" } });
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it("never reaches the machine for signed-out, foreign or escaping requests", async () => {
    expect((await get("?path=../secret")).status).toBe(400);
    mocks.signedIn = false;
    expect((await get()).status).toBe(401);
    mocks.signedIn = true;
    mocks.thread = { ...mocks.thread, projectId: "project-2" };
    expect((await get()).status).toBe(404);
    mocks.thread = null;
    expect((await get()).status).toBe(404);
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it("answers 404 for a file that is gone", async () => {
    expect(await get("?path=gone.md")).toMatchObject({ status: 404, body: { code: "THREAD_FILE_NOT_FOUND" } });
  });
});
