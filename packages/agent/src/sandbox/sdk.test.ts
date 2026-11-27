import { describe, expect, it } from "@effect/vitest";
import { spawnSync } from "node:child_process";
import type { ExecInput, Provider } from "@opencoredev/sandbox-sdk/provider";
import { Effect, Layer } from "effect";
import { beforeEach, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  exec: vi.fn(),
  connect: vi.fn(),
  destroy: vi.fn(),
  startProcess: vi.fn(),
  provider: undefined as undefined | { destroy(id: string): Promise<void> },
  connected: undefined as undefined | Provider,
}));

vi.mock("@opencoredev/sandbox-sdk/e2b", () => ({
  e2b: () => {
    mocks.provider = {
      name: "e2b",
      capabilities: new Set(),
      connect: mocks.connect,
      destroy: mocks.destroy,
      native: () => ({}),
      exec: mocks.exec,
      startProcess: mocks.startProcess,
      files: { writeCreatesParents: true },
    } as never;
    return mocks.provider;
  },
}));
vi.mock("@opencoredev/sandbox-sdk", async (original) => {
  const sdk = await original<typeof import("@opencoredev/sandbox-sdk")>();
  return {
    ...sdk,
    connectSandbox: (provider: Provider, ...rest: [string, { recoverSecrets: false }]) => {
      mocks.connected = provider;
      return sdk.connectSandbox(provider, ...rest);
    },
  };
});

import { fakeDriver, testConfig } from "../test/sandboxes";
import { DaytonaSandboxes } from "./daytona";
import { E2BApi, E2BSandboxes } from "./e2b";
import { Sandboxes } from "./sandboxes";
import { SdkSandboxes } from "./sdk-runtime";

const sdk = {
  sandboxId: "sdk-integration",
  files: { read: vi.fn(), write: vi.fn(), makeDir: vi.fn() },
  setTimeout: vi.fn(),
};
const api = {
  connect: vi.fn(() => Effect.succeed(sdk)),
  create: vi.fn(() => Effect.succeed(sdk)),
  getInfo: vi.fn(() => Effect.succeed({ state: "running" })),
  pause: vi.fn(() => Effect.void),
  kill: vi.fn(() => Effect.void),
};

const testLayer = Sandboxes.layerNoDeps.pipe(
  Layer.provide(Layer.mergeAll(
    E2BSandboxes.layerNoDeps.pipe(Layer.provide(Layer.succeed(E2BApi, api as unknown as E2BApi["Service"]))),
    Layer.succeed(DaytonaSandboxes, DaytonaSandboxes.of(fakeDriver())),
    Layer.succeed(SdkSandboxes, SdkSandboxes.of(fakeDriver())),
  )),
  Layer.provide(testConfig()),
);

/** Connects to the E2B sandbox, closing the SDK handle when the test ends. */
const connected = (sandboxId?: string) => Effect.acquireRelease(
  Sandboxes.use((sandboxes) => sandboxes.connect({ provider: "e2b", sandboxId })),
  ({ sdk: handle }) => Effect.promise(() => handle.close()),
);

