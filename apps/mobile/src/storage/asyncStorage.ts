import AsyncStorage from "@react-native-async-storage/async-storage";
import { Effect, Layer } from "effect";
import { KeyValueStore } from "effect/persistence";

const attempt = <A>(method: string, key: string | undefined, run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => new KeyValueStore.KeyValueStoreError({
      method,
      ...(key === undefined ? {} : { key }),
      message: key === undefined ? `AsyncStorage ${method} failed` : `AsyncStorage ${method} failed for ${key}`,
      cause,
    }),
  });

/** `KeyValueStore` backed by the app's AsyncStorage. */
export const layerAsyncStorage = Layer.sync(KeyValueStore.KeyValueStore)(() =>
  KeyValueStore.makeStringOnly({
    get: (key) => attempt("get", key, async () => (await AsyncStorage.getItem(key)) ?? undefined),
    set: (key, value) => attempt("set", key, () => AsyncStorage.setItem(key, value)),
    remove: (key) => attempt("remove", key, () => AsyncStorage.removeItem(key)),
    clear: attempt("clear", undefined, () => AsyncStorage.clear()),
    size: attempt("size", undefined, async () => (await AsyncStorage.getAllKeys()).length),
    keys: attempt("keys", undefined, () => AsyncStorage.getAllKeys()),
  }));
