import { connectSandbox } from "@opencoredev/sandbox-sdk";
import { boat, type BoatProvider } from "@opencoredev/sandbox-sdk/boat";
import { Clock, Context, Effect, Layer, Option, Schedule, Schema } from "effect";

import { LenientOptional } from "../internal/schema";
import { BoatCredentials, liveBoatApiKey, type BoatApiKey, type BoatTokenSource } from "./boat-credentials";
import {
  SandboxError,
  SandboxFileNotFound,
  SandboxFileTooLarge,
  SandboxNotFound,
  SandboxPlanRequired,
  SandboxProviderFailure,
  SandboxRefused,
  SandboxRuntimeNotStartedError,
  SandboxTimeout,
} from "./errors";
import type { ForkSandboxOptions, SandboxHandle, SandboxStatus, SdkSandboxHandle } from "./handle";
import { SANDBOX_IDLE_MINUTES } from "./repo-path";
import { bashProvider, sdkCall } from "./sdk-attach";

export const SANDBOX_IDLE_SECONDS = SANDBOX_IDLE_MINUTES * 60;

const LIFECYCLE_TIMEOUT_MS = 5 * 60_000;
const LIFECYCLE_POLL_MS = 2_000;
const STATE_POLL = Schedule.min([Schedule.exponential("250 millis", 1.5), Schedule.spaced(LIFECYCLE_POLL_MS)]);

const RUNNING = new Set(["ready", "idle", "running"]);
const STARTING = new Set(["init", "provisioning", "provisioned", "cloning"]);

export const BoatSandbox = Schema.Struct({
  id: Schema.String,
  name: LenientOptional(Schema.String),
  state: LenientOptional(Schema.String),
  labels: LenientOptional(Schema.Record(Schema.String, Schema.String)),
  createdAt: LenientOptional(Schema.String),
});
export type BoatSandbox = typeof BoatSandbox.Type;

const SandboxResponse = Schema.Struct({ sandbox: BoatSandbox });
const LatestSnapshotResponse = Schema.Struct({
  snapshot: Schema.NullOr(Schema.Struct({ createdAt: Schema.String })),
});
const SavedSnapshotResponse = Schema.Struct({
  snapshot: Schema.Struct({ status: LenientOptional(Schema.String), error: LenientOptional(Schema.String) }),
});
const StreamResponse = Schema.Struct({
  desktopUrl: LenientOptional(Schema.NullOr(Schema.String)),
  browserUrl: LenientOptional(Schema.NullOr(Schema.String)),
  provisioning: LenientOptional(Schema.Boolean),
});

export type SandboxStreamSurface = "desktop" | "browser";
const HostResponse = Schema.Struct({ url: Schema.String });
const FileResponse = Schema.Struct({ content: Schema.String });
const WholeFileResponse = Schema.Struct({ encoding: Schema.Literal("base64"), size: Schema.Number, content: Schema.String });

export type BoatMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface BoatRequest {
  readonly sandboxId?: string;
  readonly params?: Record<string, string>;
  readonly body?: unknown;
  readonly query?: Record<string, string>;
}

function attachableBoat(base: BoatProvider, sandbox: BoatSandbox): BoatProvider {
  return {
    ...base,
    connect: async () => ({
      id: sandbox.id,
      labels: sandbox.labels ?? {},
      state: isRunning(sandbox.state) ? "running" : "stopped",
      createdAt: Date.parse(sandbox.createdAt ?? ""),
    }),
  };
}

