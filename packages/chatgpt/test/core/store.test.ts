import { assert, describe, it } from "@effect/vitest";
import { Effect, Option, Schema } from "effect";
import { TestClock } from "effect/testing";
import { type KeyValueStore, makeMemoryStore, storeFromKeyValueStore } from "../../src/core/store.ts";

describe("makeMemoryStore", () => {
  it.effect("expires entries on the clock and updates atomically", () =>
    Effect.gen(function* () {
      const store = yield* makeMemoryStore<number>();
      yield* store.set("a", 1, "1 minute");
      yield* store.set("b", 2);
      assert.deepStrictEqual(yield* store.get("a"), Option.some(1));

      yield* TestClock.adjust("1 minute");
      assert.deepStrictEqual(yield* store.get("a"), Option.none());
      assert.deepStrictEqual(yield* store.get("b"), Option.some(2));

      const next = yield* store.update("b", (current) => ({ value: Option.getOrElse(current, () => 0) + 1 }));
      assert.strictEqual(next, 3);
      yield* store.delete("b");
      assert.deepStrictEqual(yield* store.get("b"), Option.none());
    }));
});

describe("storeFromKeyValueStore", () => {
  const Count = Schema.Struct({ count: Schema.Number });

  type Count = typeof Count.Type;
  const fakeStore = () => {
    const map = new Map<string, Count>();
    const store: KeyValueStore<Count> = {
      get: (key) => map.get(key),
      set: (key, value) => void map.set(key, value),
      delete: (key) => void map.delete(key),
      update: (key, updater) => {
        const next = updater(map.get(key));
        map.set(key, next.value);
        return next.value;
      },
    };
    return { map, store };
  };

  it.effect("decodes stored values and reads undecodable ones as absent", () =>
    Effect.gen(function* () {
      const { map, store } = fakeStore();
      const counts = storeFromKeyValueStore(Count, store);
      yield* counts.set("a", { count: 1 }, "1 minute");
      assert.deepStrictEqual(yield* counts.get("a"), Option.some({ count: 1 }));

      // A value written by an older version, or tampered with.
      map.set("a", { count: "one" } as unknown as Count);
      assert.deepStrictEqual(yield* counts.get("a"), Option.none());
      const next = yield* counts.update("a", (current) => ({ value: { count: Option.isNone(current) ? 10 : 0 } }));
      assert.deepStrictEqual(next, { count: 10 });
    }));

  it.effect("wraps a rejecting store in ChatGPTStoreError", () =>
    Effect.gen(function* () {
      const { store } = fakeStore();
      const failing = storeFromKeyValueStore(Count, { ...store, get: () => Promise.reject(new Error("vault down")) });
      const error = yield* Effect.flip(failing.get("a"));
      assert.strictEqual(error._tag, "ChatGPTStoreError");
      assert.strictEqual(error.operation, "get");
    }));
});
