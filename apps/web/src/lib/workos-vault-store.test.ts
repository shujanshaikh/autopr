import { assert, describe, it } from "@effect/vitest";
import { Effect, Option, Schema } from "effect";
import { beforeEach, expect, vi } from "vite-plus/test";

import { fakeVault, fakeWorkOSLayer, resetFakeVault, vaultObjectsByName } from "./workos-vault-store.fake";
import { vaultObjectName, vaultStore } from "./workos-vault-store";

beforeEach(() => {
  resetFakeVault();
  vi.clearAllMocks();
});

const conflict = () => Object.assign(new Error("Conflict"), { status: 409 });
const missing = () => Object.assign(new Error("Not found"), { status: 404 });

describe("vaultStore", () => {
  it("keeps the object names existing Vault data is stored under", () => {
    expect(vaultObjectName("grok-account", "user-1")).toBe("autopr-lwc-grok-account-dXNlci0x");
  });

  it.effect("keeps the Vault status without exposing sensitive SDK error details", () => Effect.gen(function* () {
    fakeVault.readObjectByName.mockRejectedValueOnce(Object.assign(new Error("sensitive-token"), { status: 403, body: "sensitive-token" }));
    const error = yield* Effect.flip(vaultStore("credentials", Schema.String).get("key"));
    expect(error.status).toBe(403);
    expect(error.message).not.toContain("sensitive-token");
    expect(error.cause).toBeUndefined();
  }).pipe(Effect.provide(fakeWorkOSLayer)));

  it.effect("does not delete a value renewed while expired cleanup is in flight", () => Effect.gen(function* () {
    const store = vaultStore("race-test", Schema.Number);
    yield* store.set("key", 1, -1);
    const name = vaultObjectName("race-test", "key");

    fakeVault.deleteObject.mockImplementationOnce(async () => {
      const object = vaultObjectsByName.get(name);
      if (!object) throw missing();
      object.value = JSON.stringify({ value: 2, expiresAt: Date.now() + 60_000 });
      object.metadata.versionId = "2";
      throw conflict();
    });

    assert.deepStrictEqual(yield* store.get("key"), Option.some(2));
    assert.isDefined(vaultObjectsByName.get(name));
  }).pipe(Effect.provide(fakeWorkOSLayer)));

  it.effect("gives up instead of looping when expired cleanup keeps conflicting", () => Effect.gen(function* () {
    const store = vaultStore("race-test", Schema.Number);
    yield* store.set("key", 1, -1);
    fakeVault.deleteObject.mockRejectedValue(conflict());

    const error = yield* Effect.flip(store.get("key"));
    assert.strictEqual(error.status, 409);
    assert.isAtMost(fakeVault.deleteObject.mock.calls.length, 4);
    fakeVault.deleteObject.mockReset();
  }).pipe(Effect.provide(fakeWorkOSLayer)));

  it.effect("retries an update when a stale object is deleted before the write", () => Effect.gen(function* () {
    const store = vaultStore("race-test", Schema.Number);
    yield* store.set("key", 1);
    const name = vaultObjectName("race-test", "key");

    fakeVault.updateObject.mockImplementationOnce(async () => {
      vaultObjectsByName.delete(name);
      throw missing();
    });

    const updated = yield* store.update("key", (current) =>
      Effect.succeed({ value: Option.getOrElse(current, () => 0) + 1 }));
    assert.strictEqual(updated, 1);
    assert.deepStrictEqual(yield* store.get("key"), Option.some(1));
  }).pipe(Effect.provide(fakeWorkOSLayer)));

  it.effect("hands a taken value to exactly one concurrent reader", () => Effect.gen(function* () {
    const store = vaultStore("grant", Schema.String);
    yield* store.set("grant-1", "secret");

    const results = yield* Effect.all([store.take("grant-1"), store.take("grant-1")], { concurrency: "unbounded" });

    assert.strictEqual(results.filter((value) => Option.contains(value, "secret")).length, 1);
    assert.strictEqual(vaultObjectsByName.size, 0);
  }).pipe(Effect.provide(fakeWorkOSLayer)));

  it.effect("deletes only a value that still matches, and treats a missing one as done", () => Effect.gen(function* () {
    const store = vaultStore("conditional", Schema.String);
    yield* store.set("key", "current");
    assert.isFalse(yield* store.removeIf("key", (value) => value === "stale"));
    assert.deepStrictEqual(yield* store.get("key"), Option.some("current"));
    assert.isTrue(yield* store.removeIf("key", (value) => value === "current"));
    assert.deepStrictEqual(yield* store.get("key"), Option.none());
    assert.isFalse(yield* store.removeIf("key", () => true));
  }).pipe(Effect.provide(fakeWorkOSLayer)));
});
