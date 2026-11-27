import { vi } from "vite-plus/test";

import { WorkOSClient } from "./workos-client";

/**
 * In-memory stand-in for WorkOS Vault that enforces `versionCheck` like the
 * real service. Tests provide `fakeWorkOSLayer` and call `resetFakeVault` first.
 */
type StoredVaultObject = {
  id: string;
  name: string;
  value: string;
  metadata: { versionId: string };
};

const stored = new Map<string, StoredVaultObject>();
let nextId = 1;

const missing = () => Object.assign(new Error("Not found"), { status: 404 });
const conflict = () => Object.assign(new Error("Conflict"), { status: 409 });
const findById = (id: string) => [...stored.values()].find((object) => object.id === id);

export const vaultObjectsByName = stored;

export const fakeVault = {
  createObject: vi.fn(async (input: { name: string; value: string; context: Record<string, string> }) => {
    if (stored.has(input.name)) throw conflict();
    const object: StoredVaultObject = {
      id: `vault-${nextId++}`,
      name: input.name,
      value: input.value,
      metadata: { versionId: "1" },
    };
    stored.set(input.name, object);
    return object;
  }),
  readObject: vi.fn(async ({ id }: { id: string }) => {
    const object = findById(id);
    if (!object) throw missing();
    return object;
  }),
  readObjectByName: vi.fn(async (name: string) => {
    const object = stored.get(name);
    if (!object) throw missing();
    return object;
  }),
  updateObject: vi.fn(async (input: { id: string; value: string; versionCheck?: string }) => {
    const object = findById(input.id);
    if (!object) throw missing();
    if (input.versionCheck !== undefined && input.versionCheck !== object.metadata.versionId) throw conflict();
    object.value = input.value;
    object.metadata.versionId = String(Number(object.metadata.versionId) + 1);
    return object;
  }),
  deleteObject: vi.fn(async ({ id, versionCheck }: { id: string; versionCheck?: string }) => {
    const object = findById(id);
    if (!object) throw missing();
    if (versionCheck !== undefined && versionCheck !== object.metadata.versionId) throw conflict();
    stored.delete(object.name);
  }),
};

/** `WorkOSClient` over the fake vault. */
export const fakeWorkOSLayer = WorkOSClient.layerTest({ vault: fakeVault as never });

/** Clears stored objects. */
export function resetFakeVault() {
  stored.clear();
  nextId = 1;
}
