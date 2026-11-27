import {
  CommandExitError,
  FileNotFoundError,
  NotFoundError,
  RateLimitError,
  Sandbox as E2BSdkSandbox,
  SandboxNotFoundError,
  Secret,
  TimeoutError,
  type SandboxInfo as E2BSandboxInfo,
  type SandboxOpts,
} from "e2b";
import { e2b } from "@opencoredev/sandbox-sdk/e2b";
import { Cache, Clock, Config, Context, DateTime, Duration, Effect, Exit, Layer, Option, Predicate, Schema } from "effect";

import {
  SandboxError,
  SandboxNotFound,
  SandboxProviderFailure,
  SandboxRateLimited,
  SandboxRefused,
  SandboxRuntimeNotStartedError,
  SandboxTimeout,
  errorMessage,
  legacySandboxFailure,
  type SandboxErrorReason,
} from "./errors";
import type { ComputerUseApi, SandboxDesktop, SandboxDriver, SandboxHandle, SandboxRecordings, SandboxStatus } from "./handle";
import { attachNativeSandbox } from "./sdk-attach";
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
const E2B_CONNECTION_CACHE = Duration.seconds(5);
const DEFAULT_E2B_TEMPLATE = "autopr";
export const E2B_ENV_MANIFEST = `${E2B_SANDBOX_WORKDIR}/.autopr/environment.json`;
const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RECORDING_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

/** E2B's recording metadata, written next to each video by the start command. */
export class E2BRecording extends Schema.Class<E2BRecording>("E2BRecording")({
  id: Schema.String,
  title: Schema.optional(Schema.String),
  label: Schema.optional(Schema.String),
  fileName: Schema.String,
  filePath: Schema.String,
  status: Schema.Literals(["recording", "completed"]),
  startTime: Schema.optional(Schema.String),
  endTime: Schema.optional(Schema.String),
  durationSeconds: Schema.optional(Schema.Number),
  sizeBytes: Schema.optional(Schema.Number),
}) {}

const decodeRecording = Schema.decodeUnknownEffect(Schema.fromJsonString(E2BRecording));
const encodeRecording = Schema.encodeEffect(Schema.fromJsonString(E2BRecording));
const decodeManifest = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const decodeManifestEntries = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Unknown));

function e2bReason(cause: unknown, message = errorMessage(cause)): SandboxErrorReason {
  if (cause instanceof SandboxNotFoundError || cause instanceof NotFoundError) return new SandboxNotFound({ message, cause });
  if (cause instanceof RateLimitError) return new SandboxRateLimited({ message, cause });
  if (cause instanceof TimeoutError) return new SandboxTimeout({ message, cause });
  return new SandboxProviderFailure({ message, cause });
}

/** Wraps one E2B SDK call, keeping what it threw as the reason's cause. */
function e2bCall<A>(sandboxId: string | undefined, operation: () => PromiseLike<A>) {
  return Effect.tryPromise({
    try: async () => await operation(),
    catch: (cause) => new SandboxError({ provider: "e2b", sandboxId, reason: e2bReason(cause) }),
  });
}

function refused(sandboxId: string, message: string) {
  return new SandboxError({ provider: "e2b", sandboxId, reason: new SandboxRefused({ message }) });
}

function failed(sandboxId: string, message: string) {
  return new SandboxError({ provider: "e2b", sandboxId, reason: new SandboxProviderFailure({ message }) });
}

