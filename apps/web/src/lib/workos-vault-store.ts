import { Cache, Clock, Duration, Effect, Exit, Option, Schema } from "effect";
import { Base64Url } from "effect/encoding";
import { nanoid } from "nanoid";

import { AGENT_GRANT_TTL_MS, type AgentGrantContext } from "#/lib/trigger-agent-contract";
import { WorkOSClient, WorkOSError, type WorkOSVaultObject } from "#/lib/workos-client";

/** Attempts per store operation when another writer wins a version check. */
const VAULT_CONFLICT_ATTEMPTS = 4;

/** Stored objects (sessions, grants, Grok credentials) depend on this exact name format. */
export function vaultObjectName(scope: string, key: string) {
  return `autopr-lwc-${scope}-${Base64Url.encode(key)}`;
}

/** What an update writes: the value and how long it lives. */
export interface VaultUpdate<A> {
  readonly value: A;
  readonly ttl?: Duration.Input | undefined;
}

const isStatus = (status: number) => (error: WorkOSError) => error.status === status;
const isMissing = isStatus(404);
const isConflict = isStatus(409);
const retryConflicts = { times: VAULT_CONFLICT_ATTEMPTS - 1, while: isConflict } as const;

/** How every value is stored: JSON with an optional expiry, or a tombstone once taken. */
const Envelope = Schema.fromJsonString(Schema.Struct({
  value: Schema.optionalKey(Schema.Unknown),
  expiresAt: Schema.optionalKey(Schema.Number),
  consumedAt: Schema.optionalKey(Schema.Number),
}));
const decodeEnvelope = Schema.decodeUnknownEffect(Envelope);
const encodeEnvelope = Schema.encodeEffect(Envelope);

/**
 * JSON values in WorkOS Vault, one object per `scope` + key, with optional TTL
 * and version-checked writes. Stored values are untrusted: one that no longer
 * decodes with `schema` reads as absent, and is overwritten by the next write.
 */
export function vaultStore<S extends Schema.Codec<unknown, unknown>>(scope: string, schema: S) {
  type A = S["Type"];
  const decodeValue = Schema.decodeUnknownEffect(schema);
  const encodeValue = Schema.encodeEffect(schema);
  const purpose = { app: "autopr", purpose: "login-with-chatgpt", scope };

  const readObject = (name: string) =>
    WorkOSClient.use((client) => client.vault((vault) => vault.readObjectByName(name))).pipe(
      Effect.map(Option.some<WorkOSVaultObject>),
      Effect.catchIf(isMissing, () => Effect.succeedNone),
    );

  /** The stored envelope with its value decoded, or none when the object is empty or does not decode. */
  const readEnvelope = (object: WorkOSVaultObject) =>
    Effect.gen(function* () {
      if (!object.value) return Option.none();
      const envelope = yield* decodeEnvelope(object.value);
      const value = envelope.value === undefined ? undefined : yield* decodeValue(envelope.value);
      return Option.some({ value: Option.fromUndefinedOr(value), expiresAt: envelope.expiresAt });
    }).pipe(Effect.catchTag("SchemaError", () => Effect.succeedNone));

  const isLive = (envelope: { readonly expiresAt?: number | undefined }, now: number) =>
    envelope.expiresAt === undefined || envelope.expiresAt > now;

  const encode = (envelope: { value?: A; expiresAt?: number; consumedAt?: number }) =>
    Effect.gen(function* () {
      const value = envelope.value === undefined ? undefined : yield* encodeValue(envelope.value);
      return yield* encodeEnvelope({
        ...(value !== undefined && { value }),
        ...(envelope.expiresAt !== undefined && { expiresAt: envelope.expiresAt }),
        ...(envelope.consumedAt !== undefined && { consumedAt: envelope.consumedAt }),
      });
    }).pipe(Effect.orDie);

  const get = Effect.fnUntraced(function* (key: string) {
    const name = vaultObjectName(scope, key);
    const attempt = Effect.gen(function* () {
      const object = yield* readObject(name);
      if (Option.isNone(object)) return Option.none<A>();
      const envelope = yield* readEnvelope(object.value);
      if (Option.isNone(envelope)) return Option.none<A>();
      if (isLive(envelope.value, yield* Clock.currentTimeMillis)) return envelope.value.value;
      // Delete the expired value, unless it was renewed meanwhile: then read it again.
      yield* WorkOSClient.use((client) => client.vault((vault) =>
        vault.deleteObject({ id: object.value.id, versionCheck: object.value.metadata?.versionId })));
      return Option.none<A>();
    }).pipe(Effect.catchIf(isMissing, () => Effect.succeedNone));
    return yield* Effect.retry(attempt, retryConflicts);
  });

  /** Atomically derives and persists a value from the latest stored value; `f` may run once per attempt. */
  const update = Effect.fnUntraced(function* <E, R>(
    key: string,
    f: (current: Option.Option<A>) => Effect.Effect<VaultUpdate<A>, E, R>,
  ) {
    const name = vaultObjectName(scope, key);
    const attempt = Effect.gen(function* () {
      const existing = yield* readObject(name);
      const now = yield* Clock.currentTimeMillis;
      const envelope = Option.isSome(existing) ? yield* readEnvelope(existing.value) : Option.none();
      const current = Option.flatMap(envelope, (stored) => isLive(stored, now) ? stored.value : Option.none<A>());
      const next = yield* f(current);
      const value = yield* encode({
        value: next.value,
        ...(next.ttl !== undefined && { expiresAt: now + Duration.toMillis(Duration.fromInputUnsafe(next.ttl)) }),
      });
      yield* WorkOSClient.use((client) => client.vault((vault) =>
        Option.isSome(existing)
          ? vault.updateObject({ id: existing.value.id, value, versionCheck: existing.value.metadata?.versionId })
          : vault.createObject({ name, value, context: purpose })));
      return next.value;
    });
    return yield* Effect.retry(attempt, {
      times: VAULT_CONFLICT_ATTEMPTS - 1,
      while: (error) => error instanceof WorkOSError && (isConflict(error) || isMissing(error)),
    });
  });

  const set = (key: string, value: A, ttl?: Duration.Input) => Effect.asVoid(update(key, () => Effect.succeed({ value, ttl })));

  const remove = Effect.fnUntraced(function* (key: string) {
    const existing = yield* readObject(vaultObjectName(scope, key));
    if (Option.isSome(existing)) {
      yield* WorkOSClient.use((client) => client.vault((vault) => vault.deleteObject({ id: existing.value.id })));
    }
  });

  /** Atomically consumes a value so it can be read at most once. */
  const take = Effect.fnUntraced(function* (key: string) {
    const name = vaultObjectName(scope, key);
    const deleteQuietly = (id: string) =>
      WorkOSClient.use((client) => client.vault((vault) => vault.deleteObject({ id }))).pipe(Effect.ignore);
    const attempt = Effect.gen(function* () {
      const object = yield* readObject(name);
      if (Option.isNone(object)) return Option.none<A>();
      const envelope = yield* readEnvelope(object.value);
      const now = yield* Clock.currentTimeMillis;
      if (Option.isNone(envelope) || Option.isNone(envelope.value.value) || !isLive(envelope.value, now)) {
        yield* deleteQuietly(object.value.id);
        return Option.none<A>();
      }
      const tombstone = yield* encode({ consumedAt: now });
      yield* WorkOSClient.use((client) => client.vault((vault) =>
        vault.updateObject({ id: object.value.id, value: tombstone, versionCheck: object.value.metadata?.versionId })));
      // The value is already consumed; deleting the tombstone is best-effort.
      yield* deleteQuietly(object.value.id);
      return envelope.value.value;
    }).pipe(Effect.catchIf(isMissing, () => Effect.succeedNone));
    return yield* Effect.retry(attempt, retryConflicts);
  });

  return { get, set, update, delete: remove, take };
}

