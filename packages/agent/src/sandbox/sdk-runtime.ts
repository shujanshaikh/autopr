import {
  connectSandbox,
  createSandbox as createSdkSandbox,
  SandboxError,
  type Capability,
  type Sandbox,
} from "@opencoredev/sandbox-sdk";
import type { Provider } from "@opencoredev/sandbox-sdk/provider";
import { boat } from "@opencoredev/sandbox-sdk/boat";
import { freestyle } from "@opencoredev/sandbox-sdk/freestyle";
import { instabox } from "@opencoredev/sandbox-sdk/instabox";
import {
  sandboxProviderLabel,
  type SdkSandboxProvider,
} from "@autopr/config/sandbox-providers";

import { SandboxRuntimeNotStartedError } from "./errors";

const IDLE_TIMEOUT_MS = 15 * 60_000;
const MAX_LOG_TAIL_CHARS = 64 * 1_024;
const MAX_LOG_PAGES = 200;

const LIFECYCLE_TIMEOUT_MS = 3 * 60_000;
const LIFECYCLE_POLL_MS = 2_000;

const factories: Record<SdkSandboxProvider, () => Provider> = {
  // Without snapshots a Boat stop erases the disk, so ask for them explicitly.
  boat: () => boat({ snapshots: true }),
  freestyle: () => freestyle(),
  instabox: () => instabox(),
};

/**
 * Minutes until an unused sandbox stops. Boat has no idle timer: it stops a
 * sandbox one hour after it starts or resumes, and the next turn resumes it.
 */
const autoStopMinutes: Record<SdkSandboxProvider, number> = {
  boat: 60,
  freestyle: IDLE_TIMEOUT_MS / 60_000,
  instabox: IDLE_TIMEOUT_MS / 60_000,
};

interface NativeRequests {
  request(method: "GET" | "POST", path: string): Promise<unknown>;
}

/** A Boat sandbox as Boat's API reports it. */
interface BoatSandbox {
  state?: string;
  stop?: { status?: string };
}

/**
 * Sandbox SDK has no pause for Boat, and it reports every Boat state but
 * ready, idle, and running as stopped. Boat's own API stops a sandbox after
 * saving its disk and resumes it from that snapshot, so Autopr drives Boat's
 * lifecycle from Boat's raw state.
 */
const BOAT_RUNNING = new Set(["ready", "idle", "running"]);
const BOAT_STARTING = new Set(["provisioning", "provisioned", "cloning"]);

// The SDK runs `sh`. Autopr's tools use Bash syntax, so commands get a login Bash
// like Daytona's, and images without git or Bash get them before first use.
const BOOTSTRAP_COMMAND = [
  "missing=''",
  "command -v bash >/dev/null 2>&1 || missing=\"$missing bash\"",
  "command -v git >/dev/null 2>&1 || missing=\"$missing git\"",
  "[ -z \"$missing\" ] && exit 0",
  "sudo=''; [ \"$(id -u)\" = 0 ] || sudo='sudo'",
  "if command -v apt-get >/dev/null 2>&1; then $sudo apt-get update -qq && $sudo env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq $missing ca-certificates",
  "elif command -v apk >/dev/null 2>&1; then $sudo apk add --no-cache $missing",
  "elif command -v dnf >/dev/null 2>&1; then $sudo dnf install -y $missing",
  "else echo \"Install$missing in this sandbox image.\" >&2; exit 1; fi",
].join("\n");

function bashProvider(base: Provider): Provider {
  const provider: Provider = { ...base, commandShell: "bash" };
  const exec = base.exec.bind(base);
  provider.exec = (id, input) => exec(id, {
    ...input,
    command: `bash -lc '${input.command.replace(/'/g, "'\\''")}'`,
  });
  return provider;
}

function runtimeState(state: "running" | "paused" | "stopped"): "started" | "stopped" {
  return state === "running" ? "started" : "stopped";
}

function isNotFound(error: unknown) {
  return error instanceof SandboxError && error.code === "not_found";
}

function isMissingProcess(error: unknown) {
  return error instanceof SandboxError && (error.code === "not_found" || error.code === "file_not_found");
}

/**
 * A Sandbox SDK sandbox behind the runtime surface Autopr's tools use. It has no
 * desktop or previews. Background commands run as SDK processes, which keep their
 * logs in the sandbox and accept no stdin.
 */
export class SdkSandboxRuntime {
  readonly snapshot = undefined;
  readonly domainAllowList = undefined;
  readonly autoStopInterval: number | undefined;
  readonly labels: Record<string, string>;
  state: "started" | "stopped";

  // Boat keeps labels in a 120-character name, so the sandbox name is not stored
  // as a label: it is known only to the process that created the sandbox.
  constructor(
    readonly provider: SdkSandboxProvider,
    readonly box: Sandbox<unknown, Capability>,
    state: "running" | "paused" | "stopped" = "running",
    readonly name?: string,
  ) {
    this.labels = box.labels;
    this.state = runtimeState(state);
    this.autoStopInterval = autoStopMinutes[provider];
  }