/** E2B's control-plane API. Tests replace it with `Layer.succeed(E2BApi, ...)`. */
export class E2BApi extends Context.Service<E2BApi, {
  connect(sandboxId: string, options: { timeoutMs: number; requestTimeoutMs: number }): Effect.Effect<E2BSdkSandbox, SandboxError>;
  create(template: string, options: SandboxOpts): Effect.Effect<E2BSdkSandbox, SandboxError>;
  getInfo(sandboxId: string): Effect.Effect<E2BSandboxInfo, SandboxError>;
  pause(sandboxId: string): Effect.Effect<void, SandboxError>;
  kill(sandboxId: string): Effect.Effect<void, SandboxError>;
}>()("@autopr/agent/sandbox/E2BApi") {
  static readonly layer = Layer.succeed(E2BApi, E2BApi.of({
    connect: (sandboxId, options) => e2bCall(sandboxId, () => E2BSdkSandbox.connect(sandboxId, options)),
    create: (template, options) => e2bCall(undefined, () => E2BSdkSandbox.create(template, options)),
    getInfo: (sandboxId) =>
      e2bCall(sandboxId, () => E2BSdkSandbox.getInfo(sandboxId, { requestTimeoutMs: E2B_REQUEST_TIMEOUT_MS })),
    pause: (sandboxId) =>
      e2bCall(sandboxId, () =>
        E2BSdkSandbox.pause(sandboxId, { keepMemory: true, requestTimeoutMs: E2B_REQUEST_TIMEOUT_MS })).pipe(Effect.asVoid),
    kill: (sandboxId) =>
      e2bCall(sandboxId, () => E2BSdkSandbox.kill(sandboxId, { requestTimeoutMs: E2B_REQUEST_TIMEOUT_MS })).pipe(Effect.asVoid),
  }));
}

export interface E2BCommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs `command` as E2B's default user. A non-zero exit is a result, not a failure. */
export const runE2BCommand = Effect.fnUntraced(function* (
  sdk: E2BSdkSandbox,
  command: string,
  options: { cwd?: string; envs?: Record<string, string>; timeoutMs?: number } = {},
) {
  return yield* Effect.tryPromise({
    try: async (): Promise<E2BCommandResult> => {
      try {
        return await sdk.commands.run(command, {
          cwd: options.cwd,
          envs: options.envs,
          timeoutMs: options.timeoutMs ?? E2B_REQUEST_TIMEOUT_MS,
        });
      } catch (error) {
        if (error instanceof CommandExitError) {
          return { exitCode: error.exitCode, stdout: error.stdout, stderr: error.stderr };
        }
        throw error;
      }
    },
    catch: (cause) => new SandboxError({ provider: "e2b", sandboxId: sdk.sandboxId, reason: e2bReason(cause) }),
  });
});

/**
 * The sandbox's secret manifest as command environment entries, with
 * `overrides` on top. A missing manifest is empty; an unreadable one fails.
 */
export const e2bCommandEnvironment = Effect.fnUntraced(function* (
  sdk: E2BSdkSandbox,
  overrides?: Record<string, string>,
) {
  const raw = yield* Effect.tryPromise({
    try: async () => {
      try {
        return await sdk.files.read(E2B_ENV_MANIFEST);
      } catch (error) {
        if (error instanceof FileNotFoundError) return undefined;
        throw error;
      }
    },
    catch: (cause) => new SandboxError({ provider: "e2b", sandboxId: sdk.sandboxId, reason: e2bReason(cause) }),
  });
  const parsed = raw === undefined
    ? undefined
    : yield* decodeManifest(raw).pipe(
        Effect.mapError((cause) => failed(sdk.sandboxId, `The E2B environment manifest is invalid: ${cause.message}`)),
      );
  const entries = Option.getOrElse(decodeManifestEntries(parsed), () => ({}));
  const inherited = Object.fromEntries(
    Object.entries(entries)
      .filter((entry): entry is [string, string] => ENV_NAME_PATTERN.test(entry[0]) && Predicate.isString(entry[1]))
      .map(([envName, secretName]) => [envName, Secret.fill(secretName)]),
  );
  const merged = { ...inherited, ...overrides };
  return Object.keys(merged).length > 0 ? merged : undefined;
});

function commandOutput(stdout: string, stderr: string): string {
  return [stdout, stderr].filter(Boolean).join(stderr && stdout ? "\n" : "");
}

/** Where the E2B recorder writes recording `id`: its video and its metadata JSON. */
export function e2bRecordingFiles(id: string) {
  if (!RECORDING_ID_PATTERN.test(id)) {
    throw new Error("Invalid E2B recording ID.");
  }
  return { video: `${E2B_RECORDINGS_DIR}/${id}.mp4`, metadata: `${E2B_RECORDINGS_DIR}/${id}.json` };
}

const recordingFiles = (sandboxId: string, id: string) =>
  RECORDING_ID_PATTERN.test(id)
    ? Effect.succeed(e2bRecordingFiles(id))
    : Effect.fail(refused(sandboxId, "Invalid E2B recording ID."));

