import { Context, Effect, Layer, Schema } from "effect";
import * as SecureStore from "expo-secure-store";

/** The platform keychain rejected a read or write. */
export class SecureStorageError extends Schema.TaggedError<SecureStorageError>()("SecureStorageError", {
  method: Schema.Literals(["get", "set", "remove"]),
  key: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message() {
    return "This device's secure storage is unavailable.";
  }
}

/** The device keychain (iOS Keychain, Android Keystore) for credentials. */
export class SecureStorage extends Context.Service<SecureStorage, {
  get(key: string): Effect.Effect<string | null, SecureStorageError>;
  set(key: string, value: string): Effect.Effect<void, SecureStorageError>;
  remove(key: string): Effect.Effect<void, SecureStorageError>;
}>()("@autopr/mobile/auth/SecureStorage") {
  static readonly layer = Layer.succeed(SecureStorage)(SecureStorage.of({
    get: (key) => Effect.tryPromise({
      try: () => SecureStore.getItemAsync(key),
      catch: (cause) => new SecureStorageError({ method: "get", key, cause }),
    }),
    set: (key, value) => Effect.tryPromise({
      try: () => SecureStore.setItemAsync(key, value),
      catch: (cause) => new SecureStorageError({ method: "set", key, cause }),
    }),
    remove: (key) => Effect.tryPromise({
      try: () => SecureStore.deleteItemAsync(key),
      catch: (cause) => new SecureStorageError({ method: "remove", key, cause }),
    }),
  }));

  /** An in-memory keychain for tests. */
  static readonly layerMemory = Layer.sync(SecureStorage)(() => {
    const store = new Map<string, string>();
    return SecureStorage.of({
      get: (key) => Effect.sync(() => store.get(key) ?? null),
      set: (key, value) => Effect.sync(() => void store.set(key, value)),
      remove: (key) => Effect.sync(() => void store.delete(key)),
    });
  });
}
