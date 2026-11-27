import { describe, expect, it, vi } from "vite-plus/test";

import { ensureComputerUseReady, recoverComputerUseStream, requireNativeSandboxRuntime } from "./legacy";
import { SdkSandboxRuntime } from "./sdk-runtime";

describe("deprecated Promise adapters", () => {
  it("reuses readiness across refreshed Daytona wrappers with one coordination key", async () => {
    const coordinationKey = {};
    const first = { getStatus: vi.fn(async () => ({ status: "active" })), start: vi.fn(async () => undefined) };
    const refreshed = { getStatus: vi.fn(async () => ({ status: "active" })), start: vi.fn(async () => undefined) };

    await ensureComputerUseReady(first, { coordinationKey });
    await ensureComputerUseReady(refreshed, { coordinationKey });

    expect(first.getStatus).toHaveBeenCalledOnce();
    expect(refreshed.getStatus).not.toHaveBeenCalled();
  });

  it("rejects with the readiness diagnostics the backend shows", async () => {
    const computerUse = { getStatus: vi.fn(async () => ({ status: "inactive" })), start: vi.fn(async () => undefined) };
    await expect(ensureComputerUseReady(computerUse, { cacheMs: 0, pollIntervalMs: 0, timeoutMs: 0 }))
      .rejects.toThrow("Sandbox desktop did not become ready");
  });

  it("probes ports through the caller's Promise probe", async () => {
    const computerUse = {
      getStatus: vi.fn(async () => ({ status: "active" })),
      getProcessStatus: vi.fn(async () => ({ running: true })),
      restartProcess: vi.fn(async () => undefined),
      start: vi.fn(async () => undefined),
    };
    const probePort = vi.fn(async () => true);

    await recoverComputerUseStream(computerUse, { pollIntervalMs: 0, timeoutMs: 10, probePort });

    expect(probePort).toHaveBeenCalledWith(5901);
    expect(computerUse.restartProcess).toHaveBeenCalledExactlyOnceWith("novnc");
  });

  it("refuses a desktop on Sandbox SDK providers", () => {
    const runtime = new SdkSandboxRuntime("boat", { id: "boat-1", labels: {} } as never);
    expect(() => requireNativeSandboxRuntime(runtime)).toThrow("Boat sandboxes have no desktop.");
  });
});
