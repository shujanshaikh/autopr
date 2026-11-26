import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { createHmac } from "node:crypto";

const mocks = vi.hoisted(() => ({
  connect: vi.fn(),
  create: vi.fn(),
  fill: vi.fn((name: string) => `secret:${name}`),
  getInfo: vi.fn(),
  kill: vi.fn(),
}));

vi.mock("e2b", () => ({
  CommandExitError: class CommandExitError extends Error {},
  FileNotFoundError: class FileNotFoundError extends Error {},
  Sandbox: class Sandbox {
    static connect = mocks.connect;
    static create = mocks.create;
    static getInfo = mocks.getInfo;
    static kill = mocks.kill;
  },
  SandboxNotFoundError: class SandboxNotFoundError extends Error {},
  Secret: class Secret {
    static create = vi.fn();
    static destroy = vi.fn();
    static fill = mocks.fill;
    static update = vi.fn();
  },
}));

import { SandboxNotFoundError } from "e2b";
import {
  createE2BSandbox,
  E2B_ENV_MANIFEST,
  E2BSandboxRuntime,
  getE2BSandboxInfo,
  getE2BSandboxWithoutStarting,
} from "./e2b";
import { SandboxRuntimeNotStartedError } from "./errors";

function sdkSandbox(id = "e2b-test") {
  return {
    sandboxId: id,
    commands: {
      connect: vi.fn(),
      kill: vi.fn(async () => true),
      run: vi.fn(async (_command: string, _options?: unknown) => ({ exitCode: 0, stdout: "ok", stderr: "" })),
    },
    files: {
      list: vi.fn(async () => []),
      read: vi.fn(async () => "{}"),
      remove: vi.fn(async () => undefined),
      write: vi.fn(async () => undefined),
    },
    getHost: vi.fn((port: number) => `${port}-${id}.e2b.test`),
    setTimeout: vi.fn(async () => undefined),
  };
}

