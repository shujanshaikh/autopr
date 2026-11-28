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
import { Cache, Clock, Config, Context, DateTime, Duration, Effect, Exit, Layer, Option, Predicate, Schema, Semaphore } from "effect";

import {
  SandboxError,
  SandboxNotFound,
  SandboxProviderFailure,
  SandboxRateLimited,
  SandboxRefused,
  SandboxRuntimeNotStartedError,
  SandboxTimeout,
  errorMessage,
  underlyingFailure,
  type SandboxErrorReason,
} from "./errors";
import type {
  ComputerUseApi,
  NativeShell,
  NewSandboxOptions,
  SandboxDesktop,
  SandboxDriver,
  SandboxHandle,
  SandboxRecordings,
  SandboxStatus,
} from "./handle";
import { attachNativeSandbox } from "./sdk-attach";
import { E2B_SANDBOX_WORKDIR, SANDBOX_IDLE_MINUTES } from "./repo-path";
import { shellQuote } from "./shell";

const E2B_TIMEOUT_MS = SANDBOX_IDLE_MINUTES * 60_000;
const E2B_FORK_TIMEOUT_MS = 60 * 60_000;
const E2B_REQUEST_TIMEOUT_MS = 120_000;
const E2B_SNAPSHOT_TIMEOUT_MS = 5 * 60_000;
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

export class E2BApi extends Context.Service<E2BApi, {
  connect(sandboxId: string, options: { timeoutMs: number; requestTimeoutMs: number }): Effect.Effect<E2BSdkSandbox, SandboxError>;
  create(template: string, options: SandboxOpts): Effect.Effect<E2BSdkSandbox, SandboxError>;
  fork(sandboxId: string, options: { timeoutMs: number; requestTimeoutMs: number }): Effect.Effect<E2BSdkSandbox, SandboxError>;
  getInfo(sandboxId: string): Effect.Effect<E2BSandboxInfo, SandboxError>;
  pause(sandboxId: string): Effect.Effect<void, SandboxError>;
  kill(sandboxId: string): Effect.Effect<void, SandboxError>;
  createSnapshot(sandboxId: string): Effect.Effect<string, SandboxError>;
  deleteSnapshot(snapshotId: string): Effect.Effect<void, SandboxError>;
}>()("@autopr/agent/sandbox/E2BApi") {
  static readonly layer = Layer.succeed(E2BApi, E2BApi.of({
    connect: (sandboxId, options) => e2bCall(sandboxId, () => E2BSdkSandbox.connect(sandboxId, options)),
    create: (template, options) => e2bCall(undefined, () => E2BSdkSandbox.create(template, options)),
    fork: (sandboxId, options) => e2bCall(sandboxId, async () => {
      const [forked] = await E2BSdkSandbox.fork(sandboxId, { ...options, count: 1 });
      if (forked instanceof E2BSdkSandbox) return forked;
      throw forked ?? new Error("E2B returned no forked sandbox.");
    }),
    getInfo: (sandboxId) =>
      e2bCall(sandboxId, () => E2BSdkSandbox.getInfo(sandboxId, { requestTimeoutMs: E2B_REQUEST_TIMEOUT_MS })),
    pause: (sandboxId) =>
      e2bCall(sandboxId, () =>
        E2BSdkSandbox.pause(sandboxId, { keepMemory: true, requestTimeoutMs: E2B_REQUEST_TIMEOUT_MS })).pipe(Effect.asVoid),
    kill: (sandboxId) =>
      e2bCall(sandboxId, () => E2BSdkSandbox.kill(sandboxId, { requestTimeoutMs: E2B_REQUEST_TIMEOUT_MS })).pipe(Effect.asVoid),
    createSnapshot: (sandboxId) =>
      e2bCall(sandboxId, () => E2BSdkSandbox.createSnapshot(sandboxId, { requestTimeoutMs: E2B_SNAPSHOT_TIMEOUT_MS })).pipe(
        Effect.map((snapshot) => snapshot.snapshotId),
      ),
    deleteSnapshot: (snapshotId) =>
      e2bCall(undefined, () => E2BSdkSandbox.deleteSnapshot(snapshotId, { requestTimeoutMs: E2B_REQUEST_TIMEOUT_MS })).pipe(Effect.asVoid),
  }));
}

export interface E2BCommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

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

