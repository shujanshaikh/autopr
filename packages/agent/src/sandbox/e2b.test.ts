import { assert, describe, expect, it } from "@effect/vitest";
import { createHmac } from "node:crypto";
import { Effect, Layer, Option } from "effect";
import { TestClock } from "effect/testing";
import { beforeEach, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  connect: vi.fn(),
  fill: vi.fn((name: string) => `secret:${name}`),
}));

vi.mock("e2b", () => {
  class E2BError extends Error {}
  return {
    CommandExitError: class CommandExitError extends E2BError {},
    FileNotFoundError: class FileNotFoundError extends E2BError {},
    NotFoundError: class NotFoundError extends E2BError {},
    RateLimitError: class RateLimitError extends E2BError {},
    SandboxNotFoundError: class SandboxNotFoundError extends E2BError {},
    TimeoutError: class TimeoutError extends E2BError {},
    Sandbox: class Sandbox {
      static connect = mocks.connect;
    },
    Secret: class Secret {
      static fill = mocks.fill;
    },
  };
});

import { SandboxNotFoundError } from "e2b";
import { testConfig } from "../test/sandboxes";
import { E2B_ENV_MANIFEST, E2BApi, e2bCommandEnvironment, e2bPreviewUrl, E2BSandboxes } from "./e2b";
import { SandboxError, SandboxNotFound, SandboxProviderFailure } from "./errors";

function sdkSandbox(id = "e2b-test") {
  return {
    sandboxId: id,
    commands: {
      run: vi.fn(async (_command: string, _options?: unknown) => ({ exitCode: 0, stdout: "ok", stderr: "" })),
    },
    files: {
      list: vi.fn(async () => []),
      read: vi.fn(async (_path: string) => "{}"),
      remove: vi.fn(async () => undefined),
      write: vi.fn(async () => undefined),
    },
    getHost: vi.fn((port: number) => `${port}-${id}.e2b.test`),
    setTimeout: vi.fn(async () => undefined),
  };
}

const api = {
  connect: vi.fn(),
  create: vi.fn(),
  fork: vi.fn(),
  getInfo: vi.fn(),
  pause: vi.fn(() => Effect.void),
  kill: vi.fn(() => Effect.void),
  createSnapshot: vi.fn(() => Effect.succeed("team/snapshot-1:default")),
  deleteSnapshot: vi.fn(() => Effect.void),
};

const testLayer = E2BSandboxes.layerNoDeps.pipe(
  Layer.provide(Layer.succeed(E2BApi, api as unknown as E2BApi["Service"])),
  Layer.provide(testConfig()),
);