/** Runs an autopr-desktop subcommand, failing with its stderr or `failure`. */
const desktopCommand = Effect.fnUntraced(function* (
  sdk: E2BSdkSandbox,
  args: string,
  timeoutMs: number,
) {
  return yield* runE2BCommand(sdk, `${E2B_DESKTOP_COMMAND} ${args}`, { timeoutMs });
});

const requireSuccess = (sandboxId: string, failure: string) => (result: E2BCommandResult) =>
  result.exitCode === 0 ? Effect.succeed(result) : Effect.fail(failed(sandboxId, result.stderr || failure));

/**
 * The gateway's base64url HMAC-SHA256 of `value`. Web Crypto keeps this module
 * free of Node imports; the mobile app type-checks it through the backend.
 */
const previewSignature = (sandboxId: string, secret: string, value: string) =>
  Effect.tryPromise({
    try: async () => {
      const encoder = new TextEncoder();
      const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
      const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(value)));
      return btoa(String.fromCharCode(...signature)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    },
    catch: (cause) => new SandboxError({ provider: "e2b", sandboxId, reason: new SandboxProviderFailure({ message: errorMessage(cause), cause }) }),
  });

/** A signed URL through the sandbox's preview gateway, restarting the gateway when it is down. */
export const e2bPreviewUrl = Effect.fnUntraced(function* (
  sdk: E2BSdkSandbox,
  port: number,
  expiresInSeconds = E2B_PREVIEW_DEFAULT_TTL_SECONDS,
) {
  const sandboxId = sdk.sandboxId;
  if (!Number.isInteger(port) || port < 1 || port > 65_535 || port === E2B_PREVIEW_GATEWAY_PORT) {
    return yield* refused(sandboxId, "E2B preview port must be an integer between 1 and 65535.");
  }
  if (!Number.isInteger(expiresInSeconds) || expiresInSeconds < 1 || expiresInSeconds > E2B_PREVIEW_MAX_TTL_SECONDS) {
    return yield* refused(sandboxId, "E2B preview expiry must be between 1 second and 24 hours.");
  }

  const gatewayStatus = yield* desktopCommand(sdk, "process-status preview", 30_000);
  if (gatewayStatus.exitCode !== 0) {
    yield* desktopCommand(sdk, "restart preview", 30_000).pipe(
      Effect.flatMap(requireSuccess(sandboxId, "Could not start the E2B preview gateway.")),
    );
  }

  const secret = (yield* e2bCall(sandboxId, () => sdk.files.read(E2B_PREVIEW_SECRET_FILE))).trim();
  if (!/^[a-f0-9]{64}$/.test(secret)) {
    return yield* failed(sandboxId, "The E2B preview gateway secret is unavailable.");
  }
  const expiresAt = Math.floor((yield* Clock.currentTimeMillis) / 1_000) + expiresInSeconds;
  const signature = yield* previewSignature(sandboxId, secret, `${expiresAt}:${port}`);
  return `https://${sdk.getHost(E2B_PREVIEW_GATEWAY_PORT)}/v1/${expiresAt}/${port}/${signature}`;
});

/** The autopr-desktop supervisor, driven through commands. */
export function e2bComputerUse(sdk: () => E2BSdkSandbox): ComputerUseApi {
  const id = () => sdk().sandboxId;
  return {
    start: Effect.suspend(() => desktopCommand(sdk(), "start", 120_000)).pipe(
      Effect.flatMap((result) => requireSuccess(id(), "Could not start the E2B desktop.")(result)),
      Effect.asVoid,
    ),
    status: Effect.suspend(() => desktopCommand(sdk(), "status", 30_000)).pipe(
      Effect.map((result) => result.exitCode === 0 ? "active" : "stopped"),
    ),
    processStatus: (processName) =>
      Effect.suspend(() => desktopCommand(sdk(), `process-status ${shellQuote(processName)}`, 30_000)).pipe(
        Effect.map((result) => ({ running: result.exitCode === 0, status: result.exitCode === 0 ? "running" : "stopped" })),
      ),
    restartProcess: (processName) =>
      Effect.suspend(() => desktopCommand(sdk(), `restart ${shellQuote(processName)}`, 90_000)).pipe(
        Effect.flatMap((result) =>
          requireSuccess(id(), `Could not restart E2B desktop process ${processName}.`)(result)),
        Effect.asVoid,
      ),
    processLogs: (processName) =>
      Effect.suspend(() => desktopCommand(sdk(), `logs ${shellQuote(processName)}`, 30_000)).pipe(
        Effect.map((result) => result.stdout),
      ),
    processErrors: (processName) =>
      Effect.suspend(() => desktopCommand(sdk(), `logs ${shellQuote(processName)}`, 30_000)).pipe(
        Effect.map((result) => result.stderr || result.stdout),
      ),
  };
}

