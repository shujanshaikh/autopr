import { GROK_FALLBACK_MODELS } from "@autopr/backend/convex/lib/grokModels";
import { createGrokOAuthProvider, type GrokResponsesModel } from "@autopr/grok/ai";
import { type GrokOAuthError, GrokOAuth, GrokTokens } from "@autopr/grok/core";
import { Cache, Clock, Context, DateTime, Duration, Effect, Layer, Option, Redacted, Schema } from "effect";
import { nanoid } from "nanoid";

import type { AgentGrantContext } from "#/lib/trigger-agent-contract";
import type { WorkOSClient, WorkOSError } from "#/lib/workos-client";
import { AgentGrantContextFields, agentGrants, cachedUntilFailure, vaultStore } from "#/lib/workos-vault-store";

const REFRESH_LEASE = Duration.seconds(30);
const REFRESH_LEASE_POLL = Duration.millis(250);
const DEVICE_FLOW_TTL_LIMIT = Duration.minutes(15);
const MODEL_CACHE_TTL = Duration.hours(1);

/** Grok is not connected or the request does not fit the connection. `status` is what API routes answer. */
export class GrokConnectionError extends Schema.TaggedError<GrokConnectionError>()("GrokConnectionError", {
  message: Schema.String,
  status: Schema.Number,
}) {}

/** A user's SuperGrok session as stored, with the refresh lease that serializes token rotation and the cached model list. */
class GrokCredentials extends GrokTokens.extend<GrokCredentials>("@autopr/web/GrokCredentials")({
  refreshLease: Schema.optional(Schema.Struct({ id: Schema.String, expiresAt: Schema.Number })),
  models: Schema.optional(Schema.Array(Schema.String)),
  modelsUpdatedAt: Schema.optional(Schema.Number),
}) {}

/** A device login in progress, keyed by an opaque flow id the browser polls with. */
const GrokDeviceFlow = Schema.Struct({
  userId: Schema.String,
  deviceCode: Schema.RedactedFromValue(Schema.String),
  userCode: Schema.String,
  expiresAt: Schema.Number,
  intervalMs: Schema.Number,
  nextPollAt: Schema.Number,
});

const credentialsStore = vaultStore("grok-account", GrokCredentials);
const deviceFlowStore = vaultStore("grok-device-flow", GrokDeviceFlow);

export const grokAgentGrants = agentGrants("agent-grok-grant", Schema.Struct(AgentGrantContextFields), {
  label: "Grok",
  rejected: (message) => new GrokConnectionError({ message, status: 401 }),
});

const notConnected = () => new GrokConnectionError({ message: "Connect Grok before starting an AI stream.", status: 401 });
const missingFlow = () => new GrokConnectionError({ message: "This Grok connection request is missing or expired.", status: 404 });
const disconnectedWhile = (doing: string) =>
  new GrokConnectionError({ message: `Grok was disconnected while ${doing}.`, status: 401 });

/** The token fields of `tokens`; what xAI did not resend is kept from `previous`. */
const tokenFields = (tokens: GrokTokens, previous?: GrokTokens) => {
  const idToken = tokens.idToken ?? previous?.idToken;
  const scope = tokens.scope ?? previous?.scope;
  const tokenType = tokens.tokenType ?? previous?.tokenType;
  return {
    accessToken: tokens.accessToken,
    refreshToken: tokens.refreshToken,
    expiresAt: tokens.expiresAt,
    ...(idToken !== undefined && { idToken }),
    ...(scope !== undefined && { scope }),
    ...(tokenType !== undefined && { tokenType }),
  };
};

/** Credentials from a sign-in or refresh, without a lease; a refresh keeps the cached models. */
const fromTokens = (tokens: GrokTokens, previous?: GrokCredentials) => new GrokCredentials({
  ...tokenFields(tokens, previous),
  models: previous?.models,
  modelsUpdatedAt: previous?.modelsUpdatedAt,
});