export const e2bCommandEnvironment = Effect.fnUntraced(function* (sdk: E2BSdkSandbox) {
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
  const environment: Record<string, string> = Object.fromEntries(
    Object.entries(entries)
      .filter((entry): entry is [string, string] => ENV_NAME_PATTERN.test(entry[0]) && Predicate.isString(entry[1]))
      .map(([envName, secretName]) => [envName, Secret.fill(secretName)]),
  );
  return Object.keys(environment).length > 0 ? environment : undefined;
});

function commandOutput(stdout: string, stderr: string): string {
  return [stdout, stderr].filter(Boolean).join(stderr && stdout ? "\n" : "");
}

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

const desktopCommand = Effect.fnUntraced(function* (
  sdk: E2BSdkSandbox,
  args: string,
  timeoutMs: number,
) {
  return yield* runE2BCommand(sdk, `${E2B_DESKTOP_COMMAND} ${args}`, { timeoutMs });
});

const requireSuccess = (sandboxId: string, failure: string) => (result: E2BCommandResult) =>
  result.exitCode === 0 ? Effect.succeed(result) : Effect.fail(failed(sandboxId, result.stderr || failure));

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

function e2bComputerUse(sdk: E2BSdkSandbox): ComputerUseApi {
  return {
    start: desktopCommand(sdk, "start", 120_000).pipe(
      Effect.flatMap((result) => requireSuccess(sdk.sandboxId, "Could not start the E2B desktop.")(result)),
      Effect.asVoid,
    ),
    status: desktopCommand(sdk, "status", 30_000).pipe(
      Effect.map((result) => result.exitCode === 0 ? "active" : "stopped"),
    ),
    processStatus: (processName) =>
      desktopCommand(sdk, `process-status ${shellQuote(processName)}`, 30_000).pipe(
        Effect.map((result) => ({ running: result.exitCode === 0, status: result.exitCode === 0 ? "running" : "stopped" })),
      ),
    restartProcess: (processName) =>
      desktopCommand(sdk, `restart ${shellQuote(processName)}`, 90_000).pipe(
        Effect.flatMap((result) =>
          requireSuccess(sdk.sandboxId, `Could not restart E2B desktop process ${processName}.`)(result)),
        Effect.asVoid,
      ),
    processLogs: (processName) =>
      desktopCommand(sdk, `logs ${shellQuote(processName)}`, 30_000).pipe(
        Effect.map((result) => result.stdout),
      ),
    processErrors: (processName) =>
      desktopCommand(sdk, `logs ${shellQuote(processName)}`, 30_000).pipe(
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

function e2bRecordings(box: E2BSdkSandbox): SandboxRecordings {
  return {
    start: Effect.fnUntraced(function* (label?: string) {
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
    get: (recordingId) => readRecording(box, recordingId),
    list: e2bCall(box.sandboxId, () => box.files.list(E2B_RECORDINGS_DIR)).pipe(
      Effect.orElseSucceed(() => []),
      Effect.flatMap((entries) =>
        Effect.forEach(
          entries.flatMap((entry) => entry.name.match(/^([A-Za-z0-9_-]+)\.json$/)?.[1] ?? []),
          (id) => readRecording(box, id),
          { concurrency: "unbounded" },
        )),
    ),
  };
}

function e2bDesktop(sdk: E2BSdkSandbox, timeoutMs: number): SandboxDesktop {
  return {
    computerUse: e2bComputerUse(sdk),
    recordings: e2bRecordings(sdk),
    previewUrl: (port, expiresInSeconds) => e2bPreviewUrl(sdk, port, expiresInSeconds),
    refreshActivity: e2bCall(sdk.sandboxId, () => sdk.setTimeout(timeoutMs)),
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

function e2bShell(sdk: E2BSdkSandbox): NativeShell {
  return {
    exec: Effect.fnUntraced(function* (command, options = {}) {
      const envs = { ...yield* e2bCommandEnvironment(sdk), ...options.env };
      const timeoutMs = options.timeoutSeconds ? options.timeoutSeconds * 1_000 : undefined;
      const result = yield* runE2BCommand(sdk, command, { cwd: options.cwd, envs, timeoutMs });
      return { ...result, output: commandOutput(result.stdout, result.stderr) };
    }),
    writeFile: (path, contents) => e2bCall(sdk.sandboxId, () => sdk.files.write(path, contents)).pipe(Effect.asVoid),
    removeDirectory: (path) => e2bCall(sdk.sandboxId, () => sdk.files.remove(path)),
  };
}

function e2bAttach(sdk: E2BSdkSandbox, desktop: SandboxDesktop) {
  return Effect.suspend(() => attachNativeSandbox("e2b", e2b(), sdk.sandboxId, {
    user: "e2b",
    environment: () => Effect.runPromise(e2bCommandEnvironment(sdk).pipe(Effect.mapError(underlyingFailure))),
    files: {
      write: async (_id, path, data) => {
        const buffer = new ArrayBuffer(data.byteLength);
        new Uint8Array(buffer).set(data);
        await sdk.files.write(path, buffer);
      },
      mkdir: async (_id, path) => {
        await sdk.files.makeDir(path);
      },
    },
  })).pipe(
    Effect.tap(desktop.refreshActivity),
    Effect.withSpan("E2BSandboxes.attach"),
  );
}

function e2bHandle(
  sdk: E2BSdkSandbox,
  info: { name?: string; templateId?: string; metadata?: Record<string, string> },
  timeoutMs = E2B_TIMEOUT_MS,
): SandboxHandle {
  const labels = info.metadata ?? {};
  const desktop = e2bDesktop(sdk, timeoutMs);
  return {
    provider: "e2b",
    id: sdk.sandboxId,
    name: metadataName(labels) ?? info.name,
    snapshot: info.templateId,
    labels,
    desktop,
    nativeShell: e2bShell(sdk),
    keepAlive: desktop.refreshActivity,
    attach: e2bAttach(sdk, desktop),
  };
}

export class E2BSandboxes extends Context.Service<E2BSandboxes, SandboxDriver & {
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
      return e2bHandle(sdk, info);
    });
    const connections = yield* Cache.makeWith(connect, {
      capacity: E2B_MAX_CACHED_SANDBOXES,
      timeToLive: (exit) => Exit.isSuccess(exit) ? E2B_CONNECTION_CACHE : Duration.zero,
    });

    const create = Effect.fn("E2BSandboxes.create")(function* (options: NewSandboxOptions) {
      const metadata = e2bMetadata(options);
      const source = options.snapshot ?? template;
      const sdk = yield* api.create(source, {
        timeoutMs: E2B_TIMEOUT_MS,
        requestTimeoutMs: E2B_REQUEST_TIMEOUT_MS,
        metadata,
        lifecycle: { onTimeout: { action: "pause", keepMemory: true }, autoResume: true },
        network: e2bNetwork(allowList.trim()),
      });
      const handle = e2bHandle(sdk, { name: options.name, templateId: source, metadata });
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
      const sdk = yield* api.connect(sandboxId, { timeoutMs: 0, requestTimeoutMs: E2B_REQUEST_TIMEOUT_MS });
      return e2bHandle(sdk, info);
    });

    const forking = yield* Semaphore.make(1);
    const fork = Effect.fn("E2BSandboxes.fork")(function* ({ sandboxId }: { sandboxId: string }) {
      const sdk = yield* api.fork(sandboxId, { timeoutMs: E2B_FORK_TIMEOUT_MS, requestTimeoutMs: E2B_REQUEST_TIMEOUT_MS }).pipe(
        forking.withPermits(1),
      );
      const handle = e2bHandle(sdk, {}, E2B_FORK_TIMEOUT_MS);
      yield* Cache.set(connections, handle.id, handle);
      return Option.some(handle);
    });

    return E2BSandboxes.of({
      create,
      fork,
      snapshot: ({ sandboxId }) => api.createSnapshot(sandboxId).pipe(Effect.withSpan("E2BSandboxes.snapshot")),
      deleteSnapshot: (_provider, snapshotId) =>
        api.deleteSnapshot(snapshotId).pipe(
          Effect.catchReason("SandboxError", "SandboxNotFound", () => Effect.void),
          Effect.withSpan("E2BSandboxes.deleteSnapshot"),
        ),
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
      info: (sandboxId) =>
        api.getInfo(sandboxId).pipe(
          Effect.map(Option.some),
          Effect.catchReason("SandboxError", "SandboxNotFound", () => Effect.succeedNone),
        ),
    });
  }));

  static readonly layer = this.layerNoDeps.pipe(Layer.provide(E2BApi.layer));
}
