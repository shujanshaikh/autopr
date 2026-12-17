import { Clock, Duration, Effect, Option, Schema } from "effect";
import { Base64Url } from "effect/encoding";

import { WorkOSClient, WorkOSError } from "#/lib/workos-client";

const VAULT_CONFLICT_ATTEMPTS = 4;

export function vaultObjectName(scope: string, key: string) {
  return `autopr-lwc-${scope}-${Base64Url.encode(key)}`;
}

export interface VaultUpdate<A> {
  readonly value: A;
  readonly ttl?: Duration.Input | undefined;
}

const isStatus = (status: number) => (error: WorkOSError) => error.status === status;
const isMissing = isStatus(404);
const isConflict = isStatus(409);

export function vaultStore<A, I>(scope: string, schema: Schema.Codec<A, I>) {
  const Envelope = Schema.fromJsonString(Schema.Struct({ value: schema, expiresAt: Schema.optionalKey(Schema.Number) }));
  const decode = Schema.decodeUnknownOption(Envelope);
  const encode = Schema.encodeEffect(Envelope);
  const purpose = { app: "autopr", purpose: "login-with-chatgpt", scope };

  const readObject = (name: string) =>
    WorkOSClient.use((client) => client.vault((vault) => vault.readObjectByName(name))).pipe(
      Effect.map(({ id, metadata, value }) => ({
        id, versionCheck: metadata.versionId ?? undefined, stored: Option.getOrUndefined(decode(value)),
      })),
      Effect.catchIf(isMissing, () => Effect.succeed(undefined)),
    );

  const isLive = (stored: typeof Envelope.Type, now: number) => stored.expiresAt === undefined || stored.expiresAt > now;

  const read = Effect.fnUntraced(function* (key: string, takeIf?: (value: A) => boolean) {
    const object = yield* readObject(vaultObjectName(scope, key));
    if (!object?.stored) return Option.none<A>();
    const { id, versionCheck, stored } = object;
    const live = isLive(stored, yield* Clock.currentTimeMillis);
    if (live) {
      if (!takeIf) return Option.some(stored.value);
      if (!takeIf(stored.value)) return Option.none<A>();
    }
    yield* WorkOSClient.use((client) => client.vault((vault) => vault.deleteObject({ id, versionCheck })));
    return live ? Option.some(stored.value) : Option.none<A>();
  }, Effect.catchIf(isMissing, () => Effect.succeedNone), Effect.retry({ times: VAULT_CONFLICT_ATTEMPTS - 1, while: isConflict }));

  const update = Effect.fnUntraced(function* <E, R>(
    key: string,
    f: (current: Option.Option<A>) => Effect.Effect<VaultUpdate<A>, E, R>,
  ) {
    const name = vaultObjectName(scope, key);
    const attempt = Effect.gen(function* () {
      const existing = yield* readObject(name);
      const now = yield* Clock.currentTimeMillis;
      const current = existing?.stored && isLive(existing.stored, now) ? Option.some(existing.stored.value) : Option.none<A>();
      const next = yield* f(current);
      const value = yield* encode({
        value: next.value,
        ...(next.ttl !== undefined && { expiresAt: now + Duration.toMillis(Duration.fromInputUnsafe(next.ttl)) }),
      }).pipe(Effect.mapError(() => new WorkOSError({ message: "Could not encode Vault data." })));
      yield* WorkOSClient.use((client) => client.vault(async (vault) => {
        if (existing) await vault.updateObject({ id: existing.id, value, versionCheck: existing.versionCheck });
        else await vault.createObject({ name, value, context: purpose });
      }));
      return next.value;
    });
    return yield* Effect.retry(attempt, {
      times: VAULT_CONFLICT_ATTEMPTS - 1,
      while: (error) => error instanceof WorkOSError && (isConflict(error) || isMissing(error)),
    });
  });

  const set = (key: string, value: A, ttl?: Duration.Input) => Effect.asVoid(update(key, () => Effect.succeed({ value, ttl })));

  const get = (key: string) => read(key);
  const take = (key: string, matches: (value: A) => boolean = () => true) => read(key, matches);
  const removeIf = (key: string, matches: (value: A) => boolean) => Effect.map(read(key, matches), Option.isSome);

  return { get, set, update, removeIf, take };
}