describe("E2B sandbox adapter", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("creates the CUA template with pause and auto-resume lifecycle settings", async () => {
    const sdk = sdkSandbox("created-e2b");
    mocks.create.mockResolvedValue(sdk);

    const sandbox = await createE2BSandbox({
      labels: { "autopr-project-id": "project-1" },
      name: "autopr-project-1",
      template: "autopr",
    });

    expect(sandbox.id).toBe("created-e2b");
    expect(mocks.create).toHaveBeenCalledWith("autopr", expect.objectContaining({
      timeoutMs: 900_000,
      lifecycle: {
        onTimeout: { action: "pause", keepMemory: true },
        autoResume: true,
      },
      metadata: expect.objectContaining({
        "autopr-project-id": "project-1",
        autoprProvider: "e2b",
        autoprSandboxName: "autopr-project-1",
      }),
      network: expect.objectContaining({ allowPublicTraffic: true }),
    }));
  });

  it("runs AutoPR's CUA gateway instead of an E2B computer-use API", async () => {
    const sdk = sdkSandbox();
    const sandbox = new E2BSandboxRuntime(sdk as never);

    await sandbox.computerUse.start();

    expect(sdk.commands.run).toHaveBeenCalledWith(
      "/opt/autopr/bin/autopr-desktop start",
      expect.objectContaining({ timeoutMs: 120_000 }),
    );
  });

  it("signs expiring preview routes through the E2B preview gateway", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-23T12:00:00.000Z"));
    const sdk = sdkSandbox();
    const secret = "a".repeat(64);
    sdk.files.read.mockResolvedValueOnce(`${secret}\n`);
    const sandbox = new E2BSandboxRuntime(sdk as never);

    const preview = await sandbox.getSignedPreviewUrl(6_080, 600);
    const expiresAt = Math.floor(Date.now() / 1_000) + 600;
    const signature = createHmac("sha256", secret)
      .update(`${expiresAt}:6080`)
      .digest("base64url");

    expect(sdk.files.read).toHaveBeenCalledWith("/home/autopr/.autopr/preview-secret");
    expect(sdk.commands.run).toHaveBeenCalledWith(
      "/opt/autopr/bin/autopr-desktop process-status preview",
      expect.objectContaining({ timeoutMs: 30_000 }),
    );
    expect(sdk.getHost).toHaveBeenCalledWith(6_090);
    expect(preview).toEqual({
      url: `https://6090-e2b-test.e2b.test/v1/${expiresAt}/6080/${signature}`,
    });
    vi.useRealTimers();
  });

  it("refreshes activity with the 15-minute inactivity window", async () => {
    const sdk = sdkSandbox();
    const sandbox = new E2BSandboxRuntime(sdk as never);

    await sandbox.refreshActivity();

    expect(sandbox.autoStopInterval).toBe(15);
    expect(sandbox).not.toHaveProperty("autoArchiveInterval");
    expect(sdk.setTimeout).toHaveBeenCalledWith(900_000);
  });

  it("applies the caller deadline when resuming an E2B sandbox", async () => {
    const sdk = sdkSandbox("paused-e2b");
    const resumed = sdkSandbox("paused-e2b");
    mocks.connect.mockResolvedValueOnce(resumed);
    const sandbox = new E2BSandboxRuntime(sdk as never, { state: "paused" });

    await sandbox.start(45);

    expect(mocks.connect).toHaveBeenCalledWith("paused-e2b", {
      timeoutMs: 900_000,
      requestTimeoutMs: 45_000,
    });
    expect(sandbox.state).toBe("started");
  });

  it("groups recording startup before writing the ffmpeg pid", async () => {
    const sdk = sdkSandbox();
    const sandbox = new E2BSandboxRuntime(sdk as never);

    await sandbox.computerUse.recording.start();

    const command = sdk.commands.run.mock.calls[0]?.[0];
    expect(command).toContain("& printf '%s' \"$!\"");
    expect(command).not.toContain("& &&");
  });

  it("injects E2B secret references into SDK command environments", async () => {
    const sdk = sdkSandbox();
    sdk.files.read.mockResolvedValueOnce(JSON.stringify({ API_TOKEN: "autopr-token" }));
    const sandbox = new E2BSandboxRuntime(sdk as never);

    await sandbox.process.executeCommand("printenv", "/home/autopr/repo", { LOCAL_FLAG: "yes" });

    expect(sdk.files.read).toHaveBeenCalledWith(E2B_ENV_MANIFEST);
    expect(mocks.fill).toHaveBeenCalledWith("autopr-token");
    expect(sdk.commands.run).toHaveBeenCalledWith("printenv", expect.objectContaining({
      cwd: "/home/autopr/repo",
      envs: {
        API_TOKEN: "secret:autopr-token",
        LOCAL_FLAG: "yes",
      },
    }));
  });

  it("checks paused state without auto-resuming read-only operations", async () => {
    mocks.getInfo.mockResolvedValueOnce({ state: "paused" });

    await expect(getE2BSandboxWithoutStarting("paused-e2b")).rejects.toMatchObject({
      code: "SANDBOX_RUNTIME_NOT_STARTED",
      state: "paused",
    } satisfies Partial<SandboxRuntimeNotStartedError>);
    expect(mocks.connect).not.toHaveBeenCalled();
  });

  it("does not renew the inactivity deadline during Git status polling", async () => {
    mocks.getInfo.mockResolvedValueOnce({ state: "running" });
    mocks.connect.mockResolvedValueOnce(sdkSandbox("read-only-e2b"));

    await getE2BSandboxWithoutStarting("read-only-e2b");

    expect(mocks.connect).toHaveBeenCalledWith("read-only-e2b", {
      timeoutMs: 0,
      requestTimeoutMs: 120_000,
    });
  });

  it("treats only a confirmed missing sandbox as gone when reading its info", async () => {
    mocks.getInfo.mockRejectedValueOnce(new SandboxNotFoundError("gone"));
    await expect(getE2BSandboxInfo("deleted-e2b")).resolves.toBeNull();

    mocks.getInfo.mockRejectedValueOnce(new Error("E2B request failed (500)"));
    await expect(getE2BSandboxInfo("flaky-e2b")).rejects.toThrow("500");
  });

  it("does not silently drop environment variables when the manifest cannot be read", async () => {
    const sdk = sdkSandbox("manifest-failure-e2b");
    sdk.files.read.mockRejectedValueOnce(new Error("connection lost"));
    const sandbox = new E2BSandboxRuntime(sdk as never);

    await expect(sandbox.process.executeCommand("pnpm build")).rejects.toThrow("connection lost");
    expect(sdk.commands.run).not.toHaveBeenCalled();
  });
});