function refreshingBoat(base: BoatProvider, ensureFresh: () => Promise<void>): BoatProvider {
  const fresh = <A extends unknown[], R>(call: (...args: A) => Promise<R>) => async (...args: A) => {
    await ensureFresh();
    return call(...args);
  };
  const files = base.files;
  return {
    ...base,
    create: fresh(base.create.bind(base)),
    find: fresh(base.find.bind(base)),
    connect: fresh(base.connect.bind(base)),
    list: fresh(base.list.bind(base)),
    destroy: fresh(base.destroy.bind(base)),
    exec: fresh(base.exec.bind(base)),
    previewUrl: fresh(base.previewUrl.bind(base)),
    api: Object.assign(Object.create(base.api) as BoatProvider["api"], { request: fresh(base.api.request.bind(base.api)) }),
    files: {
      ...files,
      read: fresh(files.read.bind(files)),
      write: fresh(files.write.bind(files)),
      list: fresh(files.list.bind(files)),
      stat: fresh(files.stat.bind(files)),
      remove: fresh(files.remove.bind(files)),
      mkdir: fresh(files.mkdir.bind(files)),
      ...(files.readRange && { readRange: fresh(files.readRange.bind(files)) }),
    },
  };
}

const WHOLE_FILE_PATH = /^\/(?:home\/user\/(?!\.autopr\/)|tmp\/)/;
const FIRST_PIECE_BYTES = 16_384;

function wholeFileBytes(response: unknown) {
  const file = Option.getOrUndefined(Schema.decodeUnknownOption(WholeFileResponse)(response));
  if (!file) return undefined;
  const bytes = Buffer.from(file.content, "base64");
  return bytes.byteLength === file.size && bytes.toString("base64") === file.content ? new Uint8Array(bytes) : undefined;
}

function wholeFileBoat(base: BoatProvider): BoatProvider {
  const { read, readRange } = base.files;
  if (!readRange) return base;
  return {
    ...base,
    files: {
      ...base.files,
      read: async (sandboxId, path) => {
        if (!WHOLE_FILE_PATH.test(path)) return read(sandboxId, path);
        const start = await readRange(sandboxId, path, { offset: 0, length: FIRST_PIECE_BYTES });
        if (start.byteLength < FIRST_PIECE_BYTES) return start;
        const response = await base.api.request("GET", "/sandboxes/{sandboxId}/files", {
          params: { sandboxId },
          query: { path, encoding: "base64" },
        }).catch(() => undefined);
        return wholeFileBytes(response) ?? read(sandboxId, path);
      },
    },
  };
}

const notConnected = new SandboxError({
  reason: new SandboxRefused({ message: "Connect your Boat account in Settings to use Boat sandboxes." }),
});

const ownerClient = (key: BoatApiKey) =>
  wholeFileBoat(refreshingBoat(boat({ snapshots: true, get apiKey() { return key.current(); } }), key.ensureFresh));

export class BoatApi extends Context.Service<BoatApi, {
  request(method: BoatMethod, path: string, options?: BoatRequest): Effect.Effect<unknown, SandboxError>;
  connect(sandbox: BoatSandbox): Effect.Effect<SdkSandboxHandle, SandboxError>;
  destroy(sandboxId: string): Effect.Effect<void, SandboxError>;
}>()("@autopr/agent/sandbox/BoatApi") {
  static readonly layer = Layer.sync(BoatApi, () => {
    const owners = new WeakMap<BoatTokenSource, Option.Option<BoatProvider>>();

    const owner = Effect.fnUntraced(function* (source: BoatTokenSource) {
      const known = owners.get(source);
      if (known) return known;
      const client = Option.map(yield* source, (token) => ownerClient(liveBoatApiKey(source, token)));
      owners.set(source, client);
      return client;
    });

    const client = Effect.gen(function* () {
      const source = yield* BoatCredentials;
      const account = Option.isSome(source) ? yield* owner(source.value) : Option.none<BoatProvider>();
      if (Option.isNone(account)) return yield* notConnected;
      return account.value;
    });

    return BoatApi.of({
      request: (method, path, options = {}) =>
        Effect.flatMap(client, (client) =>
          sdkCall(options.sandboxId, () => client.api.request(method, path, {
            params: { ...(options.sandboxId && path.includes("{sandboxId}") ? { sandboxId: options.sandboxId } : {}), ...options.params },
            query: options.query,
            body: options.body,
          }))),
      connect: (sandbox) => Effect.flatMap(client, (client) =>
        sdkCall(sandbox.id, () => connectSandbox(bashProvider(attachableBoat(client, sandbox)), sandbox.id, { recoverSecrets: false }))),
      destroy: (sandboxId) => Effect.flatMap(client, (client) => sdkCall(sandboxId, () => client.destroy(sandboxId))),
    });
  });
}

