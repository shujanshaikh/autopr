import type { KeyValueStore, KeyValueStoreUpdate } from "@autopr/chatgpt/server";
import { WorkOS } from "@workos-inc/node";
import { nanoid } from "nanoid";

import { AGENT_GRANT_TTL_MS, type AgentGrantContext } from "#/lib/trigger-agent-contract";

export type WorkOSVaultObject = {
  id: string;
  value?: string;
  metadata?: {
    versionId?: string;
  };
};

type WorkOSVault = {
  createObject(input: {
    name: string;
    value: string;
    context: Record<string, string>;
  }): Promise<WorkOSVaultObject>;
  readObject(input: { id: string }): Promise<WorkOSVaultObject>;
  readObjectByName(name: string): Promise<WorkOSVaultObject>;
  updateObject(input: {
    id: string;
    value: string;
    versionCheck?: string;
  }): Promise<WorkOSVaultObject>;
  deleteObject(input: { id: string; versionCheck?: string }): Promise<void>;
};

type VaultStoreEnvelope<T> = {
  value?: T;
  expiresAt?: number;
  consumedAt?: number;
};

/** Attempts per store operation when another writer wins a version check. */
const VAULT_CONFLICT_ATTEMPTS = 4;

export function getWorkOS() {
  const apiKey = process.env.WORKOS_API_KEY;
  if (!apiKey) {
    throw new Error("WorkOS is not configured. Set WORKOS_API_KEY.");
  }
  return new WorkOS(apiKey);
}

export function getWorkOSVault() {
  return getWorkOS().vault as WorkOSVault;
}

function isResponseStatus(error: unknown, status: number) {
  return (
    typeof error === "object" &&
    error !== null &&
    "status" in error &&
    error.status === status
  );
}

export function isMissingVaultObject(error: unknown) {
  return isResponseStatus(error, 404);
}

export function isVaultConflict(error: unknown) {
  return isResponseStatus(error, 409);
}

/** Stored objects (sessions, grants, Grok credentials) depend on this exact name format. */
export function vaultObjectName(scope: string, key: string) {
  const encodedKey = Buffer.from(key).toString("base64url");
  return `autopr-lwc-${scope}-${encodedKey}`;
}

function readObjectByName(vault: WorkOSVault, name: string) {
  return vault.readObjectByName(name).catch((error: unknown) => {
    if (isMissingVaultObject(error)) return undefined;
    throw error;
  });
}

function isExpired(envelope: VaultStoreEnvelope<unknown>) {
  return envelope.expiresAt !== undefined && envelope.expiresAt <= Date.now();
}

/** JSON values in WorkOS Vault, one object per `scope` + key, with optional TTL and version-checked writes. */
export class WorkOSVaultStore<T> implements KeyValueStore<T> {
  constructor(private readonly scope: string) {}

  async get(key: string): Promise<T | undefined> {
    const name = vaultObjectName(this.scope, key);
    const vault = getWorkOSVault();

    for (let attempt = 1; ; attempt += 1) {
      const object = await readObjectByName(vault, name);
      if (!object?.value) return undefined;

      const envelope = JSON.parse(object.value) as VaultStoreEnvelope<T>;
      if (!isExpired(envelope)) return envelope.value;

      try {
        await vault.deleteObject({
          id: object.id,
          versionCheck: object.metadata?.versionId,
        });
        return undefined;
      } catch (error) {
        if (isMissingVaultObject(error)) return undefined;
        // Renewed while we were deleting the expired value: read it again.
        if (!isVaultConflict(error) || attempt === VAULT_CONFLICT_ATTEMPTS) throw error;
      }
    }
  }

  async set(key: string, value: T, options: { ttlMs?: number } = {}): Promise<void> {
    await this.update(key, () => ({ value, ttlMs: options.ttlMs }));
  }