/** `credentials` with its lease or model cache replaced. */
const withFields = (credentials: GrokCredentials, fields: Partial<Pick<GrokCredentials, "refreshLease" | "models" | "modelsUpdatedAt">>) =>
  new GrokCredentials({
    ...tokenFields(credentials),
    refreshLease: credentials.refreshLease,
    models: credentials.models,
    modelsUpdatedAt: credentials.modelsUpdatedAt,
    ...fields,
  });

type GrokFailure = GrokConnectionError | GrokOAuthError | WorkOSError;

/**
 * SuperGrok connections per WorkOS user: the device login, credentials in
 * WorkOS Vault, token refresh under a cross-instance lease, and model discovery.
 */
export class GrokAccounts extends Context.Service<GrokAccounts, {
  startDeviceAuthorization(userId: string): Effect.Effect<{
    flowId: string;
    userCode: string;
    verificationUrl: string;
    expiresAt: number;
    intervalMs: number;
  }, GrokFailure>;
  /** One poll of the device login; polling sooner than the interval allows fails with a 429. */
  pollDeviceAuthorization(userId: string, flowId: string): Effect.Effect<
    { status: "connected" | "denied" | "expired" } | { status: "pending"; intervalMs: number },
    GrokFailure
  >;
  connectionStatus(userId: string): Effect.Effect<
    | { connected: false }
    | { connected: true; email?: string; name?: string; subject?: string; models: ReadonlyArray<string>; expiresAt: number },
    GrokFailure
  >;
  disconnect(userId: string): Effect.Effect<void, WorkOSError>;
  /** Credentials whose access token is not about to expire, refreshing them when needed. */
  freshCredentials(userId: string): Effect.Effect<GrokCredentials, GrokFailure>;
}>()("@autopr/web/lib/grok-auth-runtime-server/GrokAccounts") {
  /** Requires `WorkOSClient` and `GrokOAuth`. */
  static readonly layer = Layer.effect(GrokAccounts, Effect.gen(function* () {
    const oauth = yield* GrokOAuth;
    const context = yield* Effect.context<WorkOSClient>();
    const provide = Effect.provideContext(context);

    const isFresh = (credentials: GrokCredentials) => Effect.map(DateTime.now, (now) => !credentials.needsRefresh(now));

    const startDeviceAuthorization = Effect.fn("GrokAccounts.startDeviceAuthorization")(function* (userId: string) {
      const device = yield* oauth.requestDeviceCode;
      const flowId = nanoid(32);
      const now = yield* Clock.currentTimeMillis;
      const expiresIn = Duration.min(device.expiresIn, DEVICE_FLOW_TTL_LIMIT);
      const flow = {
        userId,
        deviceCode: device.deviceCode,
        userCode: device.userCode,
        expiresAt: now + Duration.toMillis(expiresIn),
        intervalMs: Math.max(1_000, Duration.toMillis(device.interval)),
        nextPollAt: now,
      };
      yield* provide(deviceFlowStore.set(flowId, flow, expiresIn));
      return {
        flowId,
        userCode: flow.userCode,
        verificationUrl: device.verificationUriComplete ?? device.verificationUri,
        expiresAt: flow.expiresAt,
        intervalMs: flow.intervalMs,
      };
    });

    const pollDeviceAuthorization = Effect.fn("GrokAccounts.pollDeviceAuthorization")(function* (userId: string, flowId: string) {
      const stored = yield* provide(deviceFlowStore.get(flowId));
      if (Option.isNone(stored) || stored.value.userId !== userId) return yield* missingFlow();
      if (stored.value.expiresAt <= (yield* Clock.currentTimeMillis)) {
        yield* provide(deviceFlowStore.delete(flowId));
        return { status: "expired" as const };
      }

      // Reserve this poll, so concurrent tabs and instances poll xAI at most once per interval.
      const reserved = yield* provide(deviceFlowStore.update(flowId, (current) => Effect.gen(function* () {
        if (Option.isNone(current) || current.value.userId !== userId) return yield* missingFlow();
        const now = yield* Clock.currentTimeMillis;
        if (current.value.nextPollAt > now) {
          return yield* new GrokConnectionError({ message: "Grok authorization is still pending.", status: 429 });
        }
        return {
          value: { ...current.value, nextPollAt: now + current.value.intervalMs },
          ttl: Math.max(1_000, current.value.expiresAt - now),
        };
      })));

      const result = yield* oauth.pollDeviceToken(reserved.deviceCode).pipe(
        Effect.map((tokens) => ({ status: "success" as const, tokens })),
        Effect.catchReasons("GrokOAuthError", {
          AuthorizationPending: () => Effect.succeed({ status: "pending" as const, slowDown: false }),
          SlowDown: () => Effect.succeed({ status: "pending" as const, slowDown: true }),
          AccessDenied: () => Effect.succeed({ status: "denied" as const }),
          DeviceCodeExpired: () => Effect.succeed({ status: "expired" as const }),
        }),
      );

      if (result.status === "success") {
        yield* provide(credentialsStore.set(userId, fromTokens(result.tokens)));
        yield* provide(deviceFlowStore.delete(flowId));
        return { status: "connected" as const };
      }
      if (result.status === "denied" || result.status === "expired") {
        yield* provide(deviceFlowStore.delete(flowId));
        return { status: result.status };
      }

      // RFC 8628: slow_down adds five seconds to the interval for the rest of the login.
      const intervalMs = result.slowDown ? reserved.intervalMs + 5_000 : reserved.intervalMs;
      yield* provide(deviceFlowStore.update(flowId, (current) => Effect.map(Clock.currentTimeMillis, (now) => ({
        value: { ...Option.getOrElse(current, () => reserved), intervalMs, nextPollAt: now + intervalMs },
        ttl: Math.max(1_000, reserved.expiresAt - now),
      }))));
      return { status: "pending" as const, intervalMs };
    });

    /** Puts the credentials back as they were, unless the refresh lease changed hands. */
    const releaseLease = (userId: string, leaseId: string) =>
      provide(credentialsStore.update(userId, (latest) => Option.match(latest, {
        onNone: () => Effect.fail(disconnectedWhile("refreshing credentials")),
        onSome: (credentials) => Effect.succeed({
          value: credentials.refreshLease?.id === leaseId ? withFields(credentials, { refreshLease: undefined }) : credentials,
        }),
      })));

    /** Refreshes under a lease so one instance rotates the token; the others wait for its result. */
    const refreshWithLease = Effect.fnUntraced(function* (userId: string): Effect.fn.Return<GrokCredentials, GrokFailure> {
      const leaseId = nanoid(16);
      const leased = yield* provide(credentialsStore.update(userId, (latest) => Effect.gen(function* () {
        if (Option.isNone(latest)) return yield* notConnected();
        const current = latest.value;
        const now = yield* Clock.currentTimeMillis;
        if ((yield* isFresh(current)) || (current.refreshLease && current.refreshLease.expiresAt > now)) return { value: current };
        return { value: withFields(current, { refreshLease: { id: leaseId, expiresAt: now + Duration.toMillis(REFRESH_LEASE) } }) };
      })));
      if (!leased.refreshLease) return leased;
      if (leased.refreshLease.id !== leaseId) return yield* waitForRefresh(userId, leased.refreshLease.expiresAt);

      return yield* oauth.refreshTokens(leased.refreshToken).pipe(
        Effect.flatMap((refreshed) => provide(credentialsStore.update(userId, (latest) => Option.match(latest, {
          onNone: () => Effect.fail(disconnectedWhile("refreshing credentials")),
          onSome: (credentials) => Effect.succeed({
            value: credentials.refreshLease?.id === leaseId ? fromTokens(refreshed, leased) : credentials,
          }),
        })))),
        Effect.tapError(() => releaseLease(userId, leaseId).pipe(
          Effect.catch((error) => Effect.logWarning("Could not release the Grok refresh lease; it expires on its own", error)),
        )),
      );
    });

    /** Waits for another instance's refresh until its lease expires, then refreshes itself if still needed. */
    const waitForRefresh = Effect.fnUntraced(
      function* (userId: string, leaseExpiresAt: number): Effect.fn.Return<GrokCredentials, GrokFailure> {
        if ((yield* Clock.currentTimeMillis) >= leaseExpiresAt) return yield* refreshWithLease(userId);
        yield* Effect.sleep(REFRESH_LEASE_POLL);
        const current = yield* provide(credentialsStore.get(userId));
        if (Option.isNone(current)) return yield* notConnected();
        if (!current.value.refreshLease) {
          return (yield* isFresh(current.value)) ? current.value : yield* refreshWithLease(userId);
        }
        return yield* waitForRefresh(userId, leaseExpiresAt);
      });

    // Concurrent requests of one user share a refresh in flight; the result is not kept.
    const refreshes = yield* Cache.makeWith(refreshWithLease, { capacity: 1_000, timeToLive: () => Duration.zero });

    const freshFrom = Effect.fnUntraced(function* (userId: string, loaded: Option.Option<GrokCredentials>) {
      const current = Option.isSome(loaded) ? loaded : yield* provide(credentialsStore.get(userId));
      if (Option.isNone(current)) return yield* notConnected();
      if (yield* isFresh(current.value)) return current.value;
      return yield* Cache.get(refreshes, userId);
    });

    const freshCredentials = (userId: string) =>
      freshFrom(userId, Option.none()).pipe(Effect.withSpan("GrokAccounts.freshCredentials"));

    /** The subscription's models: cached for an hour, else discovered, else the last known or fallback list. */
    const availableModels = Effect.fnUntraced(function* (userId: string, credentials: GrokCredentials) {
      const now = yield* Clock.currentTimeMillis;
      const cached = credentials.models?.length ? credentials.models : undefined;
      if (cached && (credentials.modelsUpdatedAt ?? 0) > now - Duration.toMillis(MODEL_CACHE_TTL)) return cached;

      const discovered = yield* oauth.listModels(credentials.accessToken).pipe(Effect.option);
      const models = Option.isSome(discovered) && discovered.value.length > 0
        ? discovered.value
        : cached ?? [...GROK_FALLBACK_MODELS];
      yield* provide(credentialsStore.update(userId, (latest) => Option.match(latest, {
        onNone: () => Effect.fail(disconnectedWhile("loading models")),
        onSome: (stored) => Effect.succeed({ value: withFields(stored, { models, modelsUpdatedAt: now }) }),
      }))).pipe(Effect.catch((error) => Effect.logWarning("Could not cache the Grok model list", error)));
      return models;
    });

    const connectionStatus = Effect.fn("GrokAccounts.connectionStatus")(function* (userId: string) {
      const stored = yield* provide(credentialsStore.get(userId));
      if (Option.isNone(stored)) return { connected: false as const };
      const fresh = yield* freshFrom(userId, stored);
      const models = yield* availableModels(userId, fresh);
      return {
        connected: true as const,
        ...fresh.identity,
        models,
        expiresAt: DateTime.toEpochMillis(fresh.expiresAt),
      };
    });

    const disconnect = (userId: string) =>
      provide(credentialsStore.delete(userId)).pipe(Effect.withSpan("GrokAccounts.disconnect"));

    return GrokAccounts.of({
      startDeviceAuthorization,
      pollDeviceAuthorization,
      connectionStatus,
      disconnect,
      freshCredentials,
    });
  }));
}

/**
 * A Grok model for an agent run. The run's grant is redeemed on the first
 * request, once; every request reads a fresh subscription token.
 */
export const createGrokResponsesModel = Effect.fn("createGrokResponsesModel")(function* (options: {
  modelId: string;
  promptCacheKey?: string;
  credentialsGrantId: string;
  credentialsGrantContext: AgentGrantContext;
}) {
  const accounts = yield* GrokAccounts;
  const run = Effect.runPromiseWith(yield* Effect.context<never>());
  const userId = yield* cachedUntilFailure(
    Effect.map(grokAgentGrants.take(options.credentialsGrantId, options.credentialsGrantContext), (grant) => grant.userId),
  );
  const provider = createGrokOAuthProvider({
    accessToken: () => run(Effect.flatMap(userId, (id) => accounts.freshCredentials(id)).pipe(
      Effect.map((credentials): Redacted.Redacted<string> => credentials.accessToken),
    )),
    promptCacheKey: options.promptCacheKey,
  });
  const model: GrokResponsesModel = provider.responses(options.modelId);
  return model;
});
