import { SandboxError as SdkError, connectSandbox } from "@opencoredev/sandbox-sdk";
import { boat, type BoatProvider } from "@opencoredev/sandbox-sdk/boat";
import { Clock, Config, Context, Effect, Layer, Option, Schedule, Schema } from "effect";

import { LenientOptional } from "../internal/schema";
import { BoatCredentials, liveBoatApiKey, type BoatApiKey, type BoatTokenSource } from "./boat-credentials";
import {
  SandboxError,
  SandboxProviderFailure,
  SandboxRefused,
  SandboxRuntimeNotStartedError,
  SandboxTimeout,
} from "./errors";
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
  readonly savedSnapshot?: string;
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

type BoatAccountName = "owner" | "server";

interface BoatAccount {
  readonly name: BoatAccountName;
  readonly client: BoatProvider;
}

interface OwnerAccount {
  readonly own: BoatAccount;
  readonly preferServer: boolean;
  readonly holders: Map<string, BoatAccount>;
}

interface HolderProbe {
  readonly key: string;
  readonly path: string;
  readonly params: Record<string, string>;
  readonly sandboxId?: string;
}

const notConnected = new SandboxError({
  reason: new SandboxRefused({ message: "Connect your Boat account in Settings to use Boat sandboxes." }),
});

const isNotFound = (error: unknown) => error instanceof SdkError && error.code === "not_found";

const serverKey = Config.option(Config.String("BOAT_API_KEY")).pipe(Effect.orDie);

const ownerClient = (key: BoatApiKey) =>
  attachableBoat(refreshingBoat(boat({ snapshots: true, get apiKey() { return key.current(); } }), key.ensureFresh));

const holds = (account: BoatAccount, probe: HolderProbe) =>
  sdkCall(probe.sandboxId, () => account.client.api.request("GET", probe.path, { params: probe.params }).then(
    () => true,
    (error: unknown) => {
      if (isNotFound(error)) return false;
      throw error;
    },
  ));

const findHolder = Effect.fn("BoatApi.findHolder")(function* (
  owner: OwnerAccount,
  [first, second]: readonly [BoatAccount, BoatAccount],
  probe: HolderProbe,
) {
  const holder = (yield* holds(first, probe)) ? first : (yield* holds(second, probe)) ? second : undefined;
  yield* Effect.annotateCurrentSpan({ "boat.lookup": probe.key, "boat.holder": holder?.name ?? "none" });
  if (!holder) {
    yield* Effect.logDebug("Neither Boat account holds this resource; using the first").pipe(Effect.annotateLogs({ lookup: probe.key }));
    return first;
  }
  owner.holders.set(probe.key, holder);
  return holder;
});

export class BoatApi extends Context.Service<BoatApi, {
  request(method: BoatMethod, path: string, options?: BoatRequest): Effect.Effect<unknown, SandboxError>;
  connect(sandboxId: string): Effect.Effect<SdkSandboxHandle, SandboxError>;
  destroy(sandboxId: string): Effect.Effect<void, SandboxError>;
}>()("@autopr/agent/sandbox/BoatApi") {
  static readonly layer = Layer.sync(BoatApi, () => {
    const servers = new Map<string, BoatAccount>();
    const owners = new WeakMap<BoatTokenSource, Option.Option<OwnerAccount>>();

    const server = (apiKey: string) => {
      let account = servers.get(apiKey);
      if (!account) servers.set(apiKey, account = { name: "server", client: attachableBoat(boat({ snapshots: true, apiKey })) });
      return account;
    };

    const owner = Effect.fnUntraced(function* (source: BoatTokenSource) {
      const known = owners.get(source);
      if (known) return known;
      const account = Option.map(yield* source, (token): OwnerAccount => ({
        own: { name: "owner", client: ownerClient(liveBoatApiKey(source, token)) },
        preferServer: token.preferServer === true,
        holders: new Map(),
      }));
      owners.set(source, account);
      return account;
    });

    const lookup = (owner: OwnerAccount, order: readonly [BoatAccount, BoatAccount], probe: HolderProbe) => {
      const known = owner.holders.get(probe.key);
      return known ? Effect.succeed(known) : findHolder(owner, order, probe);
    };

    const pick = Effect.fnUntraced(function* ({ sandboxId, savedSnapshot }: Pick<BoatRequest, "sandboxId" | "savedSnapshot">) {
      const source = yield* BoatCredentials;
      const account = Option.isSome(source) ? yield* owner(source.value) : Option.none<OwnerAccount>();
      const key = yield* serverKey;
      if (Option.isNone(account)) {
        if (Option.isNone(key)) return yield* notConnected;
        return server(key.value);
      }
      const { own, preferServer } = account.value;
      if (Option.isNone(key)) return own;
      const shared = server(key.value);
      const preferred = preferServer ? [shared, own] as const : [own, shared] as const;
      if (sandboxId !== undefined) {
        return yield* lookup(account.value, [own, shared], {
          key: `sandbox:${sandboxId}`,
          path: "/sandboxes/{sandboxId}",
          params: { sandboxId },
          sandboxId,
        });
      }
      if (savedSnapshot !== undefined) {
        return yield* lookup(account.value, preferred, {
          key: `snapshot:${savedSnapshot}`,
          path: "/saved-snapshots/{name}",
          params: { name: savedSnapshot },
        });
      }
      return preferred[0];
    });

    const clientFor = (target: Pick<BoatRequest, "sandboxId" | "savedSnapshot">) =>
      pick(target).pipe(Effect.tap((account) => Effect.annotateCurrentSpan("boat.account", account.name)), Effect.map((account) => account.client));

    return BoatApi.of({
      request: (method, path, options = {}) =>
        Effect.flatMap(clientFor(options), (client) =>
          sdkCall(options.sandboxId, () => client.api.request(method, path, {
            params: { ...(options.sandboxId && path.includes("{sandboxId}") ? { sandboxId: options.sandboxId } : {}), ...options.params },
            query: options.query,
            body: options.body,
          }))),
      connect: (sandboxId) => Effect.flatMap(clientFor({ sandboxId }), (client) =>
        sdkCall(sandboxId, () => connectSandbox(bashProvider(client), sandboxId, { recoverSecrets: false }))),
      destroy: (sandboxId) => Effect.flatMap(clientFor({ sandboxId }), (client) => sdkCall(sandboxId, () => client.destroy(sandboxId))),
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

const runningOrDestroyed = Effect.fnUntraced(function* (response: unknown, sourceId: string | undefined, what: string) {
  const api = yield* BoatApi;
  const { sandbox } = yield* decode(SandboxResponse, sourceId, what)(response);
  return yield* waitUntilRunning(sandbox.id).pipe(Effect.onError(() => api.destroy(sandbox.id).pipe(Effect.ignore)));
});

export const createBoatSandbox = Effect.fnUntraced(function* (body: Record<string, unknown>) {
  const api = yield* BoatApi;
  const response = yield* api.request("POST", "/sandboxes", {
    savedSnapshot: typeof body.from === "string" ? body.from : undefined,
    body: { noEnv: true, visibility: "private", monitoring: false, snapshots: true, ttlSeconds: SANDBOX_IDLE_SECONDS, ...body },
  });
  return yield* runningOrDestroyed(response, undefined, "create");
});

export const forkBoatSandbox = Effect.fnUntraced(function* (sandboxId: string) {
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
    body: { noEnv: true, visibility: "private", monitoring: false, ttlSeconds: SANDBOX_IDLE_SECONDS },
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