const readRecording = Effect.fnUntraced(function* (sdk: E2BSdkSandbox, recordingId: string) {
  const files = yield* recordingFiles(sdk.sandboxId, recordingId);
  const raw = yield* e2bCall(sdk.sandboxId, () => sdk.files.read(files.metadata));
  return yield* decodeRecording(raw).pipe(
    Effect.mapError(() => failed(sdk.sandboxId, `Invalid E2B recording metadata for ${recordingId}.`)),
  );
});

/** ffmpeg recordings of the desktop, with metadata beside each video. */
export function e2bRecordings(sdk: () => E2BSdkSandbox): SandboxRecordings {
  return {
    start: Effect.fnUntraced(function* (label?: string) {
      const box = sdk();
      const id = yield* Effect.sync(() => crypto.randomUUID());
      const { video: filePath, metadata: metadataPath } = yield* recordingFiles(box.sandboxId, id);
      const metadata = new E2BRecording({
        id,
        title: label,
        label,
        fileName: `${id}.mp4`,
        filePath,
        status: "recording",
        startTime: DateTime.formatIso(yield* DateTime.now),
      });
      const envs = {
        AUTOPR_RECORDING_ID: id,
        AUTOPR_RECORDING_PATH: filePath,
        AUTOPR_RECORDING_METADATA: yield* encodeRecording(metadata).pipe(Effect.orDie),
      };
      yield* runE2BCommand(box, [
        `mkdir -p '${E2B_RECORDINGS_DIR}'`,
        `printf '%s' "$AUTOPR_RECORDING_METADATA" > '${metadataPath}'`,
        "{ nohup ffmpeg -y -f x11grab -framerate 30 -video_size 1920x1080 -i :1 -c:v libx264 -preset veryfast -pix_fmt yuv420p \"$AUTOPR_RECORDING_PATH\" >\"$AUTOPR_RECORDING_PATH.log\" 2>&1 & printf '%s' \"$!\" > \"$AUTOPR_RECORDING_PATH.pid\"; }",
      ].join(" && "), { envs, timeoutMs: 30_000 }).pipe(
        Effect.flatMap(requireSuccess(box.sandboxId, "Could not start the E2B recording.")),
      );
      return metadata;
    }),
    stop: Effect.fnUntraced(function* (recordingId: string) {
      const box = sdk();
      const { video: filePath, metadata: metadataPath } = yield* recordingFiles(box.sandboxId, recordingId);
      yield* runE2BCommand(box, [
        `test -s '${filePath}.pid'`,
        `kill -INT "$(cat '${filePath}.pid')" 2>/dev/null || true`,
        `for _ in $(seq 1 100); do kill -0 "$(cat '${filePath}.pid')" 2>/dev/null || break; sleep 0.1; done`,
        `! kill -0 "$(cat '${filePath}.pid')" 2>/dev/null`,
        `rm -f '${filePath}.pid'`,
        `test -s '${filePath}'`,
      ].join(" && "), { timeoutMs: 30_000 }).pipe(
        Effect.flatMap(requireSuccess(box.sandboxId, "Could not stop the E2B recording.")),
      );
      const existing = yield* readRecording(box, recordingId);
      const now = yield* DateTime.now;
      const startedAt = existing.startTime ? DateTime.make(existing.startTime).pipe(Option.getOrElse(() => now)) : now;
      const size = yield* runE2BCommand(box, `stat -c %s '${filePath}'`);
      const stopped = new E2BRecording({
        id: existing.id,
        title: existing.title,
        label: existing.label,
        fileName: existing.fileName,
        filePath: existing.filePath,
        startTime: existing.startTime,
        status: "completed",
        endTime: DateTime.formatIso(now),
        durationSeconds: Math.max(0, Duration.toMillis(DateTime.distance(startedAt, now)) / 1_000),
        sizeBytes: Number.parseInt(size.stdout.trim(), 10) || undefined,
      });
      const encoded = yield* encodeRecording(stopped).pipe(Effect.orDie);
      yield* e2bCall(box.sandboxId, () => box.files.write(metadataPath, encoded));
      return stopped;
    }),
    get: (recordingId) => Effect.suspend(() => readRecording(sdk(), recordingId)),
    list: Effect.suspend(() => {
      const box = sdk();
      return e2bCall(box.sandboxId, () => box.files.list(E2B_RECORDINGS_DIR)).pipe(
        Effect.orElseSucceed(() => []),
        Effect.flatMap((entries) =>
          Effect.forEach(
            entries.flatMap((entry) => entry.name.match(/^([A-Za-z0-9_-]+)\.json$/)?.[1] ?? []),
            (id) => readRecording(box, id),
            { concurrency: "unbounded" },
          )),
      );
    }),
  };
}