  get id(): string {
    return this.box.id;
  }

  async start(): Promise<void> {
    if (this.state === "started") return;
    if (this.box.resume) {
      await this.box.resume();
    } else if (this.provider === "boat") {
      // Boat refuses to resume a sandbox before its stop finishes.
      const sandbox = await this.waitForBoat("stop", (current) => current.state !== "archiving");
      if (!BOAT_RUNNING.has(sandbox.state ?? "") && !BOAT_STARTING.has(sandbox.state ?? "")) {
        await this.boatApi().request("POST", "/sandboxes/{sandboxId}/resume");
      }
      await this.waitForBoat("resume", (current) => BOAT_RUNNING.has(current.state ?? ""));
    }
    this.state = "started";
  }

  async stop(): Promise<void> {
    if (this.box.pause) {
      await this.box.pause();
    } else if (this.provider === "boat") {
      // A Stop during a resume waits for the sandbox to run, and a repeated Stop
      // waits for the first one to finish saving the disk.
      let sandbox = await this.waitForBoat("resume", (current) => !BOAT_STARTING.has(current.state ?? ""));
      if (BOAT_RUNNING.has(sandbox.state ?? "")) {
        await this.boatApi().request("POST", "/sandboxes/{sandboxId}/stop");
        sandbox = { state: "archiving" };
      }
      if (sandbox.state === "archiving" || BOAT_RUNNING.has(sandbox.state ?? "")) {
        await this.waitForBoat("stop", (current) => {
          if (current.stop?.status === "failed") {
            throw new Error("Boat could not save the sandbox's disk on stop.");
          }
          return current.state === "archived" || current.state === "error" || current.stop?.status === "completed";
        });
      }
    } else {
      throw new Error(`${sandboxProviderLabel(this.provider)} sandboxes cannot stop.`);
    }
    this.state = "stopped";
  }

  private boatApi(): NativeRequests {
    return this.box.native as NativeRequests;
  }

  /** Polls Boat until `done`, and returns the sandbox as Boat last reported it. */
  private async waitForBoat(action: "stop" | "resume", done: (sandbox: BoatSandbox) => boolean): Promise<BoatSandbox> {
    const deadline = Date.now() + LIFECYCLE_TIMEOUT_MS;
    for (;;) {
      const { sandbox = {} } = await this.boatApi().request("GET", "/sandboxes/{sandboxId}")
        .catch((error: unknown) => {
          if (isNotFound(error)) throw new SandboxRuntimeNotStartedError("deleted");
          throw error;
        }) as { sandbox?: BoatSandbox };
      if (done(sandbox)) return sandbox;
      if (Date.now() > deadline) {
        const retrying = sandbox.stop?.status === "failing" ? " Boat is still retrying the disk save." : "";
        throw new Error(`Boat did not ${action} the sandbox within ${LIFECYCLE_TIMEOUT_MS / 60_000} minutes.${retrying}`);
      }
      await new Promise((resolve) => setTimeout(resolve, LIFECYCLE_POLL_MS));
    }
  }

  readonly fs = {
    downloadFile: async (path: string): Promise<Uint8Array> => await this.box.files.read(path, { as: "bytes" }),
    uploadFile: async (file: Uint8Array, path: string): Promise<void> => {
      await this.box.files.write(path, file);
    },
    deleteFile: async (path: string, recursive?: boolean): Promise<void> => {
      await this.box.files.remove(path, { recursive });
    },
    listFiles: async (path: string) =>
      (await this.box.files.list(path)).map((entry) => ({
        ...entry,
        name: entry.path.split("/").pop() ?? entry.path,
        isDir: entry.type === "directory",
      })),
  };

