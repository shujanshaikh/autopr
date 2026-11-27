import { Clock, Duration, Effect, Option, Schema } from "effect";
import { ChatGPTStoreError } from "./errors.ts";

export interface StoreUpdate<A> {
  readonly value: A;
  readonly ttl?: Duration.Input;
}

/** A key/value store with per-entry TTL, behind the session and rate-limit services. */
export interface Store<A> {
  readonly get: (key: string) => Effect.Effect<Option.Option<A>, ChatGPTStoreError>;
  readonly set: (key: string, value: A, ttl?: Duration.Input) => Effect.Effect<void, ChatGPTStoreError>;
  readonly delete: (key: string) => Effect.Effect<void, ChatGPTStoreError>;
  /** Atomically derives and persists a value from the latest stored value. */
  readonly update: (
    key: string,
    f: (current: Option.Option<A>) => StoreUpdate<A>,
  ) => Effect.Effect<A, ChatGPTStoreError>;
}

export interface KeyValueStoreUpdate<T> {
  value: T;
  ttlMs?: number;
}

/**
 * A Promise-based key/value store, such as one backed by a vault or KV
 * service. {@link storeFromKeyValueStore} adapts one into a {@link Store}.
 */
export interface KeyValueStore<T> {
  get(key: string): Promise<T | undefined> | T | undefined;
  set(key: string, value: T, options?: { ttlMs?: number }): Promise<void> | void;
  delete(key: string): Promise<void> | void;
  /** Atomically derives and persists a value from the latest stored value. */
  update(key: string, updater: (current: T | undefined) => KeyValueStoreUpdate<T>): Promise<T> | T;
}

const ttlMs = (ttl: Duration.Input | undefined) => (ttl === undefined ? undefined : Duration.toMillis(ttl));

/** A process-local {@link Store} whose entries expire on the `Clock`. */
export const makeMemoryStore = <A>(): Effect.Effect<Store<A>> =>
  Effect.sync(() => {
    const entries = new Map<string, { readonly value: A; readonly expiresAt: number | undefined }>();

    const read = (key: string, now: number) => {
      const entry = entries.get(key);
      return entry && (entry.expiresAt === undefined || entry.expiresAt > now)
        ? Option.some(entry.value)
        : Option.none<A>();
    };
    const write = (key: string, value: A, now: number, ttl: Duration.Input | undefined) => {
      const ms = ttlMs(ttl);
      entries.set(key, { value, expiresAt: ms === undefined ? undefined : now + ms });
    };

    return {
      get: (key) => Effect.map(Clock.currentTimeMillis, (now) => read(key, now)),
      set: (key, value, ttl) => Effect.map(Clock.currentTimeMillis, (now) => write(key, value, now, ttl)),
      delete: (key) => Effect.sync(() => void entries.delete(key)),
      update: (key, f) =>
        Effect.map(Clock.currentTimeMillis, (now) => {
          const next = f(read(key, now));
          write(key, next.value, now, next.ttl);
          return next.value;
        }),
    } satisfies Store<A>;
  });

/**
 * Adapts a Promise-based {@link KeyValueStore} into a {@link Store}. Stored
 * values are untrusted, so reads decode them with `schema`; a value that no
 * longer decodes reads as absent.
 */
export const storeFromKeyValueStore = <S extends Schema.Codec<unknown, unknown>>(
  schema: S,
  store: KeyValueStore<S["Encoded"]>,
): Store<S["Type"]> => {
  const decode = Schema.decodeUnknownOption(schema);
  const decodeEffect = Schema.decodeUnknownEffect(schema);
  const encode = Schema.encodeSync(schema);
  const call = <A>(operation: ChatGPTStoreError["operation"], run: () => Promise<A> | A) =>
    Effect.tryPromise({
      try: async () => run(),
      catch: (cause) => new ChatGPTStoreError({ operation, cause }),
    });

  return {
    get: (key) => Effect.map(call("get", () => store.get(key)), (value) => Option.flatMap(Option.fromNullishOr(value), decode)),
    set: (key, value, ttl) => call("set", () => store.set(key, encode(value), { ttlMs: ttlMs(ttl) })),
    delete: (key) => call("delete", () => store.delete(key)),
    update: (key, f) =>
      call("update", () =>
          store.update(key, (current) => {
            const next = f(Option.flatMap(Option.fromNullishOr(current), decode));
            return { value: encode(next.value), ttlMs: ttlMs(next.ttl) };
          }),
      ).pipe(
        Effect.flatMap((value) =>
          Effect.mapError(decodeEffect(value), (cause) => new ChatGPTStoreError({ operation: "update", cause })),
        ),
      ),
  };
};