const decode = <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S, sandboxId: string | undefined, what: string) =>
  (value: unknown) => Schema.decodeUnknownEffect(schema)(value).pipe(
    Effect.mapError(() => new SandboxError({
      sandboxId,
      reason: new SandboxProviderFailure({ message: `Boat returned an unexpected ${what} response.` }),
    })),
  );

export const isRunning = (state: string | undefined) => RUNNING.has(state ?? "");

export function sandboxStatus(state: string | undefined): SandboxStatus {
  if (isRunning(state)) return { status: "started", rawState: state };
  return { status: state === "deleted" ? "unknown" : "stopped", rawState: state };
}

const timedOut = (sandboxId: string, message: string) =>
  new SandboxError({ sandboxId, reason: new SandboxTimeout({ message }) });

export const boatSandbox = Effect.fnUntraced(function* (sandboxId: string) {
  const api = yield* BoatApi;
  const response = yield* api.request("GET", "/sandboxes/{sandboxId}", { sandboxId });
  return (yield* decode(SandboxResponse, sandboxId, "sandbox")(response)).sandbox;
});

export const boatState = (sandboxId: string) =>
  boatSandbox(sandboxId).pipe(
    Effect.map((sandbox) => sandbox.state),
    Effect.catchReason("SandboxError", "SandboxNotFound", () => Effect.succeed("deleted")),
  );

const waitFor = Effect.fnUntraced(function* (
  sandboxId: string,
  done: (sandbox: BoatSandbox) => boolean,
  failure: (sandbox: BoatSandbox) => string,
) {
  const deadline = (yield* Clock.currentTimeMillis) + LIFECYCLE_TIMEOUT_MS;
  const sandbox = yield* boatSandbox(sandboxId).pipe(Effect.repeat({
    until: (current) => done(current) || Effect.map(Clock.currentTimeMillis, (now) => now > deadline),
    schedule: STATE_POLL,
  }));
  if (done(sandbox)) return sandbox;
  return yield* timedOut(sandboxId, failure(sandbox));
});

const waitUntilRunning = (sandboxId: string) =>
  waitFor(sandboxId, (sandbox) => isRunning(sandbox.state) || sandbox.state === "error", (sandbox) =>
    `Boat did not start the sandbox within ${LIFECYCLE_TIMEOUT_MS / 60_000} minutes (state: ${sandbox.state ?? "unknown"}).`,
  ).pipe(Effect.flatMap((sandbox) => sandbox.state === "error"
    ? Effect.fail(new SandboxError({ sandboxId, reason: new SandboxRuntimeNotStartedError("error") }))
    : Effect.succeed(sandbox)));

export const startBoatSandbox = Effect.fnUntraced(function* (sandboxId: string) {
  const api = yield* BoatApi;
  const renew = api.request("PATCH", "/sandboxes/{sandboxId}", { sandboxId, body: { ttlSeconds: SANDBOX_IDLE_SECONDS } });
  const readThenRenew = waitFor(sandboxId, (current) => current.state !== "archiving", () =>
    `Boat did not finish stopping the sandbox within ${LIFECYCLE_TIMEOUT_MS / 60_000} minutes.`,
  ).pipe(Effect.tap((current) => isRunning(current.state) ? renew : Effect.void));
  const sandbox = yield* renew.pipe(
    Effect.flatMap(decode(SandboxResponse, sandboxId, "renewal")),
    Effect.map((renewed) => renewed.sandbox),
    Effect.filterOrFail(({ state }) => state !== undefined && state !== "archiving"),
    Effect.catch(() => readThenRenew),
  );
  if (isRunning(sandbox.state)) return sandbox;
  if (!STARTING.has(sandbox.state ?? "")) {
    yield* api.request("POST", "/sandboxes/{sandboxId}/resume", { sandboxId, body: { ttlSeconds: SANDBOX_IDLE_SECONDS } });
  }
  return yield* waitUntilRunning(sandboxId);
});

