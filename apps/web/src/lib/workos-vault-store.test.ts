import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("@workos-inc/node", async () => (await import("./workos-vault-store.fake")).workOSModule);

import { fakeVault, resetFakeVault, vaultObjectsByName } from "./workos-vault-store.fake";
import { onceUntilRejected, vaultObjectName, WorkOSVaultStore } from "./workos-vault-store";

beforeEach(() => {
  resetFakeVault();
  vi.clearAllMocks();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("WorkOSVaultStore", () => {
  it("keeps the object names existing Vault data is stored under", () => {
    expect(vaultObjectName("grok-account", "user-1")).toBe("autopr-lwc-grok-account-dXNlci0x");
  });

  it("does not delete a value renewed while expired cleanup is in flight", async () => {
    const store = new WorkOSVaultStore<number>("race-test");
    await store.set("key", 1, { ttlMs: -1 });
    const name = vaultObjectName("race-test", "key");

    fakeVault.deleteObject.mockImplementationOnce(async () => {
      const object = vaultObjectsByName.get(name);
      if (!object) throw Object.assign(new Error("Not found"), { status: 404 });
      object.value = JSON.stringify({ value: 2, expiresAt: Date.now() + 60_000 });
      object.metadata.versionId = "2";
      throw Object.assign(new Error("Conflict"), { status: 409 });
    });

    await expect(store.get("key")).resolves.toBe(2);
    expect(vaultObjectsByName.get(name)).toBeDefined();
  });

  it("gives up instead of looping when expired cleanup keeps conflicting", async () => {
    const store = new WorkOSVaultStore<number>("race-test");
    await store.set("key", 1, { ttlMs: -1 });
    fakeVault.deleteObject.mockRejectedValue(Object.assign(new Error("Conflict"), { status: 409 }));

    await expect(store.get("key")).rejects.toMatchObject({ status: 409 });
    expect(fakeVault.deleteObject.mock.calls.length).toBeLessThanOrEqual(4);
    fakeVault.deleteObject.mockReset();
  });

  it("retries an update when a stale object is deleted before the write", async () => {
    const store = new WorkOSVaultStore<number>("race-test");
    await store.set("key", 1);
    const name = vaultObjectName("race-test", "key");

    fakeVault.updateObject.mockImplementationOnce(async () => {
      vaultObjectsByName.delete(name);
      throw Object.assign(new Error("Not found"), { status: 404 });
    });

    await expect(
      store.update("key", (current) => ({ value: (current ?? 0) + 1 })),
    ).resolves.toBe(1);
    await expect(store.get("key")).resolves.toBe(1);
  });

  it("hands a taken value to exactly one concurrent reader", async () => {
    const store = new WorkOSVaultStore<string>("grant");
    await store.set("grant-1", "secret");

    const results = await Promise.all([store.take("grant-1"), store.take("grant-1")]);

    expect(results.filter((value) => value === "secret")).toHaveLength(1);
    expect(vaultObjectsByName.size).toBe(0);
  });
});

describe("onceUntilRejected", () => {
  it("shares one load and retries after a failure", async () => {
    const load = vi.fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error("transient"))
      .mockResolvedValue("ok");
    const get = onceUntilRejected(load);

    await expect(get()).rejects.toThrow("transient");
    await expect(Promise.all([get(), get()])).resolves.toEqual(["ok", "ok"]);
    expect(load).toHaveBeenCalledTimes(2);
  });
});
