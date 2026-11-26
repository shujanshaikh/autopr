import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  run: vi.fn(),
  getSandboxContext: vi.fn(),
}));

vi.mock("./index", () => ({
  getSandboxContext: mocks.getSandboxContext,
}));

import { executeSandboxCommand } from "./execute";

const WORK_DIR = "/work/repo";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getSandboxContext.mockResolvedValue({ sandbox: { id: "sandbox-execute-test", run: mocks.run }, workDir: WORK_DIR });
});

describe("executeSandboxCommand", () => {
  it("passes command, environment and millisecond timeout to the SDK", async () => {
    mocks.run.mockResolvedValue({ exitCode: 0, stdout: "ok", stderr: "", output: "ok", timedOut: false });
    await expect(executeSandboxCommand("pnpm test", {
      timeout: 30, env: { CI: "false" }, sandboxOptions: { provider: "daytona", workDir: WORK_DIR },
    })).resolves.toMatchObject({ exitCode: 0, output: "ok", timedOut: false });
    expect(mocks.run).toHaveBeenCalledWith("export CI='false'; pnpm test", {
      cwd: WORK_DIR, timeoutMs: 30_000, maxOutputBytes: 16 * 1024 * 1024,
    });
  });

  it("preserves timeout output and maps the SDK's null exit code to 124", async () => {
    mocks.run.mockResolvedValue({ exitCode: null, stdout: "partial", stderr: "", output: "partial", timedOut: true });
    await expect(executeSandboxCommand("sleep 60", { timeout: 1, sandboxOptions: { provider: "daytona", workDir: WORK_DIR } })).resolves.toMatchObject({
      exitCode: 124, output: "partial", timedOut: true, timeout: 1,
    });
  });
});