describe("E2B sandboxes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.effect("creates the CUA template with pause and auto-resume lifecycle settings", () => Effect.gen(function* () {
    api.create.mockReturnValue(Effect.succeed(sdkSandbox("created-e2b")));

    const sandbox = yield* E2BSandboxes.use((e2b) => e2b.create({
      provider: "e2b",
      labels: { "autopr-project-id": "project-1" },
      name: "autopr-project-1",
    }));

    assert.strictEqual(sandbox.id, "created-e2b");
    assert.strictEqual(sandbox.name, "autopr-project-1");
    expect(api.create).toHaveBeenCalledWith("autopr", expect.objectContaining({
      timeoutMs: 120_000,
      lifecycle: { onTimeout: { action: "pause", keepMemory: true }, autoResume: true },
      metadata: expect.objectContaining({
        "autopr-project-id": "project-1",
        autoprProvider: "e2b",
        autoprSandboxName: "autopr-project-1",
      }),
      network: { allowPublicTraffic: true },
    }));
  }).pipe(Effect.provide(testLayer)));

  it.effect("snapshots a sandbox and boots a thread machine from that snapshot with the same pause lifecycle", () => Effect.gen(function* () {
    api.create.mockReturnValue(Effect.succeed(sdkSandbox("thread-e2b")));

    const snapshotId = yield* E2BSandboxes.use((e2b) => e2b.snapshot({ provider: "e2b", sandboxId: "base-e2b" }, "ignored"));
    const thread = yield* E2BSandboxes.use((e2b) => e2b.create({ provider: "e2b", snapshot: snapshotId }));

    expect(api.createSnapshot).toHaveBeenCalledWith("base-e2b");
    expect(thread.snapshot).toBe("team/snapshot-1:default");
    expect(api.create).toHaveBeenCalledWith("team/snapshot-1:default", expect.objectContaining({
      lifecycle: { onTimeout: { action: "pause", keepMemory: true }, autoResume: true },
    }));
  }).pipe(Effect.provide(testLayer)));

  it.effect("forks a machine that outlives the default idle timeout while a sub-agent works", () => Effect.gen(function* () {
    const forked = sdkSandbox("forked-e2b");
    api.fork.mockReturnValue(Effect.succeed(forked));

    const handle = Option.getOrThrow(yield* E2BSandboxes.use((e2b) => e2b.fork!({ provider: "e2b", sandboxId: "parent-e2b" })));
    yield* handle.desktop!.refreshActivity;

    assert.strictEqual(handle.id, "forked-e2b");
    expect(api.fork).toHaveBeenCalledWith("parent-e2b", { timeoutMs: 3_600_000, requestTimeoutMs: 120_000 });
    expect(forked.setTimeout).toHaveBeenCalledWith(3_600_000);
  }).pipe(Effect.provide(testLayer)));

  it.effect("forks one child of a parent at a time", () => Effect.gen(function* () {
    let forking = 0;
    let overlapped = false;
    api.fork.mockImplementation((_sandboxId: string) => Effect.gen(function* () {
      forking += 1;
      overlapped ||= forking > 1;
      yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 5)));
      forking -= 1;
      return sdkSandbox(`fork-${api.fork.mock.calls.length}`);
    }));

    yield* Effect.all([1, 2, 3].map(() => E2BSandboxes.use((e2b) => e2b.fork!({ provider: "e2b", sandboxId: "parent-e2b" }))), {
      concurrency: "unbounded",
    });

    expect(api.fork).toHaveBeenCalledTimes(3);
    expect(overlapped).toBe(false);
  }).pipe(Effect.provide(testLayer)));

  it.effect("checks paused state without auto-resuming read-only operations", () => Effect.gen(function* () {
    api.getInfo.mockReturnValue(Effect.succeed({ state: "paused" }));

    const error = yield* Effect.flip(E2BSandboxes.use((e2b) => e2b.inspect({ provider: "e2b", sandboxId: "paused-e2b" })));

    expect(error.reason).toMatchObject({ code: "SANDBOX_RUNTIME_NOT_STARTED", state: "paused" });
    expect(api.connect).not.toHaveBeenCalled();
  }).pipe(Effect.provide(testLayer)));

  it.effect("does not renew the inactivity deadline during Git status polling", () => Effect.gen(function* () {
    api.getInfo.mockReturnValue(Effect.succeed({ state: "running" }));
    api.connect.mockReturnValue(Effect.succeed(sdkSandbox("read-only-e2b")));

    yield* E2BSandboxes.use((e2b) => e2b.inspect({ provider: "e2b", sandboxId: "read-only-e2b" }));

    expect(api.connect).toHaveBeenCalledWith("read-only-e2b", { timeoutMs: 0, requestTimeoutMs: 120_000 });
  }).pipe(Effect.provide(testLayer)));

  it.effect("reuses a resumed connection briefly and forgets it on pause", () => Effect.gen(function* () {
    api.getInfo.mockReturnValue(Effect.succeed({ state: "running" }));
    api.connect.mockReturnValue(Effect.succeed(sdkSandbox("resumed-e2b")));
    const e2b = yield* E2BSandboxes;
    const target = { provider: "e2b" as const, sandboxId: "resumed-e2b" };

    const first = yield* e2b.start(target);
    assert.strictEqual(yield* e2b.start(target), first);
    yield* e2b.stop(target);
    yield* e2b.start(target);

    expect(api.connect).toHaveBeenCalledTimes(2);
    expect(api.connect).toHaveBeenCalledWith("resumed-e2b", { timeoutMs: 120_000, requestTimeoutMs: 120_000 });
    expect(api.pause).toHaveBeenCalledWith("resumed-e2b");
  }).pipe(Effect.provide(testLayer)));

  it.effect("treats only a confirmed missing sandbox as gone when reading its info", () => Effect.gen(function* () {
    const e2b = yield* E2BSandboxes;
    api.getInfo.mockReturnValueOnce(Effect.fail(new SandboxError({
      provider: "e2b",
      reason: new SandboxNotFound({ message: "gone", cause: new SandboxNotFoundError("gone") }),
    })));
    assert.isTrue(Option.isNone(yield* e2b.info("deleted-e2b")));

    api.getInfo.mockReturnValueOnce(Effect.fail(new SandboxError({
      provider: "e2b",
      reason: new SandboxProviderFailure({ message: "E2B request failed (500)" }),
    })));
    const error = yield* Effect.flip(e2b.info("flaky-e2b"));
    expect(error.message).toContain("500");
  }).pipe(Effect.provide(testLayer)));

  it.effect("signs expiring preview routes through the E2B preview gateway", () => Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-08-23T12:00:00.000Z"));
    const sdk = sdkSandbox();
    const secret = "a".repeat(64);
    sdk.files.read.mockResolvedValueOnce(`${secret}\n`);

    const url = yield* e2bPreviewUrl(sdk as never, 6_080, 600);

    const expiresAt = Math.floor(Date.parse("2026-08-23T12:00:00.000Z") / 1_000) + 600;
    const signature = createHmac("sha256", secret).update(`${expiresAt}:6080`).digest("base64url");
    expect(sdk.files.read).toHaveBeenCalledWith("/home/autopr/.autopr/preview-secret");
    expect(sdk.commands.run).toHaveBeenCalledWith(
      "/opt/autopr/bin/autopr-desktop process-status preview",
      expect.objectContaining({ timeoutMs: 30_000 }),
    );
    expect(sdk.getHost).toHaveBeenCalledWith(6_090);
    assert.strictEqual(url, `https://6090-e2b-test.e2b.test/v1/${expiresAt}/6080/${signature}`);
  }));
});

