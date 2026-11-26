import {
  CommandExitError,
  FileNotFoundError,
  Sandbox as E2BSdkSandbox,
  SandboxNotFoundError,
  Secret,
} from "e2b";

import { SandboxRuntimeNotStartedError } from "./errors";
import { E2B_SANDBOX_WORKDIR, SANDBOX_IDLE_MINUTES } from "./repo-path";
import { shellQuote } from "./shell";

/** How long an E2B sandbox stays running without activity before it pauses. */
const E2B_TIMEOUT_MS = SANDBOX_IDLE_MINUTES * 60_000;
const E2B_REQUEST_TIMEOUT_MS = 120_000;
const E2B_DESKTOP_COMMAND = "/opt/autopr/bin/autopr-desktop";
const E2B_RECORDINGS_DIR = `${E2B_SANDBOX_WORKDIR}/.autopr/recordings`;
const E2B_PREVIEW_GATEWAY_PORT = 6_090;
const E2B_PREVIEW_SECRET_FILE = `${E2B_SANDBOX_WORKDIR}/.autopr/preview-secret`;
const E2B_PREVIEW_DEFAULT_TTL_SECONDS = 5 * 60;
const E2B_PREVIEW_MAX_TTL_SECONDS = 24 * 60 * 60;
const E2B_MAX_CACHED_SANDBOXES = 32;
export const E2B_ENV_MANIFEST = `${E2B_SANDBOX_WORKDIR}/.autopr/environment.json`;
const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

type E2BRecording = {
  id: string;
  title?: string;
  label?: string;
  fileName: string;
  filePath: string;
  status: "recording" | "completed";
  startTime?: string;
  endTime?: string;
  durationSeconds?: number;
  sizeBytes?: number;
};

function commandFailure(error: unknown) {
  if (error instanceof CommandExitError) {
    return {
      exitCode: error.exitCode,
      stdout: error.stdout,
      stderr: error.stderr,
    };
  }
  throw error;
}

function commandOutput(stdout: string, stderr: string): string {
  return [stdout, stderr].filter(Boolean).join(stderr && stdout ? "\n" : "");
}

function metadataName(metadata: Record<string, string>): string | undefined {
  const value = metadata.autoprSandboxName;
  return value?.trim() || undefined;
}

function e2bMetadata(options: { name?: string; labels?: Record<string, string> }): Record<string, string> {
  return {
    ...options.labels,
    ...(options.name ? { autoprSandboxName: options.name } : {}),
    autoprProvider: "e2b",
  };
}

function e2bNetwork() {
  const configured = process.env.E2B_DOMAIN_ALLOW_LIST?.trim();
  return {
    allowPublicTraffic: true,
    ...(configured
      ? {
          allowOut: configured
            .split(/[\s,]+/)
            .map((value: string) => value.trim())
            .filter(Boolean),
        }
      : {}),
  };
}

async function runCommand(
  sandbox: E2BSdkSandbox,
  command: string,
  options: {
    cwd?: string;
    envs?: Record<string, string>;
    timeoutMs?: number;
  } = {},
) {
  try {
    return await sandbox.commands.run(command, {
      cwd: options.cwd,
      envs: options.envs,
      timeoutMs: options.timeoutMs ?? E2B_REQUEST_TIMEOUT_MS,
    });
  } catch (error) {
    return commandFailure(error);
  }
}

/** Where the E2B recorder writes recording `id`: its video and its metadata JSON. */
export function e2bRecordingFiles(id: string) {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) {
    throw new Error("Invalid E2B recording ID.");
  }
  return { video: `${E2B_RECORDINGS_DIR}/${id}.mp4`, metadata: `${E2B_RECORDINGS_DIR}/${id}.json` };
}

async function e2bPreviewSignature(secret: string, value: string): Promise<string> {
  const nodeCrypto = "node:crypto";
  const { createHmac } = await import(nodeCrypto) as unknown as {
    createHmac(algorithm: string, key: string): {
      update(data: string): { digest(encoding: "base64url"): string };
    };
  };
  return createHmac("sha256", secret).update(value).digest("base64url");
}