  readonly process = {
    executeCommand: async (command: string, cwd?: string, env?: Record<string, string>, timeout?: number) => {
      const result = await this.box.run(command, {
        cwd,
        env,
        timeoutMs: timeout ? timeout * 1_000 : undefined,
      });
      return {
        exitCode: result.exitCode ?? 124,
        result: result.output,
        stdout: result.stdout,
        stderr: result.stderr,
      };
    },
    // One background command per session: the session ID names the SDK process.
    createSession: async (sessionId: string) => ({ sessionId }),
    executeSessionCommand: async (
      sessionId: string,
      command: { command: string; runAsync?: boolean },
      timeout?: number,
    ): Promise<{ cmdId: string; exitCode?: number; stdout: string; stderr: string; output: string }> => {
      if (!command.runAsync) {
        const result = await this.process.executeCommand(command.command, undefined, undefined, timeout);
        return { cmdId: sessionId, ...result, output: result.result };
      }
      await this.box.start(command.command, { name: sessionId });
      return { cmdId: sessionId, stdout: "", stderr: "", output: "" };
    },
    getSessionCommand: async (sessionId: string, commandId: string) => {
      const info = (await this.box.processes()).find((process) => process.name === sessionId);
      if (!info || commandId !== sessionId) {
        throw new Error(`Command ${commandId} was not found in session ${sessionId}.`);
      }
      return {
        id: commandId,
        command: info.command,
        exitCode: info.status === "running" || info.status === "starting" ? undefined : info.exitCode ?? 1,
      };
    },
    getSessionCommandLogs: async (sessionId: string) => {
      const process = this.box.process(sessionId);
      let output = "";
      let after: string | undefined;
      for (let page = 0; page < MAX_LOG_PAGES; page += 1) {
        const logs = await process.logs({ after });
        output = (output + logs.text).slice(-MAX_LOG_TAIL_CHARS);
        after = logs.nextCursor;
        if (!logs.truncated) break;
      }
      return { output, stdout: output, stderr: "" };
    },
    sendSessionCommandInput: async (): Promise<void> => {
      throw new Error(`${sandboxProviderLabel(this.provider)} background commands do not accept input.`);
    },
    listSessions: async () =>
      (await this.box.processes()).map((process) => ({
        sessionId: process.name,
        commands: [{
          id: process.name,
          command: process.command,
          exitCode: process.status === "running" || process.status === "starting" ? undefined : process.exitCode ?? 1,
        }],
      })),
    deleteSession: async (sessionId: string) => {
      await this.box.process(sessionId).stop().catch((error: unknown) => {
        if (!isMissingProcess(error)) throw error;
      });
      return { sessionId };
    },
  };
}

async function connect(provider: SdkSandboxProvider, sandboxId: string, base = factories[provider]()) {
  return await connectSandbox(bashProvider(base), sandboxId, { recoverSecrets: false });
}

/** Creates a sandbox, or connects to `sandboxId` and resumes it when it is paused. */
export async function createSdkSandboxRuntime(
  provider: SdkSandboxProvider,
  options: { sandboxId?: string; name?: string; labels?: Record<string, string> },
): Promise<SdkSandboxRuntime> {
  const base = factories[provider]();
  if (options.sandboxId) {
    const info = await base.connect(options.sandboxId);
    const runtime = new SdkSandboxRuntime(provider, await connect(provider, options.sandboxId, base), info.state);
    await runtime.start();
    return runtime;
  }

  const created = await createSdkSandbox(base, {
    labels: options.labels,
    ...(provider === "boat" ? {} : { idleTimeoutMs: IDLE_TIMEOUT_MS }),
  });
  try {
    const bootstrap = await created.run(BOOTSTRAP_COMMAND, { cwd: "/", timeoutMs: 5 * 60_000 });
    if (!bootstrap.ok) throw new Error(`Sandbox setup failed: ${bootstrap.output.trim().slice(-2_000)}`);
    return new SdkSandboxRuntime(provider, await connect(provider, created.id, base), "running", options.name);
  } catch (error) {
    await created.destroy().catch(() => undefined);
    throw error;
  }
}

/** Reads state without resuming. Throws SandboxRuntimeNotStartedError unless it is running. */
export async function getSdkSandboxWithoutStarting(
  provider: SdkSandboxProvider,
  sandboxId: string,
): Promise<SdkSandboxRuntime> {
  const status = await getSdkSandboxStatus(provider, sandboxId);
  if (status !== "running") throw new SandboxRuntimeNotStartedError(status);
  return new SdkSandboxRuntime(provider, await connect(provider, sandboxId));
}

export async function getSdkSandboxStatus(
  provider: SdkSandboxProvider,
  sandboxId: string,
): Promise<"running" | "paused" | "stopped" | "deleted"> {
  try {
    if (provider === "freestyle") {
      // Freestyle's connect reads a file inside the VM, which wakes a paused one.
      const vm = await freestyle().api.request<{ state?: string }>("GET", "/v5/vms/{vmId}", { params: { vmId: sandboxId } });
      if (vm.state === "running") return "running";
      return vm.state === "paused" || vm.state === "pausing" ? "paused" : "stopped";
    }
    return (await factories[provider]().connect(sandboxId)).state;
  } catch (error) {
    if (isNotFound(error)) return "deleted";
    throw error;
  }
}

/** Stops the sandbox. Every provider keeps its disk, and Start resumes it. */
export async function stopSdkSandbox(provider: SdkSandboxProvider, sandboxId: string): Promise<void> {
  const status = await getSdkSandboxStatus(provider, sandboxId);
  // Boat's stopped status also covers a stop or resume in progress, which its stop() waits out.
  if (status === "running" || (provider === "boat" && status !== "deleted")) {
    await new SdkSandboxRuntime(provider, await connect(provider, sandboxId), status).stop();
  }
}

export async function deleteSdkSandbox(provider: SdkSandboxProvider, sandboxId: string): Promise<void> {
  try {
    await factories[provider]().destroy(sandboxId);
  } catch (error) {
    if (!isNotFound(error)) throw error;
  }
}