describe("E2B sandbox handles", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const created = (sdk: ReturnType<typeof sdkSandbox>) => Effect.gen(function* () {
    api.create.mockReturnValue(Effect.succeed(sdk));
    return yield* E2BSandboxes.use((e2b) => e2b.create({ provider: "e2b", name: "autopr-project-1" }));
  });

  it.effect("keeps the labels and name it was created with", () => Effect.gen(function* () {
    api.create.mockReturnValue(Effect.succeed(sdkSandbox("labeled-e2b")));
    const sandbox = yield* E2BSandboxes.use((e2b) => e2b.create({
      provider: "e2b",
      name: "autopr-project-1",
      labels: { "autopr-project-id": "project-1" },
    }));
    assert.strictEqual(sandbox.name, "autopr-project-1");
    assert.strictEqual(sandbox.labels["autopr-project-id"], "project-1");

    api.getInfo.mockReturnValue(Effect.succeed({ state: "running", name: "ignored", metadata: { ...sandbox.labels } }));
    api.connect.mockReturnValue(Effect.succeed(sdkSandbox("labeled-e2b")));
    const inspected = yield* E2BSandboxes.use((e2b) => e2b.inspect({ provider: "e2b", sandboxId: "labeled-e2b" }));
    assert.strictEqual(inspected.name, "autopr-project-1");
    assert.strictEqual(inspected.labels["autopr-project-id"], "project-1");
  }).pipe(Effect.provide(testLayer)));

  it.effect("runs AutoPR's CUA gateway instead of an E2B computer-use API", () => Effect.gen(function* () {
    const sdk = sdkSandbox();
    yield* (yield* created(sdk)).desktop!.computerUse.start;
    expect(sdk.commands.run).toHaveBeenCalledWith(
      "/opt/autopr/bin/autopr-desktop start",
      expect.objectContaining({ timeoutMs: 120_000 }),
    );
  }).pipe(Effect.provide(testLayer)));

  it.effect("refreshes activity with the two-minute inactivity window", () => Effect.gen(function* () {
    const sdk = sdkSandbox();
    yield* (yield* created(sdk)).desktop!.refreshActivity;
    expect(sdk.setTimeout).toHaveBeenCalledWith(120_000);
  }).pipe(Effect.provide(testLayer)));

  it.effect("groups recording startup before writing the ffmpeg pid", () => Effect.gen(function* () {
    const sdk = sdkSandbox();
    yield* (yield* created(sdk)).desktop!.recordings.start();
    const command = sdk.commands.run.mock.calls[0]?.[0];
    expect(command).toContain("& printf '%s' \"$!\"");
    expect(command).not.toContain("& &&");
  }).pipe(Effect.provide(testLayer)));

  it.effect("completes a recording with its duration and size", () => Effect.gen(function* () {
    const sdk = sdkSandbox();
    sdk.files.read.mockResolvedValueOnce(JSON.stringify({
      id: "recording-1",
      fileName: "recording-1.mp4",
      filePath: "/home/autopr/.autopr/recordings/recording-1.mp4",
      status: "recording",
      startTime: "2026-08-23T12:00:00.000Z",
    }));
    sdk.commands.run.mockImplementation(async (command: string) =>
      ({ exitCode: 0, stdout: command.startsWith("stat") ? "2048\n" : "", stderr: "" }));
    yield* TestClock.setTime(Date.parse("2026-08-23T12:00:02.000Z"));

    const stopped = yield* (yield* created(sdk)).desktop!.recordings.stop("recording-1");

    expect(stopped).toMatchObject({ id: "recording-1", status: "completed", sizeBytes: 2048, durationSeconds: 2 });
    expect(sdk.files.write).toHaveBeenCalledWith(
      "/home/autopr/.autopr/recordings/recording-1.json",
      expect.stringContaining('"status":"completed"'),
    );
  }).pipe(Effect.provide(testLayer)));

  it.effect("runs native commands with the secret manifest under the caller's env", () => Effect.gen(function* () {
    const sdk = sdkSandbox();
    const { nativeShell } = yield* created(sdk);
    sdk.files.read.mockResolvedValueOnce(JSON.stringify({ API_TOKEN: "autopr-token", "BAD-NAME": "ignored" }));

    const result = yield* nativeShell.exec("printenv", {
      cwd: "/home/autopr/repo",
      env: { LOCAL_FLAG: "yes" },
      timeoutSeconds: 30,
    });

    expect(sdk.files.read).toHaveBeenCalledWith(E2B_ENV_MANIFEST);
    expect(mocks.fill).toHaveBeenCalledWith("autopr-token");
    expect(sdk.commands.run).toHaveBeenCalledWith("printenv", {
      cwd: "/home/autopr/repo",
      envs: { API_TOKEN: "secret:autopr-token", LOCAL_FLAG: "yes" },
      timeoutMs: 30_000,
    });
    assert.deepStrictEqual(result, { exitCode: 0, stdout: "ok", stderr: "", output: "ok" });
  }).pipe(Effect.provide(testLayer)));

  it.effect("does not run a command without its environment when the manifest cannot be read", () => Effect.gen(function* () {
    const sdk = sdkSandbox("manifest-failure-e2b");
    const { nativeShell } = yield* created(sdk);
    sdk.files.read.mockRejectedValueOnce(new Error("connection lost"));

    const error = yield* Effect.flip(nativeShell.exec("pnpm build"));

    expect(error.message).toContain("connection lost");
    expect(sdk.commands.run).not.toHaveBeenCalled();
  }).pipe(Effect.provide(testLayer)));

  it.effect("writes and removes files through E2B's file API", () => Effect.gen(function* () {
    const sdk = sdkSandbox();
    const { nativeShell } = yield* created(sdk);
    yield* nativeShell.writeFile("/tmp/askpass/helper", "#!/bin/sh");
    yield* nativeShell.removeDirectory("/tmp/askpass");
    expect(sdk.files.write).toHaveBeenCalledWith("/tmp/askpass/helper", "#!/bin/sh");
    expect(sdk.files.remove).toHaveBeenCalledWith("/tmp/askpass");
  }).pipe(Effect.provide(testLayer)));

  it.effect("reads a manifest without entries as no environment", () => Effect.gen(function* () {
    const sdk = sdkSandbox();
    sdk.files.read.mockResolvedValueOnce(JSON.stringify({ "BAD-NAME": "ignored" }));
    assert.isUndefined(yield* e2bCommandEnvironment(sdk as never));
  }));
});