function e2bDesktop(runtime: E2BSandboxRuntime): SandboxDesktop {
  const sdk = () => runtime.sdk;
  return {
    computerUse: e2bComputerUse(sdk),
    recordings: e2bRecordings(sdk),
    previewUrl: (port, expiresInSeconds) => Effect.suspend(() => e2bPreviewUrl(sdk(), port, expiresInSeconds)),
    refreshActivity: Effect.suspend(() =>
      e2bCall(runtime.id, () => runtime.sdk.setTimeout(E2B_TIMEOUT_MS))),
  };
}

function metadataName(metadata: Record<string, string>): string | undefined {
  return metadata.autoprSandboxName?.trim() || undefined;
}

function e2bMetadata(options: { name?: string; labels?: Record<string, string> }): Record<string, string> {
  return {
    ...options.labels,
    ...(options.name ? { autoprSandboxName: options.name } : {}),
    autoprProvider: "e2b",
  };
}

function e2bNetwork(allowList: string) {
  const allowOut = allowList.split(/[\s,]+/).map((value) => value.trim()).filter(Boolean);
  return { allowPublicTraffic: true, ...(allowOut.length > 0 ? { allowOut } : {}) };
}

/** Runs an E2B effect for the deprecated Promise surface. */
function legacyRun<A>(effect: Effect.Effect<A, SandboxError>): Promise<A> {
  return Effect.runPromise(effect.pipe(Effect.mapError(legacySandboxFailure)));
}

/**
 * An E2B sandbox behind the Daytona-shaped Promise surface the backend uses.
 * @deprecated Use `Sandboxes` and the handle's `desktop`; the backend's PR switches over.
 */