/**
 * Memoizes `effect` until it fails, so a transient failure (for example a
 * Vault error while redeeming a run's credential grant) is retried by the next
 * run instead of poisoning every later one. Concurrent runs share one attempt.
 */
export const cachedUntilFailure = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(
    Cache.makeWith(() => effect, {
      capacity: 1,
      timeToLive: Exit.match({ onFailure: () => Duration.zero, onSuccess: () => Duration.infinity }),
    }),
    (cache) => Cache.get(cache, undefined),
  );

/** The run a grant is bound to; grant schemas extend these fields. */
export const AgentGrantContextFields = {
  userId: Schema.String,
  taskId: Schema.Literals(["autopr-agent", "autopr-chat-agent"]),
  contextId: Schema.String,
};

/**
 * One-time model credential grants. Trigger.dev retains run payloads, so only
 * the opaque grant id travels to Trigger; the worker takes the grant inside the
 * run, which deletes it. Grants are also revoked after the run or a failed start.
 */
export function agentGrants<S extends Schema.Codec<unknown, unknown> & { readonly Type: AgentGrantContext }, E>(
  scope: string,
  schema: S,
  options: { label: string; rejected: (message: string) => E },
) {
  const store = vaultStore(scope, schema);
  const reject = (problem: string) =>
    Effect.fail(options.rejected(`${options.label} credentials ${problem}. Send the message again to start a fresh run.`));

  return {
    create: Effect.fnUntraced(function* (grant: S["Type"]) {
      const grantId = nanoid(32);
      yield* store.set(grantId, grant, AGENT_GRANT_TTL_MS);
      return grantId;
    }),
    revoke: (grantId: string) => store.delete(grantId),
    take: Effect.fnUntraced(function* (grantId: string, expected: AgentGrantContext) {
      const grant = yield* store.take(grantId);
      if (Option.isNone(grant)) return yield* reject("for this run are missing or expired");
      const { userId, taskId, contextId } = grant.value;
      if (userId !== expected.userId || taskId !== expected.taskId || contextId !== expected.contextId) {
        return yield* reject("do not match this agent run");
      }
      return grant.value;
    }),
  };
}