  async update(
    key: string,
    updater: (current: T | undefined) => KeyValueStoreUpdate<T>,
  ): Promise<T> {
    const name = vaultObjectName(this.scope, key);
    const vault = getWorkOSVault();

    for (let attempt = 1; ; attempt += 1) {
      const existing = await readObjectByName(vault, name);
      const currentEnvelope = existing?.value
        ? JSON.parse(existing.value) as VaultStoreEnvelope<T>
        : undefined;
      const current = currentEnvelope && !isExpired(currentEnvelope) ? currentEnvelope.value : undefined;
      const next = updater(current);
      const serialized = JSON.stringify({
        value: next.value,
        expiresAt: next.ttlMs === undefined ? undefined : Date.now() + next.ttlMs,
      } satisfies VaultStoreEnvelope<T>);

      try {
        if (existing) {
          await vault.updateObject({
            id: existing.id,
            value: serialized,
            versionCheck: existing.metadata?.versionId,
          });
        } else {
          await vault.createObject({
            name,
            value: serialized,
            context: {
              app: "autopr",
              purpose: "login-with-chatgpt",
              scope: this.scope,
            },
          });
        }
        return next.value;
      } catch (error) {
        const retryable = isVaultConflict(error) || isMissingVaultObject(error);
        if (!retryable || attempt === VAULT_CONFLICT_ATTEMPTS) throw error;
      }
    }
  }

  async delete(key: string): Promise<void> {
    const vault = getWorkOSVault();
    const existing = await readObjectByName(vault, vaultObjectName(this.scope, key));
    if (existing) {
      await vault.deleteObject({ id: existing.id });
    }
  }

  /** Atomically consumes a value so it can be read at most once. */
  async take(key: string): Promise<T | undefined> {
    const name = vaultObjectName(this.scope, key);
    const vault = getWorkOSVault();

    for (let attempt = 1; ; attempt += 1) {
      const object = await readObjectByName(vault, name);
      if (!object?.value) return undefined;
      const envelope = JSON.parse(object.value) as VaultStoreEnvelope<T>;
      if (envelope.value === undefined || isExpired(envelope)) {
        await vault.deleteObject({ id: object.id }).catch(() => undefined);
        return undefined;
      }

      try {
        await vault.updateObject({
          id: object.id,
          value: JSON.stringify({ consumedAt: Date.now() } satisfies VaultStoreEnvelope<T>),
          versionCheck: object.metadata?.versionId,
        });
        // The value is already consumed; deleting the tombstone is best-effort.
        await vault.deleteObject({ id: object.id }).catch(() => undefined);
        return envelope.value;
      } catch (error) {
        if (isMissingVaultObject(error)) return undefined;
        if (!isVaultConflict(error) || attempt === VAULT_CONFLICT_ATTEMPTS) throw error;
      }
    }
  }
}

/**
 * Memoizes `load` until it rejects, so a transient failure (for example a
 * Vault error while redeeming a run's credential grant) is retried by the
 * next call instead of poisoning every later one.
 */
export function onceUntilRejected<T>(load: () => Promise<T>): () => Promise<T> {
  let pending: Promise<T> | undefined;
  return () => {
    if (!pending) {
      const current = load();
      pending = current;
      current.catch(() => {
        if (pending === current) pending = undefined;
      });
    }
    return pending;
  };
}

/**
 * One-time model credential grants. Trigger.dev retains run payloads, so only
 * the opaque grant id travels to Trigger; the worker takes the grant inside the
 * run, which deletes it. Grants are also revoked after the run or a failed start.
 */
export function agentGrantStore<T extends AgentGrantContext>(
  scope: string,
  options: { label: string; rejected: (message: string) => Error },
) {
  const store = new WorkOSVaultStore<T>(scope);
  return {
    async create(grant: T) {
      const grantId = nanoid(32);
      await store.set(grantId, grant, { ttlMs: AGENT_GRANT_TTL_MS });
      return grantId;
    },
    revoke: (grantId: string) => store.delete(grantId),
    async take(grantId: string, expected: AgentGrantContext): Promise<T> {
      const grant = await store.take(grantId);
      if (!grant) {
        throw options.rejected(
          `${options.label} credentials for this run are missing or expired. Send the message again to start a fresh run.`,
        );
      }
      if (grant.userId !== expected.userId || grant.taskId !== expected.taskId || grant.contextId !== expected.contextId) {
        throw options.rejected(
          `${options.label} credentials do not match this agent run. Send the message again to start a fresh run.`,
        );
      }
      return grant;
    },
  };
}