const runningOrDestroyed = Effect.fnUntraced(function* (response: unknown, sourceId: string | undefined, what: string) {
  const api = yield* BoatApi;
  const { sandbox } = yield* decode(SandboxResponse, sourceId, what)(response);
  return yield* waitUntilRunning(sandbox.id).pipe(Effect.onError(() => api.destroy(sandbox.id).pipe(Effect.ignore)));
});

export const createBoatSandbox = Effect.fnUntraced(function* (body: Record<string, unknown>) {
  const api = yield* BoatApi;
  const response = yield* api.request("POST", "/sandboxes", {
    body: { noEnv: true, visibility: "private", monitoring: false, snapshots: true, ttlSeconds: SANDBOX_IDLE_SECONDS, ...body },
  });
  return yield* runningOrDestroyed(response, undefined, "create");
});

export const forkBoatSandbox = Effect.fnUntraced(function* (sandboxId: string, options: ForkSandboxOptions) {
  const api = yield* BoatApi;
  const requestedAt = yield* Clock.currentTimeMillis;
  const { labels, since = requestedAt } = options;
  const source = yield* waitFor(sandboxId, (current) => current.state !== "archiving", () =>
    `Boat did not finish stopping the sandbox within ${LIFECYCLE_TIMEOUT_MS / 60_000} minutes.`);
  if (isRunning(source.state) || STARTING.has(source.state ?? "")) {
    const deadline = requestedAt + LIFECYCLE_TIMEOUT_MS;
    const startedAt = yield* api.request("GET", "/sandboxes/{sandboxId}/snapshots/latest", { sandboxId }).pipe(
      Effect.flatMap(decode(LatestSnapshotResponse, sandboxId, "latest snapshot")),
      Effect.map(({ snapshot }) => Date.parse(snapshot?.createdAt ?? "")),
      Effect.repeat({
        until: (started) => started >= since || Effect.map(Clock.currentTimeMillis, (now) => now > deadline),
        schedule: Schedule.spaced(LIFECYCLE_POLL_MS),
      }),
    );
    if (!(startedAt >= since)) {
      return yield* timedOut(sandboxId, "Boat did not snapshot the sandbox in time, so it cannot fork it with the latest changes.");
    }
  }
  const response = yield* api.request("POST", "/sandboxes/{sandboxId}/fork", {
    sandboxId,
    body: { noEnv: true, visibility: "private", monitoring: false, ttlSeconds: SANDBOX_IDLE_SECONDS, labels },
  }).pipe(Effect.mapError((error) => error.message.includes("snapshot_data_expired")
    ? new SandboxError({ sandboxId, reason: new SandboxNotFound({ message: error.message, cause: error }) })
    : error));
  return yield* runningOrDestroyed(response, sandboxId, "fork");
});

const SNAPSHOT_PLAN_REFUSAL = /\(HTTP 403 (?:plan_required|trial_saved_snapshots_not_allowed)\)/;