export class E2BSandboxRuntime {
  readonly id: string;
  readonly snapshot?: string;
  readonly autoStopInterval = SANDBOX_IDLE_MINUTES;
  readonly domainAllowList?: string;
  /** The sandbox's E2B metadata, which holds the labels it was created with. */
  readonly labels: Record<string, string>;
  name?: string;
  state?: string;

  private sdk: E2BSdkSandbox;

  constructor(
    sdk: E2BSdkSandbox,
    info: {
      name?: string;
      templateId?: string;
      state?: string;
      metadata?: Record<string, string>;
    } = {},
  ) {
    this.sdk = sdk;
    this.id = sdk.sandboxId;
    this.labels = info.metadata ?? {};
    this.name = metadataName(this.labels) ?? info.name;
    this.snapshot = info.templateId;
    this.state = info.state === "running" ? "started" : info.state === "paused" ? "stopped" : info.state;
  }

  async start(timeout?: number): Promise<void> {
    this.sdk = await E2BSdkSandbox.connect(this.id, {
      timeoutMs: E2B_TIMEOUT_MS,
      requestTimeoutMs: timeout === undefined ? E2B_REQUEST_TIMEOUT_MS : timeout * 1_000,
    });
    this.state = "started";
  }

  async refreshActivity(): Promise<void> {
    await this.sdk.setTimeout(E2B_TIMEOUT_MS);
  }

  async makeDirectory(path: string): Promise<void> {
    await this.sdk.files.makeDir(path);
  }

  async getSignedPreviewUrl(
    port: number,
    expiresInSeconds = E2B_PREVIEW_DEFAULT_TTL_SECONDS,
  ): Promise<{ url: string }> {
    if (!Number.isInteger(port) || port < 1 || port > 65_535 || port === E2B_PREVIEW_GATEWAY_PORT) {
      throw new Error("E2B preview port must be an integer between 1 and 65535.");
    }
    if (
      !Number.isInteger(expiresInSeconds)
      || expiresInSeconds < 1
      || expiresInSeconds > E2B_PREVIEW_MAX_TTL_SECONDS
    ) {
      throw new Error("E2B preview expiry must be between 1 second and 24 hours.");
    }

    const gatewayStatus = await runCommand(
      this.sdk,
      `${E2B_DESKTOP_COMMAND} process-status preview`,
      { timeoutMs: 30_000 },
    );
    if (gatewayStatus.exitCode !== 0) {
      const restarted = await runCommand(
        this.sdk,
        `${E2B_DESKTOP_COMMAND} restart preview`,
        { timeoutMs: 30_000 },
      );
      if (restarted.exitCode !== 0) {
        throw new Error(restarted.stderr || "Could not start the E2B preview gateway.");
      }
    }

    const secret = (await this.sdk.files.read(E2B_PREVIEW_SECRET_FILE)).trim();
    if (!/^[a-f0-9]{64}$/.test(secret)) {
      throw new Error("The E2B preview gateway secret is unavailable.");
    }
    const expiresAt = Math.floor(Date.now() / 1_000) + expiresInSeconds;
    const signature = await e2bPreviewSignature(secret, `${expiresAt}:${port}`);

    return {
      url: `https://${this.sdk.getHost(E2B_PREVIEW_GATEWAY_PORT)}/v1/${expiresAt}/${port}/${signature}`,
    };
  }

