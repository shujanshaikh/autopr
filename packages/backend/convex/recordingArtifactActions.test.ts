import { createHash } from "node:crypto";

import type { Sandboxes, SdkSandboxHandle } from "@autopr/agent/sandbox";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { fakeActionCtx, fakeHandle } from "./lib/effect.test-helper";
import { fakeDb, handlerOf } from "./lib/fakeDb.test-helper";
import { r2 } from "./lib/r2";
import { getDesktopSandboxInternal } from "./projects";
import { uploadScreenshots } from "./recordingArtifactActions";
import { getForUploadInternal, markFailedInternal, markUploadedInternal, markUploadingInternal } from "./recordingArtifacts";
import { getWorktreeContextInternal } from "./threads";

const connect = vi.hoisted(() => vi.fn<Sandboxes["Service"]["connect"]>());

vi.mock("@autopr/agent/sandbox", async (importOriginal) => {
  const original = await importOriginal<typeof import("@autopr/agent/sandbox")>();
  const { Layer } = await import("effect");
  return { ...original, SandboxLayer: Layer.mock(original.Sandboxes)({ connect }) };
});

const internalFunctions: Record<string, unknown> = {
  "threads:getWorktreeContextInternal": getWorktreeContextInternal,
  "projects:getDesktopSandboxInternal": getDesktopSandboxInternal,
  "recordingArtifacts:getForUploadInternal": getForUploadInternal,
  "recordingArtifacts:markUploadingInternal": markUploadingInternal,
  "recordingArtifacts:markUploadedInternal": markUploadedInternal,
  "recordingArtifacts:markFailedInternal": markFailedInternal,
};

const args = { projectId: "project-1", threadId: "thread-1" };
const files = { "before.png": "before", "after.png": "after" };
const screenshotId = (content: string) => createHash("sha256").update(content).digest("hex");
const uploaded = (fileName: keyof typeof files) =>
  ({ fileName, url: `https://autopr.test/pr-screenshots/thread-1/${screenshotId(files[fileName])}` });

function setup(subject: string | null = "owner") {
  const { db, rows } = fakeDb({
    projects: [{ projectId: "project-1", authorId: "owner", repoName: "app" }],
    threads: [{
      ...args, authorId: "owner", sandboxId: "machine-1", worktreeStatus: "ready",
      worktreePath: "/home/user/app", baseBranch: "main", featureBranch: "autopr/fix", headSha: "abc123",
    }],
  });
  const ctx = fakeActionCtx((name, input) => {
    const internal = internalFunctions[name];
    if (!internal) throw new Error(`Unexpected call: ${name}`);
    return handlerOf(internal as never)({ db }, input);
  }, subject);
  return { rows, upload: () => handlerOf(uploadScreenshots)(ctx, args) };
}

const store = vi.spyOn(r2, "store");

beforeEach(() => {
  vi.stubEnv("CONVEX_SITE_URL", "https://autopr.test");
  store.mockReset().mockImplementation(async (_ctx, _body, options) => (options as { key: string }).key);
  connect.mockReset().mockImplementation(() => Effect.succeed({
    sandbox: fakeHandle({ id: "machine-1" }),
    sdk: {
      files: {
        exists: async () => true,
        list: async (directory: string) => Object.entries(files).map(([name, content], index) =>
          ({ path: `${directory}/${name}`, type: "file", size: content.length, modifiedAt: index })),
        read: async (path: string) => new TextEncoder().encode(files[path.split("/").pop() as keyof typeof files]),
      },
    } as unknown as SdkSandboxHandle,
  }));
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("uploadScreenshots", () => {
  it("stores the machine's screenshots and returns their links, once per image across calls", async () => {
    const { rows, upload } = setup();
    const links = [uploaded("before.png"), uploaded("after.png")];

    expect(await upload()).toEqual(links);
    expect(await upload()).toEqual(links);

    expect(connect).toHaveBeenCalledWith({ sandboxId: "machine-1" });
    expect(store.mock.calls.map(([, , options]) => options)).toEqual([
      expect.objectContaining({ key: `screenshots/owner/thread-1/${screenshotId("before")}`, type: "image/png" }),
      expect.objectContaining({ key: `screenshots/owner/thread-1/${screenshotId("after")}`, type: "image/png" }),
    ]);
    expect(rows("recordingArtifacts").map((row) => row.status)).toEqual(["uploaded", "uploaded"]);
  });

  it("returns the other links when one image cannot be stored", async () => {
    store.mockRejectedValueOnce(new Error("Storage is down"));
    const { rows, upload } = setup();

    expect(await upload()).toEqual([uploaded("after.png")]);
    expect(rows("recordingArtifacts").map(({ status, error }) => ({ status, error }))).toEqual([
      { status: "failed", error: "Storage is down" },
      { status: "uploaded", error: undefined },
    ]);
  });

  it("refuses a caller who is not signed in without reaching the machine", async () => {
    await expect(setup(null).upload()).rejects.toMatchObject({ data: { code: "UNAUTHORIZED" } });
    expect(connect).not.toHaveBeenCalled();
  });
});
