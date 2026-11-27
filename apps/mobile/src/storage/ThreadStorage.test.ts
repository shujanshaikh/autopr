import { assert, describe, it } from "@effect/vitest";
import { Effect, Layer, Option } from "effect";
import { KeyValueStore } from "effect/persistence";

import { ThreadStorage } from "./ThreadStorage";

const layer = ThreadStorage.layer.pipe(Layer.provideMerge(KeyValueStore.layerMemory));

/** A store whose every read and write fails. */
const unavailable = ThreadStorage.layer.pipe(Layer.provide(Layer.succeed(KeyValueStore.KeyValueStore)(
  KeyValueStore.makeStringOnly({
    get: (key) => Effect.fail(new KeyValueStore.KeyValueStoreError({ method: "get", key, message: "storage unavailable" })),
    set: (key) => Effect.fail(new KeyValueStore.KeyValueStoreError({ method: "set", key, message: "storage unavailable" })),
    remove: (key) => Effect.fail(new KeyValueStore.KeyValueStoreError({ method: "remove", key, message: "storage unavailable" })),
    clear: Effect.void,
    size: Effect.succeed(0),
    keys: Effect.succeed([]),
  }),
)));

describe("ThreadStorage", () => {
  it.effect("claims the initial submit once per thread", () =>
    Effect.gen(function* () {
      const storage = yield* ThreadStorage;
      assert.isTrue(yield* storage.claimInitialSubmit("thread-1"));
      assert.isFalse(yield* storage.claimInitialSubmit("thread-1"));
      assert.isTrue(yield* storage.claimInitialSubmit("thread-2"));
    }).pipe(Effect.provide(layer)));

  it.effect("still claims the initial submit when storage fails", () =>
    Effect.gen(function* () {
      const storage = yield* ThreadStorage;
      assert.isTrue(yield* storage.claimInitialSubmit("thread-1"));
    }).pipe(Effect.provide(unavailable)));

  it.effect("keeps a draft until it is blanked", () =>
    Effect.gen(function* () {
      const storage = yield* ThreadStorage;
      yield* storage.saveDraft("thread-1", "Fix the login flow");
      assert.deepStrictEqual(yield* storage.draft("thread-1"), Option.some("Fix the login flow"));

      yield* storage.saveDraft("thread-1", "   ");
      assert.deepStrictEqual(yield* storage.draft("thread-1"), Option.none());
    }).pipe(Effect.provide(layer)));

  it.effect("round-trips viewed diffs and reads an unreadable value as none viewed", () =>
    Effect.gen(function* () {
      const storage = yield* ThreadStorage;
      yield* storage.saveViewedDiffs("thread-1", new Set(["a", "b"]));
      assert.deepStrictEqual([...(yield* storage.viewedDiffs("thread-1"))], ["a", "b"]);

      yield* (yield* KeyValueStore.KeyValueStore).set("autopr.mobile.viewed-diffs:thread-1", "{not json");
      assert.strictEqual((yield* storage.viewedDiffs("thread-1")).size, 0);
    }).pipe(Effect.provide(layer)));

  it.effect("forgets everything stored for a deleted thread", () =>
    Effect.gen(function* () {
      const storage = yield* ThreadStorage;
      yield* storage.saveDraft("thread-1", "draft");
      yield* storage.saveViewedDiffs("thread-1", new Set(["a"]));
      yield* storage.claimInitialSubmit("thread-1");
      yield* storage.saveDraft("thread-2", "other draft");

      yield* storage.clear("thread-1");
      assert.deepStrictEqual(yield* (yield* KeyValueStore.KeyValueStore).keys, ["autopr.mobile.composer-draft:thread-2"]);
    }).pipe(Effect.provide(layer)));
});
