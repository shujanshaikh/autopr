import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  signedIn: true,
  awake: true,
  refused: false,
  thread: {} as Record<string, unknown>,
  actions: [] as Array<[string, unknown]>,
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
    fetchAction: async (ref: never, args: unknown) => {
      const name = getFunctionName(ref);
      if (name === "boatAccounts:accessToken") return null;
      mocks.actions.push([name, args]);
      if (mocks.refused) throw new Error("Boat refused to start the machine.");
      if (name === "projectActions:refreshDesktopActivity") mocks.awake = true;
      return null;
    },
  };
});

vi.mock("@autopr/agent/sandbox", async (importOriginal) => {
  const original = await importOriginal<typeof import("@autopr/agent/sandbox")>();
  const { Effect, Layer } = await import("effect");
  const whenAwake = <A>(value: () => A) => Effect.suspend(() => mocks.awake
    ? Effect.succeed(value())
    : Effect.fail(new original.SandboxError({ reason: new original.SandboxRuntimeNotStartedError("stopped") })));
  const sandbox = { id: "machine-1", keepAlive: Effect.void, attach: Effect.succeed({ run: mocks.run }) };
  return {
    ...original,
    SandboxLayer: Layer.mock(original.Sandboxes)({
      inspect: () => whenAwake(() => sandbox as never),
      readFile: (_sandboxId, path) => whenAwake(() => new Uint8Array(readFileSync(path))),
    }),
  };
});

import { Route } from "#/routes/api/project/$projectId/thread/$threadId/files";

const wake = ["projectActions:refreshDesktopActivity", { projectId: "project-1", threadId: "thread-1", asleep: true }];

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
    refused: false,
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
    expect(await get("?directory=docs/")).toMatchObject({ status: 200, body: ["docs/guide.md"] });
    expect(mocks.actions).toEqual([]);
  });

  it.each([
    ["the tree", "", { files: ["docs/guide.md", "readme.md"] }],
    ["a file", "?path=readme.md", { content: "hello\n" }],
  ])("wakes a sleeping machine before reading %s", async (_name, search, body) => {
    mocks.awake = false;
    expect(await get(search)).toMatchObject({ status: 200, body });
    expect(mocks.actions).toEqual([wake]);
  });

  it("reports a machine that refuses to start without reading it again", async () => {
    Object.assign(mocks, { awake: false, refused: true });
    expect(await get()).toMatchObject({ status: 502, body: { code: "THREAD_FILES_READ_FAILED" } });
    expect(mocks.actions).toEqual([wake]);
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it("never reaches the machine for signed-out requests or another project's thread", async () => {
    mocks.signedIn = false;
    expect((await get()).status).toBe(401);
    mocks.signedIn = true;
    mocks.thread = { ...mocks.thread, projectId: "project-2" };
    expect((await get()).status).toBe(404);
    expect(mocks.run).not.toHaveBeenCalled();
  });
});
