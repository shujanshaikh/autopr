import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { createSandbox, type Capability, type Sandbox } from "@opencoredev/sandbox-sdk";
import { memory } from "@opencoredev/sandbox-sdk/memory";

const freestyleApi = vi.hoisted(() => ({ request: vi.fn(), connect: vi.fn() }));
vi.mock("@opencoredev/sandbox-sdk/freestyle", () => ({
  freestyle: () => ({ api: { request: freestyleApi.request }, connect: freestyleApi.connect }),
}));

import { getSdkSandboxStatus, SdkSandboxRuntime } from "./sdk-runtime";

describe("SdkSandboxRuntime", () => {
  let runtime: SdkSandboxRuntime | undefined;

  afterEach(async () => {
    await runtime?.box.destroy();
    runtime = undefined;
  });

  async function create() {
    const box = await createSandbox(memory(), { labels: { "autopr-project-id": "project" } });
    runtime = new SdkSandboxRuntime("boat", box, "running", "autopr-project");
    return runtime;
  }

  it("keeps its name and labels and reports a running sandbox as started", async () => {
    const sandbox = await create();
    expect(sandbox.name).toBe("autopr-project");
    expect(sandbox.labels["autopr-project-id"]).toBe("project");
    expect(sandbox.state).toBe("started");
    expect(sandbox.autoStopInterval).toBe(60);
  });

  it("runs commands with Daytona-shaped results", async () => {
    const sandbox = await create();
    await expect(sandbox.process.executeCommand("printf hello", "/workspace")).resolves.toMatchObject({
      exitCode: 0,
      stdout: "hello",
      result: "hello",
    });
    await expect(sandbox.process.executeCommand("false")).resolves.toMatchObject({ exitCode: 1 });
    await expect(sandbox.process.executeSessionCommand("s1", { command: "printf ok" }, 30)).resolves.toMatchObject({
      cmdId: "s1",
      exitCode: 0,
      output: "ok",
    });
  });

  it("writes, reads, lists, and removes files", async () => {
    const sandbox = await create();
    await sandbox.fs.uploadFile(new TextEncoder().encode("token"), "/tmp/auth/credential");
    expect(new TextDecoder().decode(await sandbox.fs.downloadFile("/tmp/auth/credential"))).toBe("token");
    expect(await sandbox.fs.listFiles("/tmp/auth")).toEqual([
      expect.objectContaining({ name: "credential", isDir: false }),
    ]);
    await sandbox.fs.deleteFile("/tmp/auth", true);
    expect(await sandbox.box.files.exists("/tmp/auth")).toBe(false);
  });

  it("runs background commands as named SDK processes", async () => {
    const sandbox = await create();
    await expect(sandbox.process.executeSessionCommand("autopr-run-1", { command: "printf started", runAsync: true }))
      .resolves.toMatchObject({ cmdId: "autopr-run-1" });
    await sandbox.box.process("autopr-run-1").wait({ timeoutMs: 5_000 });
    expect(await sandbox.process.listSessions()).toEqual([{
      sessionId: "autopr-run-1",
      commands: [{ id: "autopr-run-1", command: "printf started", exitCode: 0 }],
    }]);
    await expect(sandbox.process.getSessionCommand("autopr-run-1", "autopr-run-1")).resolves.toMatchObject({ exitCode: 0 });
    expect((await sandbox.process.getSessionCommandLogs("autopr-run-1")).output).toContain("started");
    await expect(sandbox.process.deleteSession("autopr-run-1")).resolves.toEqual({ sessionId: "autopr-run-1" });
  });

  it("refuses stdin and ignores unknown sessions on delete", async () => {
    const sandbox = await create();
    await expect(sandbox.process.sendSessionCommandInput()).rejects.toThrow("Boat background commands do not accept input.");
    await expect(sandbox.process.deleteSession("missing")).resolves.toEqual({ sessionId: "missing" });
  });

  /** A Boat sandbox whose API reports `states` in order, one per GET. */
  function boatWith(states: Array<string | { state?: string; stop?: { status: string } }>, status: "running" | "stopped" = "running") {
    const calls: string[] = [];
    const request = vi.fn(async (method: string, path: string) => {
      calls.push(`${method} ${path.replace("/sandboxes/{sandboxId}", "")}`.trim());
      if (method !== "GET") return {};
      const next = states.shift() ?? "ready";
      return { sandbox: typeof next === "string" ? { state: next } : next };
    });
    const box = { id: "boat-1", labels: {}, native: { request } } as unknown as Sandbox<unknown, Capability>;
    return { runtime: new SdkSandboxRuntime("boat", box, status), calls, states };
  }

  async function settle<T>(work: Promise<T>): Promise<T> {
    await vi.advanceTimersByTimeAsync(20_000);
    return await work;
  }

  it("stops and resumes Boat through its API, waiting for each to finish", async () => {
    vi.useFakeTimers();
    try {
      const boat = boatWith(["ready", "archiving", "archived"]);
      await settle(boat.runtime.stop());
      expect(boat.calls).toEqual(["GET", "POST /stop", "GET", "GET"]);
      expect(boat.runtime.state).toBe("stopped");

      // Boat refuses a resume before the stop finishes, and resumes take a while.
      boat.calls.length = 0;
      boat.states.push("archiving", "archived", "provisioning", "ready");
      await settle(boat.runtime.start());
      expect(boat.calls).toEqual(["GET", "GET", "POST /resume", "GET", "GET"]);
      expect(boat.runtime.state).toBe("started");
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not resume a Boat sandbox that is already running or starting", async () => {
    vi.useFakeTimers();
    try {
      const running = boatWith(["ready", "ready"], "stopped");
      await settle(running.runtime.start());
      expect(running.calls).not.toContain("POST /resume");

      const starting = boatWith(["provisioning", "provisioning", "ready"], "stopped");
      await settle(starting.runtime.start());
      expect(starting.calls).not.toContain("POST /resume");
      expect(starting.runtime.state).toBe("started");
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits out a Boat stop already in progress without stopping again", async () => {
    vi.useFakeTimers();
    try {
      const boat = boatWith(["archiving", "archiving", "archived"], "stopped");
      await settle(boat.runtime.stop());
      expect(boat.calls).toEqual(["GET", "GET", "GET"]);

      const stopped = boatWith(["archived"], "stopped");
      await settle(stopped.runtime.stop());
      expect(stopped.calls).toEqual(["GET"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports a failed Boat stop instead of waiting it out", async () => {
    const boat = boatWith(["ready", { state: "error", stop: { status: "failed" } }]);
    await expect(boat.runtime.stop()).rejects.toThrow("could not save the sandbox's disk");
  });

  it("reads Freestyle's state without waking a paused VM", async () => {
    freestyleApi.request.mockResolvedValue({ id: "vm-1", state: "paused" });
    await expect(getSdkSandboxStatus("freestyle", "vm-1")).resolves.toBe("paused");
    expect(freestyleApi.request).toHaveBeenCalledWith("GET", "/v5/vms/{vmId}", { params: { vmId: "vm-1" } });
    // Freestyle's connect reads a file inside the VM, which would wake it.
    expect(freestyleApi.connect).not.toHaveBeenCalled();
  });
});