  readonly computerUse = {
    start: async (): Promise<unknown> => {
      const result = await runCommand(this.sdk, `${E2B_DESKTOP_COMMAND} start`, { timeoutMs: 120_000 });
      if (result.exitCode !== 0) throw new Error(result.stderr || "Could not start the E2B desktop.");
      return { status: "active" };
    },
    getStatus: async (): Promise<unknown> => {
      const result = await runCommand(this.sdk, `${E2B_DESKTOP_COMMAND} status`, { timeoutMs: 30_000 });
      return { status: result.exitCode === 0 ? "active" : "stopped" };
    },
    getProcessStatus: async (processName: string): Promise<unknown> => {
      const result = await runCommand(
        this.sdk,
        `${E2B_DESKTOP_COMMAND} process-status ${shellQuote(processName)}`,
        { timeoutMs: 30_000 },
      );
      return {
        name: processName,
        running: result.exitCode === 0,
        status: result.exitCode === 0 ? "running" : "stopped",
      };
    },
    restartProcess: async (processName: string): Promise<unknown> => {
      const result = await runCommand(
        this.sdk,
        `${E2B_DESKTOP_COMMAND} restart ${shellQuote(processName)}`,
        { timeoutMs: 90_000 },
      );
      if (result.exitCode !== 0) {
        throw new Error(result.stderr || `Could not restart E2B desktop process ${processName}.`);
      }
      return { name: processName, status: "running", running: true };
    },
    getProcessLogs: async (processName: string): Promise<unknown> => {
      const result = await runCommand(
        this.sdk,
        `${E2B_DESKTOP_COMMAND} logs ${shellQuote(processName)}`,
        { timeoutMs: 30_000 },
      );
      return { logs: result.stdout };
    },
    getProcessErrors: async (processName: string): Promise<unknown> => {
      const result = await runCommand(
        this.sdk,
        `${E2B_DESKTOP_COMMAND} logs ${shellQuote(processName)}`,
        { timeoutMs: 30_000 },
      );
      return { errors: result.stderr || result.stdout };
    },
    recording: {
      start: async (label?: string): Promise<unknown> => {
        const id = crypto.randomUUID();
        const { video: filePath, metadata: metadataPath } = e2bRecordingFiles(id);
        const metadata: E2BRecording = {
          id,
          title: label,
          label,
          fileName: `${id}.mp4`,
          filePath,
          status: "recording",
          startTime: new Date().toISOString(),
        };
        const envs = {
          AUTOPR_RECORDING_ID: id,
          AUTOPR_RECORDING_PATH: filePath,
          AUTOPR_RECORDING_METADATA: JSON.stringify(metadata),
        };
        const result = await runCommand(
          this.sdk,
          [
            `mkdir -p '${E2B_RECORDINGS_DIR}'`,
            `printf '%s' "$AUTOPR_RECORDING_METADATA" > '${metadataPath}'`,
            "{ nohup ffmpeg -y -f x11grab -framerate 30 -video_size 1920x1080 -i :1 -c:v libx264 -preset veryfast -pix_fmt yuv420p \"$AUTOPR_RECORDING_PATH\" >\"$AUTOPR_RECORDING_PATH.log\" 2>&1 & printf '%s' \"$!\" > \"$AUTOPR_RECORDING_PATH.pid\"; }",
          ].join(" && "),
          { envs, timeoutMs: 30_000 },
        );
        if (result.exitCode !== 0) throw new Error(result.stderr || "Could not start the E2B recording.");
        return metadata;
      },
      stop: async (recordingId: string): Promise<unknown> => {
        const { video: filePath, metadata: metadataPath } = e2bRecordingFiles(recordingId);
        const result = await runCommand(
          this.sdk,
          [
            `test -s '${filePath}.pid'`,
            `kill -INT "$(cat '${filePath}.pid')" 2>/dev/null || true`,
            `for _ in $(seq 1 100); do kill -0 "$(cat '${filePath}.pid')" 2>/dev/null || break; sleep 0.1; done`,
            `! kill -0 "$(cat '${filePath}.pid')" 2>/dev/null`,
            `rm -f '${filePath}.pid'`,
            `test -s '${filePath}'`,
          ].join(" && "),
          { timeoutMs: 30_000 },
        );
        if (result.exitCode !== 0) throw new Error(result.stderr || "Could not stop the E2B recording.");
        const existing = await this.readRecording(recordingId);
        const now = new Date();
        const startTime = existing.startTime ? new Date(existing.startTime) : now;
        const stopped: E2BRecording = {
          ...existing,
          status: "completed",
          endTime: now.toISOString(),
          durationSeconds: Math.max(0, (now.getTime() - startTime.getTime()) / 1_000),
          sizeBytes: Number.parseInt((await runCommand(this.sdk, `stat -c %s '${filePath}'`)).stdout.trim(), 10) || undefined,
        };
        await this.sdk.files.write(metadataPath, JSON.stringify(stopped));
        return stopped;
      },
      list: async (): Promise<unknown> => {
        const entries = await this.sdk.files.list(E2B_RECORDINGS_DIR).catch(() => []);
        const ids = entries
          .map((entry) => entry.name.match(/^([A-Za-z0-9_-]+)\.json$/)?.[1])
          .filter((value): value is string => Boolean(value));
        return { recordings: await Promise.all(ids.map((id) => this.readRecording(id))) };
      },
      get: async (recordingId: string): Promise<unknown> => this.readRecording(recordingId),
    },
  };

