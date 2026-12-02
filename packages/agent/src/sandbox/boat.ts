import { connectSandbox } from "@opencoredev/sandbox-sdk";
import { boat, type BoatProvider } from "@opencoredev/sandbox-sdk/boat";
import { Clock, Context, Effect, Layer, Option, Schedule, Schema, Stream } from "effect";

import { LenientOptional } from "../internal/schema";
import { SandboxError, SandboxProviderFailure, SandboxRuntimeNotStartedError, SandboxTimeout } from "./errors";
import type { SandboxHandle, SandboxStatus, SandboxUsage, SdkSandboxHandle } from "./handle";
import { SANDBOX_IDLE_MINUTES } from "./repo-path";
import { bashProvider, sdkCall } from "./sdk-attach";

export const SANDBOX_IDLE_SECONDS = SANDBOX_IDLE_MINUTES * 60;

const LIFECYCLE_TIMEOUT_MS = 5 * 60_000;
const LIFECYCLE_POLL_MS = 2_000;

const RUNNING = new Set(["ready", "idle", "running"]);
const STARTING = new Set(["init", "provisioning", "provisioned", "cloning"]);

export const BoatSandbox = Schema.Struct({
  id: Schema.String,
  name: LenientOptional(Schema.String),
  state: LenientOptional(Schema.String),
  labels: LenientOptional(Schema.Record(Schema.String, Schema.String)),
  stop: LenientOptional(Schema.Struct({ status: LenientOptional(Schema.String) })),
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
const UsageResponse = Schema.Struct({ seconds: Schema.Number, dollars: Schema.Number, running: Schema.Boolean });

export type BoatMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface BoatRequest {
  readonly sandboxId?: string;
  readonly params?: Record<string, string>;
  readonly body?: unknown;
  readonly query?: Record<string, string>;
}

const decodeAttached = Schema.decodeUnknownSync(Schema.Struct({
  sandbox: Schema.Struct({
    id: Schema.String,
    state: LenientOptional(Schema.String),
    labels: LenientOptional(Schema.Record(Schema.String, Schema.String)),
    createdAt: Schema.String,
  }),
}));

export function attachableBoat(base: BoatProvider): BoatProvider {
  return {
    ...base,
    connect: async (sandboxId) => {
      const { sandbox } = decodeAttached(await base.api.request("GET", "/sandboxes/{sandboxId}", { params: { sandboxId } }));
      return {
        id: sandbox.id,
        labels: sandbox.labels ?? {},
        state: isRunning(sandbox.state) ? "running" : "stopped",
        createdAt: Date.parse(sandbox.createdAt),
      };
    },
  };
}

const BOAT_API_BASE = "https://boat.dev/api/v1";

function boatUrl(path: string, options: BoatRequest) {
  const params: Record<string, string> = { ...(options.sandboxId ? { sandboxId: options.sandboxId } : {}), ...options.params };
  const filled = path.replace(/\{(\w+)\}/g, (_match, name: string) => encodeURIComponent(params[name] ?? ""));
  const url = new URL(`${(process.env.BOAT_API_BASE ?? BOAT_API_BASE).replace(/\/+$/, "")}${filled}`);
  for (const [name, value] of Object.entries(options.query ?? {})) url.searchParams.set(name, value);
  return url;
}

const streamFailure = (sandboxId: string | undefined, message: string, cause?: unknown) =>
  new SandboxError({ sandboxId, reason: new SandboxProviderFailure({ message, cause }) });

const boatLines = (path: string, options: BoatRequest): Stream.Stream<unknown, SandboxError> =>
  Stream.unwrap(Effect.gen(function* () {
    const response = yield* Effect.tryPromise({
      try: (signal) => fetch(boatUrl(path, options), {
        headers: { Authorization: `Bearer ${process.env.BOAT_API_KEY ?? ""}`, Accept: "application/x-ndjson" },
        signal,
      }),
      catch: (cause) => streamFailure(options.sandboxId, "Could not reach Boat's event stream.", cause),
    });
    const { body } = response;
    if (!response.ok || !body) {
      const detail = yield* Effect.promise(() => response.text().catch(() => ""));
      return yield* streamFailure(options.sandboxId, `Boat's event stream answered ${response.status}: ${detail.slice(0, 300)}`);
    }
    return Stream.fromReadableStream({
      evaluate: () => body,
      onError: (cause) => streamFailure(options.sandboxId, "Boat's event stream broke off.", cause),
    }).pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.filter((line) => line.trim().length > 0),
      Stream.mapEffect((line) => Effect.try({
        try: (): unknown => JSON.parse(line),
        catch: (cause) => streamFailure(options.sandboxId, "Boat sent an event line that is not JSON.", cause),
      })),
    );
  }));

export class BoatApi extends Context.Service<BoatApi, {
  request(method: BoatMethod, path: string, options?: BoatRequest): Effect.Effect<unknown, SandboxError>;
  lines(path: string, options?: BoatRequest): Stream.Stream<unknown, SandboxError>;
  connect(sandboxId: string): Effect.Effect<SdkSandboxHandle, SandboxError>;
  destroy(sandboxId: string): Effect.Effect<void, SandboxError>;
}>()("@autopr/agent/sandbox/BoatApi") {
  static readonly layer = Layer.sync(BoatApi, () => {
    let client: BoatProvider | undefined;
    const provider = () => (client ??= attachableBoat(boat({ snapshots: true })));
    return BoatApi.of({
      request: (method, path, options = {}) =>
        sdkCall(options.sandboxId, () => provider().api.request(method, path, {
          params: { ...(options.sandboxId && path.includes("{sandboxId}") ? { sandboxId: options.sandboxId } : {}), ...options.params },
          query: options.query,
          body: options.body,
        })),
      lines: (path, options = {}) => boatLines(path, options),
      connect: (sandboxId) =>
        sdkCall(sandboxId, () => connectSandbox(bashProvider(provider()), sandboxId, { recoverSecrets: false })),
      destroy: (sandboxId) => sdkCall(sandboxId, () => provider().destroy(sandboxId)),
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
    schedule: Schedule.spaced(LIFECYCLE_POLL_MS),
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
  const sandbox = yield* waitFor(sandboxId, (current) => current.state !== "archiving", () =>
    `Boat did not finish stopping the sandbox within ${LIFECYCLE_TIMEOUT_MS / 60_000} minutes.`);
  if (isRunning(sandbox.state)) {
    yield* api.request("PATCH", "/sandboxes/{sandboxId}", { sandboxId, body: { ttlSeconds: SANDBOX_IDLE_SECONDS } });
    return sandbox;
  }
  if (!STARTING.has(sandbox.state ?? "")) {
    yield* api.request("POST", "/sandboxes/{sandboxId}/resume", { sandboxId, body: { ttlSeconds: SANDBOX_IDLE_SECONDS } });
  }
  return yield* waitUntilRunning(sandboxId);
});

const ConversationsResponse = Schema.Struct({
  conversations: Schema.Array(Schema.Struct({ running: LenientOptional(Schema.Boolean) })),
});

export const replaceBoatSandboxEnv = Effect.fnUntraced(function* (sandboxId: string, env: Record<string, string>) {
  const api = yield* BoatApi;
  const { conversations } = yield* api.request("GET", "/sandboxes/{sandboxId}/conversations", { sandboxId }).pipe(
    Effect.flatMap(decode(ConversationsResponse, sandboxId, "conversations")),
  );
  if (conversations.some((conversation) => conversation.running)) return false;
  yield* stopBoatSandbox(sandboxId);
  yield* api.request("POST", "/sandboxes/{sandboxId}/resume", { sandboxId, body: { ttlSeconds: SANDBOX_IDLE_SECONDS, env } });
  yield* waitUntilRunning(sandboxId);
  if (!env.OPENAI_API_KEY) {
    yield* api.request("POST", "/sandboxes/{sandboxId}/commands", { sandboxId, body: { command: "rm -f ~/.codex/auth.json" } });
  }
  return true;
});

export const stopBoatSandbox = Effect.fnUntraced(function* (sandboxId: string) {
  const api = yield* BoatApi;
  let sandbox = yield* waitFor(sandboxId, (current) => !STARTING.has(current.state ?? ""), () =>
    `Boat did not finish starting the sandbox within ${LIFECYCLE_TIMEOUT_MS / 60_000} minutes.`);
  if (isRunning(sandbox.state)) {
    yield* api.request("POST", "/sandboxes/{sandboxId}/stop", { sandboxId });
    sandbox = { ...sandbox, state: "archiving" };
  }
  if (sandbox.state !== "archiving") return;
  yield* waitFor(
    sandboxId,
    (current) => current.state === "archived" || current.state === "error" || current.stop?.status === "completed",
    (current) => `Boat did not stop the sandbox within ${LIFECYCLE_TIMEOUT_MS / 60_000} minutes.`
      + (current.stop?.status === "failing" ? " Boat is still retrying the disk save." : ""),
  );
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

export const forkBoatSandbox = Effect.fnUntraced(function* (sandboxId: string, env?: Record<string, string>) {
  const api = yield* BoatApi;
  const requestedAt = yield* Clock.currentTimeMillis;
  const deadline = requestedAt + LIFECYCLE_TIMEOUT_MS;
  const startedAt = yield* api.request("GET", "/sandboxes/{sandboxId}/snapshots/latest", { sandboxId }).pipe(
    Effect.flatMap(decode(LatestSnapshotResponse, sandboxId, "latest snapshot")),
    Effect.map(({ snapshot }) => Date.parse(snapshot?.createdAt ?? "")),
    Effect.repeat({
      until: (started) => started >= requestedAt || Effect.map(Clock.currentTimeMillis, (now) => now > deadline),
      schedule: Schedule.spaced(LIFECYCLE_POLL_MS),
    }),
  );
  if (!(startedAt >= requestedAt)) {
    return yield* timedOut(sandboxId, "Boat did not snapshot the sandbox in time, so it cannot fork it with the latest changes.");
  }
  const response = yield* api.request("POST", "/sandboxes/{sandboxId}/fork", {
    sandboxId,
    body: { noEnv: true, ...(env ? { env } : {}), visibility: "private", monitoring: false, ttlSeconds: SANDBOX_IDLE_SECONDS },
  });
  return yield* runningOrDestroyed(response, sandboxId, "fork");
});

export const saveBoatSnapshot = Effect.fnUntraced(function* (sandboxId: string, name: string) {
  const api = yield* BoatApi;
  yield* api.request("POST", "/saved-snapshots", { sandboxId, body: { sandboxId, name } });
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

export const boatUsage = Effect.fnUntraced(function* (sandboxId: string) {
  const api = yield* BoatApi;
  const response = yield* api.request("GET", "/sandboxes/{sandboxId}/usage", { sandboxId });
  return (yield* decode(UsageResponse, sandboxId, "usage")(response)) satisfies SandboxUsage;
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