describe("Sandbox SDK on E2B", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.connect.mockResolvedValue({ id: sdk.sandboxId, state: "running", labels: {}, createdAt: Date.now() });
    sdk.files.read.mockResolvedValue('{"TOKEN":"project-token"}');
    mocks.exec.mockImplementation(async (_id: string, input: ExecInput) => {
      input.onChunk({ stream: "stdout", text: "hello" });
      return { exitCode: 0, timedOut: false };
    });
  });

  it.effect("uses the package's command API while retaining the E2B user and current environment", () => Effect.gen(function* () {
    const { sdk: sandbox } = yield* connected(sdk.sandboxId);
    const command = "printf '%s' \"$TOKEN\"";
    const result = yield* Effect.promise(() => sandbox.run(command, { cwd: "/home/autopr/repo", env: { TOKEN: "override" } }));
    expect(result).toMatchObject({ ok: true, stdout: "hello", exitCode: 0 });
    const input = mocks.exec.mock.calls[0]![1] as ExecInput;
    expect(input).toMatchObject({ cwd: "/home/autopr/repo", env: { TOKEN: "override" } });
    // Parse the generated shell without running runuser or contacting a sandbox.
    const parsed = spawnSync("bash", ["-c", 'eval "set -- $AUTOPR_TEST_COMMAND"; eval "set -- $7"; printf "%s" "$5"'], {
      encoding: "utf8", env: { ...process.env, AUTOPR_TEST_COMMAND: input.command },
    });
    expect(parsed.status).toBe(0);
    expect(parsed.stdout).toBe(command);
    expect(input.command).toMatch(/^runuser -u e2b -- bash -lc /);
    expect(sdk.setTimeout).toHaveBeenCalledWith(900_000);

    sdk.files.read.mockResolvedValue('{"TOKEN":"rotated-token"}');
    yield* Effect.promise(() => sandbox.run("echo ok", { cwd: "/home/autopr/repo" }));
    expect(mocks.exec.mock.calls[1]![1].env.TOKEN).toBe("${e2b.secrets.rotated-token}");
  }).pipe(Effect.provide(testLayer)));

  it.effect("starts background processes like commands and never lets the SDK destroy the sandbox", () => Effect.gen(function* () {
    yield* connected(sdk.sandboxId);
    yield* Effect.promise(() => mocks.connected!.startProcess!(sdk.sandboxId, {
      command: "pnpm dev",
      cwd: "/workspace",
      env: { PORT: "3000" },
      onChunk() {},
    }));
    const input = mocks.startProcess.mock.calls[0]![1] as ExecInput;
    expect(input.command).toBe("runuser -u e2b -- bash -lc 'pnpm dev'");
    expect(input.env).toEqual({ TOKEN: "${e2b.secrets.project-token}", PORT: "3000" });

    // The SDK's E2B transport calls destroy when it cannot kill a cancelled command.
    yield* Effect.promise(() => mocks.provider!.destroy(sdk.sandboxId));
    expect(mocks.destroy).not.toHaveBeenCalled();
  }).pipe(Effect.provide(testLayer)));

  it.effect("cleans up a newly provisioned sandbox when SDK attachment fails", () => Effect.gen(function* () {
    mocks.connect.mockRejectedValueOnce(new Error("connection failed"));
    const error = yield* Effect.flip(Sandboxes.use((sandboxes) => sandboxes.connect({ provider: "e2b" })));
    expect(error.message).toContain("connection failed");
    expect(api.kill).toHaveBeenCalledWith(sdk.sandboxId);
  }).pipe(Effect.provide(testLayer)));

  it.effect("leaves an existing sandbox intact when SDK attachment fails", () => Effect.gen(function* () {
    mocks.connect.mockRejectedValueOnce(new Error("connection failed"));
    const error = yield* Effect.flip(Sandboxes.use((sandboxes) => sandboxes.connect({ provider: "e2b", sandboxId: sdk.sandboxId })));
    expect(error.message).toContain("connection failed");
    expect(api.kill).not.toHaveBeenCalled();
  }).pipe(Effect.provide(testLayer)));

  it.effect("writes binary files through the native user without changing their bytes", () => Effect.gen(function* () {
    const { sdk: sandbox } = yield* connected(sdk.sandboxId);
    const bytes = new Uint8Array([0, 255, 10, 128]);
    yield* Effect.promise(() => sandbox.files.write("/home/autopr/repo/asset.bin", bytes));
    const [path, data] = sdk.files.write.mock.calls[0]!;
    expect(path).toBe("/home/autopr/repo/asset.bin");
    expect(new Uint8Array(data)).toEqual(bytes);
  }).pipe(Effect.provide(testLayer)));

  it.effect("preserves the SDK's non-throwing git failure result", () => Effect.gen(function* () {
    mocks.exec.mockImplementation(async (_id: string, input: ExecInput) => {
      input.onChunk({ stream: "stderr", text: "repository not found" });
      return { exitCode: 128, timedOut: false };
    });
    const { sdk: sandbox } = yield* connected(sdk.sandboxId);
    const result = yield* Effect.promise(() => sandbox.git.clone("https://example.com/repo.git", { dir: "/home/autopr/repo" }));
    expect(result).toMatchObject({ ok: false, exitCode: 128, stderr: "repository not found" });
  }).pipe(Effect.provide(testLayer)));
});