export const saveBoatSnapshot = Effect.fnUntraced(function* (sandboxId: string, name: string) {
  const api = yield* BoatApi;
  yield* api.request("POST", "/saved-snapshots", { sandboxId, body: { sandboxId, name } }).pipe(
    Effect.mapError((error) => SNAPSHOT_PLAN_REFUSAL.test(error.message)
      ? new SandboxError({ sandboxId, reason: new SandboxPlanRequired({ message: error.message, cause: error }) })
      : error),
  );
  const deadline = (yield* Clock.currentTimeMillis) + LIFECYCLE_TIMEOUT_MS * 3;
  const read = api.request("GET", "/saved-snapshots/{name}", { sandboxId, params: { name } }).pipe(
    Effect.flatMap(decode(SavedSnapshotResponse, sandboxId, "saved snapshot")),
    Effect.map(({ snapshot }) => snapshot),
  );
  const settled = (status: string | undefined) => status === "ready" || status === "failed";
  const snapshot = yield* read.pipe(Effect.repeat({
    until: (current) => settled(current.status) || Effect.map(Clock.currentTimeMillis, (now) => now > deadline),
    schedule: Schedule.spaced(LIFECYCLE_POLL_MS * 2),
  }));
  if (snapshot.status === "ready") return name;
  if (snapshot.status === "failed") {
    return yield* new SandboxError({
      sandboxId,
      reason: new SandboxProviderFailure({ message: `Boat could not save the snapshot: ${snapshot.error ?? "unknown error"}` }),
    });
  }
  return yield* timedOut(sandboxId, "Boat did not finish saving the snapshot in time.");
});

export const boatStreamUrl = Effect.fnUntraced(function* (sandboxId: string, surface: SandboxStreamSurface) {
  const api = yield* BoatApi;
  const streamUrl = (response: typeof StreamResponse.Type) => surface === "browser" ? response.browserUrl : response.desktopUrl;
  const request = api.request("POST", `/sandboxes/{sandboxId}/${surface}`, { sandboxId, body: {} }).pipe(
    Effect.flatMap(decode(StreamResponse, sandboxId, surface)),
  );
  const deadline = (yield* Clock.currentTimeMillis) + 60_000;
  const response = yield* request.pipe(Effect.repeat({
    until: (current) => Boolean(streamUrl(current)) || Effect.map(Clock.currentTimeMillis, (now) => now > deadline),
    schedule: Schedule.spaced(LIFECYCLE_POLL_MS),
  }));
  return yield* Option.match(Option.fromNullishOr(streamUrl(response)), {
    onNone: () => Effect.fail(timedOut(sandboxId, `Boat did not prepare the ${surface} stream in time.`)),
    onSome: Effect.succeed,
  });
});

export const boatHostPort = Effect.fnUntraced(function* (sandboxId: string, port: number) {
  const api = yield* BoatApi;
  const response = yield* api.request("POST", "/sandboxes/{sandboxId}/host", { sandboxId, body: { port, localhost: true } });
  return (yield* decode(HostResponse, sandboxId, "hosted port")(response)).url;
});

export const boatReadFile = Effect.fnUntraced(function* (sandboxId: string, path: string) {
  const api = yield* BoatApi;
  const response = yield* api.request("GET", "/sandboxes/{sandboxId}/files", { sandboxId, query: { path, encoding: "base64" } }).pipe(
    Effect.mapError((error) => {
      switch (/\(HTTP (\d{3})\b/.exec(error.message)?.[1]) {
        case "400":
        case "404":
          return new SandboxError({ sandboxId, reason: new SandboxFileNotFound({ message: "There is no file at this path." }) });
        case "409":
          return new SandboxError({ sandboxId, reason: new SandboxRuntimeNotStartedError() });
        case "413":
          return new SandboxError({ sandboxId, reason: new SandboxFileTooLarge({ message: "This file is over 5 MB." }) });
        default:
          return error;
      }
    }),
  );
  return new Uint8Array(Buffer.from((yield* decode(FileResponse, sandboxId, "file")(response)).content, "base64"));
});

export function boatHandle(api: BoatApi["Service"], box: SdkSandboxHandle, sandbox: BoatSandbox): SandboxHandle {
  return {
    id: box.id,
    name: sandbox.name,
    labels: sandbox.labels ?? box.labels,
    keepAlive: api.request("PATCH", "/sandboxes/{sandboxId}", {
      sandboxId: box.id,
      body: { ttlSeconds: SANDBOX_IDLE_SECONDS },
    }).pipe(Effect.asVoid),
    attach: Effect.succeed(box),
  };
}