export class E2BSandboxRuntime {
  readonly id: string;
  readonly snapshot?: string;
  readonly autoStopInterval = SANDBOX_IDLE_MINUTES;
  readonly domainAllowList?: string;
  /** The sandbox's E2B metadata, which holds the labels it was created with. */
  readonly labels: Record<string, string>;
  name?: string;
  state?: string;
  sdk: E2BSdkSandbox;
  /** This sandbox's desktop, for Effect callers. */
  readonly desktopApi: SandboxDesktop;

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
    this.desktopApi = e2bDesktop(this);
  }

  async start(timeout?: number): Promise<void> {
    this.sdk = await E2BSdkSandbox.connect(this.id, {
      timeoutMs: E2B_TIMEOUT_MS,
      requestTimeoutMs: timeout === undefined ? E2B_REQUEST_TIMEOUT_MS : timeout * 1_000,
    });
    this.state = "started";
  }

  async refreshActivity(): Promise<void> {
    await legacyRun(this.desktopApi.refreshActivity);
  }

  async makeDirectory(path: string): Promise<void> {
    await this.sdk.files.makeDir(path);
  }

  async getSignedPreviewUrl(port: number, expiresInSeconds?: number): Promise<{ url: string }> {
    return { url: await legacyRun(e2bPreviewUrl(this.sdk, port, expiresInSeconds)) };
  }

  readonly computerUse = {
    start: async (): Promise<unknown> => {
      await legacyRun(this.desktopApi.computerUse.start);
      return { status: "active" };
    },
    getStatus: async (): Promise<unknown> => ({ status: await legacyRun(this.desktopApi.computerUse.status) }),
    getProcessStatus: async (processName: string): Promise<unknown> => {
      const status = await legacyRun(this.desktopApi.computerUse.processStatus!(processName));
      return { name: processName, ...status };
    },
    restartProcess: async (processName: string): Promise<unknown> => {
      await legacyRun(this.desktopApi.computerUse.restartProcess!(processName));
      return { name: processName, status: "running", running: true };
    },
    getProcessLogs: async (processName: string): Promise<unknown> =>
      ({ logs: await legacyRun(this.desktopApi.computerUse.processLogs!(processName)) }),
    getProcessErrors: async (processName: string): Promise<unknown> =>
      ({ errors: await legacyRun(this.desktopApi.computerUse.processErrors!(processName)) }),
    recording: {
      start: (label?: string): Promise<unknown> => legacyRun(this.desktopApi.recordings.start(label)),
      stop: (recordingId: string): Promise<unknown> => legacyRun(this.desktopApi.recordings.stop(recordingId)),
      list: async (): Promise<unknown> => ({ recordings: await legacyRun(this.desktopApi.recordings.list) }),
      get: (recordingId: string): Promise<unknown> => legacyRun(this.desktopApi.recordings.get(recordingId)),
    },
  };

  readonly fs = {
    uploadFile: async (file: Uint8Array, path: string): Promise<unknown> => {
      const data = new ArrayBuffer(file.byteLength);
      new Uint8Array(data).set(file);
      return await this.sdk.files.write(path, data);
    },
    deleteFile: async (path: string): Promise<void> => {
      await this.sdk.files.remove(path);
    },
  };

  readonly process = {
    executeCommand: async (command: string, cwd?: string, env?: Record<string, string>, timeout?: number) => {
      const result = await legacyRun(Effect.flatMap(
        e2bCommandEnvironment(this.sdk, env),
        (envs) => runE2BCommand(this.sdk, command, { cwd, envs, timeoutMs: timeout ? timeout * 1_000 : undefined }),
      ));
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
      const result = await legacyRun(Effect.flatMap(
        e2bCommandEnvironment(this.sdk),
        (envs) => runE2BCommand(this.sdk, command.command, { envs, timeoutMs: timeout ? timeout * 1_000 : undefined }),
      ));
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

  /** The secret manifest's environment with `overrides` on top. */
  async commandEnvironment(overrides?: Record<string, string>): Promise<Record<string, string> | undefined> {
    return await legacyRun(e2bCommandEnvironment(this.sdk, overrides));
  }
}

function e2bHandle(runtime: E2BSandboxRuntime): SandboxHandle {
  return {
    provider: "e2b",
    id: runtime.id,
    name: runtime.name,
    snapshot: runtime.snapshot,
    desktop: runtime.desktopApi,
    runtime,
  };
}

/** E2B sandboxes: created from the CUA template, paused with memory on stop, resumed on connect. */
export class E2BSandboxes extends Context.Service<E2BSandboxes, SandboxDriver & {
  /** E2B's view of a sandbox, including its size and run window, or none once it no longer exists. */
  info(sandboxId: string): Effect.Effect<Option.Option<E2BSandboxInfo>, SandboxError>;
}>()("@autopr/agent/sandbox/E2BSandboxes") {
  static readonly layerNoDeps = Layer.effect(E2BSandboxes, Effect.gen(function* () {
    const api = yield* E2BApi;
    const template = yield* Config.String("E2B_TEMPLATE").pipe(Config.withDefault(DEFAULT_E2B_TEMPLATE));
    const allowList = yield* Config.String("E2B_DOMAIN_ALLOW_LIST").pipe(Config.withDefault(""));

    const connect = Effect.fnUntraced(function* (sandboxId: string) {
      const [sdk, info] = yield* Effect.all([
        api.connect(sandboxId, { timeoutMs: E2B_TIMEOUT_MS, requestTimeoutMs: E2B_REQUEST_TIMEOUT_MS }),
        api.getInfo(sandboxId),
      ], { concurrency: "unbounded" });
      return e2bHandle(new E2BSandboxRuntime(sdk, info));
    });
    // Connecting resumes a paused sandbox; a connection is reused for a few seconds.
    const connections = yield* Cache.makeWith(connect, {
      capacity: E2B_MAX_CACHED_SANDBOXES,
      timeToLive: (exit) => Exit.isSuccess(exit) ? E2B_CONNECTION_CACHE : Duration.zero,
    });

    const create = Effect.fn("E2BSandboxes.create")(function* (options: { name?: string; labels?: Record<string, string> }) {
      const metadata = e2bMetadata(options);
      const sdk = yield* api.create(template, {
        timeoutMs: E2B_TIMEOUT_MS,
        requestTimeoutMs: E2B_REQUEST_TIMEOUT_MS,
        metadata,
        lifecycle: { onTimeout: { action: "pause", keepMemory: true }, autoResume: true },
        network: e2bNetwork(allowList.trim()),
      });
      const handle = e2bHandle(new E2BSandboxRuntime(sdk, {
        name: options.name,
        templateId: template,
        state: "running",
        metadata,
      }));
      yield* Cache.set(connections, handle.id, handle);
      return handle;
    });

    const status = Effect.fn("E2BSandboxes.status")(function* ({ sandboxId }: { sandboxId: string }) {
      const { state } = yield* api.getInfo(sandboxId);
      return {
        status: state === "running" ? "started" : state === "paused" ? "stopped" : "unknown",
        rawState: state,
      } satisfies SandboxStatus;
    });

    const inspect = Effect.fn("E2BSandboxes.inspect")(function* ({ sandboxId }: { sandboxId: string }) {
      const info = yield* api.getInfo(sandboxId);
      if (info.state !== "running") {
        return yield* new SandboxError({
          provider: "e2b",
          sandboxId,
          reason: new SandboxRuntimeNotStartedError(info.state),
        });
      }
      // Connecting normally renews the timeout. Status polling must not keep an idle VM alive.
      const sdk = yield* api.connect(sandboxId, { timeoutMs: 0, requestTimeoutMs: E2B_REQUEST_TIMEOUT_MS });
      return e2bHandle(new E2BSandboxRuntime(sdk, info));
    });

    return E2BSandboxes.of({
      create,
      start: ({ sandboxId }) => Cache.get(connections, sandboxId).pipe(Effect.withSpan("E2BSandboxes.start")),
      stop: Effect.fn("E2BSandboxes.stop")(function* ({ sandboxId }) {
        yield* Cache.invalidate(connections, sandboxId);
        yield* api.pause(sandboxId);
      }),
      status,
      inspect,
      delete: Effect.fn("E2BSandboxes.delete")(function* ({ sandboxId }) {
        yield* api.kill(sandboxId).pipe(Effect.catchReason("SandboxError", "SandboxNotFound", () => Effect.void));
        yield* Cache.invalidate(connections, sandboxId);
      }),
      attach: Effect.fn("E2BSandboxes.attach")(function* (handle) {
        const runtime = handle.runtime;
        if (!(runtime instanceof E2BSandboxRuntime)) return yield* Effect.die(new Error("Not an E2B sandbox."));
        // The transport runs as root, but Autopr's repositories and desktop
        // belong to the e2b user, with the current secret manifest.
        const sdk = yield* attachNativeSandbox("e2b", e2b(), handle.id, {
          user: "e2b",
          environment: () => legacyRun(e2bCommandEnvironment(runtime.sdk)),
          files: {
            write: async (_id, path, data) => {
              await runtime.fs.uploadFile(data, path);
            },
            mkdir: async (_id, path) => {
              await runtime.makeDirectory(path);
            },
          },
        });
        // E2B's SDK connection changes its timeout. Restore Autopr's idle window.
        yield* runtime.desktopApi.refreshActivity;
        return sdk;
      }),
      info: (sandboxId) =>
        api.getInfo(sandboxId).pipe(
          Effect.map(Option.some),
          Effect.catchReason("SandboxError", "SandboxNotFound", () => Effect.succeedNone),
        ),
    });
  }));

  static readonly layer = this.layerNoDeps.pipe(Layer.provide(E2BApi.layer));
}

export function isE2BRuntime(runtime: unknown): runtime is E2BSandboxRuntime {
  return runtime instanceof E2BSandboxRuntime;
}