  readonly fs = {
    uploadFile: async (file: Uint8Array, path: string): Promise<unknown> => {
      const bytes = file;
      const data = new ArrayBuffer(bytes.byteLength);
      new Uint8Array(data).set(bytes);
      return await this.sdk.files.write(path, data);
    },
    deleteFile: async (path: string): Promise<void> => {
      await this.sdk.files.remove(path);
    },
  };

  readonly process = {
    executeCommand: async (
      command: string,
      cwd?: string,
      env?: Record<string, string>,
      timeout?: number,
    ) => {
      const result = await runCommand(this.sdk, command, {
        cwd,
        envs: await this.commandEnvironment(env),
        timeoutMs: timeout ? timeout * 1_000 : undefined,
      });
      return {
        exitCode: result.exitCode,
        result: commandOutput(result.stdout, result.stderr),
        stdout: result.stdout,
        stderr: result.stderr,
      };
    },
    // Autopr runs one command per session, so a session needs no state.
    createSession: async (sessionId: string): Promise<unknown> => ({ sessionId }),
    executeSessionCommand: async (
      _sessionId: string,
      command: { command: string; suppressInputEcho?: boolean },
      timeout?: number,
    ) => {
      const result = await runCommand(this.sdk, command.command, {
        envs: await this.commandEnvironment(),
        timeoutMs: timeout ? timeout * 1_000 : undefined,
      });
      return {
        cmdId: crypto.randomUUID(),
        exitCode: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
        output: commandOutput(result.stdout, result.stderr),
      };
    },
    deleteSession: async (sessionId: string): Promise<unknown> => ({ sessionId }),
  };

  /** Opens a finished recording's video, refusing one larger than `maxBytes` before reading it. */
  async readRecordingVideo(recordingId: string, options: { maxBytes: number; idleTimeoutMs: number }) {
    const path = e2bRecordingFiles(recordingId).video;
    const { size } = await this.sdk.files.getInfo(path);
    if (size > options.maxBytes) throw new Error("Recording exceeds the maximum upload size.");
    const stream = await this.sdk.files.read(path, { format: "stream", streamIdleTimeoutMs: options.idleTimeoutMs });
    return { stream, size };
  }

  async commandEnvironment(overrides?: Record<string, string>): Promise<Record<string, string> | undefined> {
    const inherited = await this.sdk.files.read(E2B_ENV_MANIFEST).then((raw) => {
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
      return Object.fromEntries(
        Object.entries(parsed).filter(
          (entry): entry is [string, string] => ENV_NAME_PATTERN.test(entry[0]) && typeof entry[1] === "string",
        ).map(([envName, secretName]) => [envName, Secret.fill(secretName)]),
      );
    }).catch((error: unknown) => {
      if (error instanceof FileNotFoundError) return {};
      throw error;
    });
    const merged = { ...inherited, ...overrides };
    return Object.keys(merged).length > 0 ? merged : undefined;
  }

  private async readRecording(id: string): Promise<E2BRecording> {
    const raw = await this.sdk.files.read(e2bRecordingFiles(id).metadata);
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") throw new Error(`Invalid E2B recording metadata for ${id}.`);
    return parsed as E2BRecording;
  }
}

const adapters = new Map<string, { adapter: E2BSandboxRuntime; expiresAt: number }>();
const ADAPTER_CACHE_MS = 5_000;

function pruneAdapters(now = Date.now()): void {
  for (const [sandboxId, cached] of adapters) {
    if (cached.expiresAt <= now) adapters.delete(sandboxId);
  }
  while (adapters.size > E2B_MAX_CACHED_SANDBOXES) {
    const oldest = [...adapters].sort((left, right) => left[1].expiresAt - right[1].expiresAt)[0];
    if (!oldest) break;
    adapters.delete(oldest[0]);
  }
}

