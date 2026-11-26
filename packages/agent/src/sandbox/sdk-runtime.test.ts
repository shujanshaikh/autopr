import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { createSandbox, type Capability, type Sandbox } from "@opencoredev/sandbox-sdk";
import { memory } from "@opencoredev/sandbox-sdk/memory";

const boatStates = vi.hoisted(() => [] as string[]);
vi.mock("@opencoredev/sandbox-sdk/boat", () => ({
  boat: () => ({
    connect: async (id: string) => ({ id, labels: {}, createdAt: 0, state: boatStates.shift() ?? "running" }),
  }),
}));

import { SdkSandboxRuntime } from "./sdk-runtime";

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

  it("stops and resumes Boat through its API, keeping the sandbox", async () => {
    // Boat archives the sandbox after accepting the stop: saving the disk takes a while.
    const archiveStates = ["archiving", "archived"];
    const request = vi.fn(async (method: string) =>
      method === "GET" ? { sandbox: { state: archiveStates.shift() } } : {});
    const box = { id: "boat-1", labels: {}, native: { request } } as unknown as Sandbox<unknown, Capability>;
    const boat = new SdkSandboxRuntime("boat", box, "running");

    await boat.stop();
    expect(request).toHaveBeenCalledWith("POST", "/sandboxes/{sandboxId}/stop");
    expect(archiveStates).toEqual([]);
    expect(boat.state).toBe("stopped");

    // Resume returns before the VM is ready; Start waits until Boat reports it running.
    boatStates.push("stopped");
    await boat.start();
    expect(request).toHaveBeenLastCalledWith("POST", "/sandboxes/{sandboxId}/resume");
    expect(boat.state).toBe("started");
    expect(boatStates).toEqual([]);
  });
});