/** Connects to an E2B sandbox, resuming it when it is paused. */
export async function connectE2BSandbox(sandboxId: string): Promise<E2BSandboxRuntime> {
  pruneAdapters();
  const cached = adapters.get(sandboxId);
  if (cached && cached.expiresAt > Date.now()) return cached.adapter;
  const [sdk, info] = await Promise.all([
    E2BSdkSandbox.connect(sandboxId, {
      timeoutMs: E2B_TIMEOUT_MS,
      requestTimeoutMs: E2B_REQUEST_TIMEOUT_MS,
    }),
    E2BSdkSandbox.getInfo(sandboxId, { requestTimeoutMs: E2B_REQUEST_TIMEOUT_MS }),
  ]);
  const adapter = new E2BSandboxRuntime(sdk, info);
  adapters.set(sandboxId, { adapter, expiresAt: Date.now() + ADAPTER_CACHE_MS });
  pruneAdapters();
  return adapter;
}

export async function createE2BSandbox(options: {
  template: string;
  name?: string;
  labels?: Record<string, string>;
}): Promise<E2BSandboxRuntime> {
  pruneAdapters();
  const sdk = await E2BSdkSandbox.create(options.template, {
    timeoutMs: E2B_TIMEOUT_MS,
    requestTimeoutMs: E2B_REQUEST_TIMEOUT_MS,
    metadata: e2bMetadata(options),
    lifecycle: {
      onTimeout: { action: "pause", keepMemory: true },
      autoResume: true,
    },
    network: e2bNetwork(),
  });
  const adapter = new E2BSandboxRuntime(sdk, {
    name: options.name,
    templateId: options.template,
    state: "running",
    metadata: e2bMetadata(options),
  });
  adapters.set(adapter.id, { adapter, expiresAt: Date.now() + ADAPTER_CACHE_MS });
  pruneAdapters();
  return adapter;
}

/** E2B's view of a sandbox, including its size and run window, or null once it no longer exists. */
export async function getE2BSandboxInfo(sandboxId: string) {
  try {
    return await E2BSdkSandbox.getInfo(sandboxId, { requestTimeoutMs: E2B_REQUEST_TIMEOUT_MS });
  } catch (error) {
    if (error instanceof SandboxNotFoundError) return null;
    throw error;
  }
}

export async function getE2BSandboxStatus(sandboxId: string) {
  const { state } = await E2BSdkSandbox.getInfo(sandboxId, { requestTimeoutMs: E2B_REQUEST_TIMEOUT_MS });
  return {
    status: state === "running" ? "started" as const : state === "paused" ? "stopped" as const : "unknown" as const,
    rawState: state,
  };
}

/** Pauses an E2B sandbox with its memory, so the next connection resumes it. */
export async function pauseE2BSandbox(sandboxId: string): Promise<void> {
  adapters.delete(sandboxId);
  await E2BSdkSandbox.pause(sandboxId, { keepMemory: true, requestTimeoutMs: E2B_REQUEST_TIMEOUT_MS });
}

export async function getE2BSandboxWithoutStarting(sandboxId: string): Promise<E2BSandboxRuntime> {
  const info = await E2BSdkSandbox.getInfo(sandboxId, { requestTimeoutMs: E2B_REQUEST_TIMEOUT_MS });
  if (info.state !== "running") {
    throw new SandboxRuntimeNotStartedError(info.state);
  }
  const sdk = await E2BSdkSandbox.connect(sandboxId, {
    // Connecting normally renews the timeout. Status polling must not keep an idle VM alive.
    timeoutMs: 0,
    requestTimeoutMs: E2B_REQUEST_TIMEOUT_MS,
  });
  return new E2BSandboxRuntime(sdk, info);
}

export async function deleteE2BSandbox(sandboxId: string): Promise<void> {
  try {
    await E2BSdkSandbox.kill(sandboxId, { requestTimeoutMs: E2B_REQUEST_TIMEOUT_MS });
  } catch (error) {
    if (!(error instanceof SandboxNotFoundError)) throw error;
  }
  adapters.delete(sandboxId);
}
