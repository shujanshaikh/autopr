import "@tanstack/react-start/server-only";

import {
  decodeGrokIdentity,
  fetchGrokModels,
  GROK_FALLBACK_MODELS,
  grokAccessTokenIsExpiring,
  pollGrokDeviceToken,
  refreshGrokTokens,
  requestGrokDeviceCode,
  type GrokOAuthTokens,
} from "@autopr/grok/core";
import { createGrokOAuthProvider, type GrokResponsesModel } from "@autopr/grok/ai";
import { nanoid } from "nanoid";

import type { AgentTaskId } from "#/lib/trigger-agent-contract";
import { onceUntilRejected, WorkOSVaultStore } from "#/lib/workos-vault-store";

const TOKEN_REFRESH_SKEW_MS = 120_000;
const REFRESH_LEASE_MS = 30_000;
const DEVICE_FLOW_TTL_LIMIT_MS = 15 * 60 * 1000;
const GROK_AGENT_GRANT_TTL_MS = 2 * 60 * 60 * 1000;
const GROK_MODEL_CACHE_TTL_MS = 60 * 60 * 1000;

type GrokStoredCredentials = GrokOAuthTokens & {
  refreshLease?: { id: string; expiresAt: number };
  models?: string[];
  modelsUpdatedAt?: number;
};

type GrokDeviceFlow = {
  userId: string;
  deviceCode: string;
  userCode: string;
  expiresAt: number;
  intervalMs: number;
  nextPollAt: number;
};

type GrokAgentGrant = {
  userId: string;
  taskId: AgentTaskId;
  contextId: string;
};

const credentialsStore = new WorkOSVaultStore<GrokStoredCredentials>("grok-account");
const deviceFlowStore = new WorkOSVaultStore<GrokDeviceFlow>("grok-device-flow");
const agentGrantStore = new WorkOSVaultStore<GrokAgentGrant>("agent-grok-grant");
const refreshPromises = new Map<string, Promise<GrokStoredCredentials>>();

export class GrokConnectionError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
    this.name = "GrokConnectionError";
  }
}

export async function startGrokDeviceAuthorization(userId: string) {
  const device = await requestGrokDeviceCode();
  const flowId = nanoid(32);
  const now = Date.now();
  const expiresInMs = Math.min(device.expiresInSeconds * 1000, DEVICE_FLOW_TTL_LIMIT_MS);
  const flow: GrokDeviceFlow = {
    userId,
    deviceCode: device.deviceCode,
    userCode: device.userCode,
    expiresAt: now + expiresInMs,
    intervalMs: Math.max(1_000, device.intervalSeconds * 1000),
    nextPollAt: now,
  };
  await deviceFlowStore.set(flowId, flow, { ttlMs: expiresInMs });

  return {
    flowId,
    userCode: flow.userCode,
    verificationUrl: device.verificationUriComplete ?? device.verificationUri,
    expiresAt: flow.expiresAt,
    intervalMs: flow.intervalMs,
  };
}

export async function pollGrokDeviceAuthorization(userId: string, flowId: string) {
  const flow = await deviceFlowStore.get(flowId);
  if (!flow || flow.userId !== userId) {
    throw new GrokConnectionError("This Grok connection request is missing or expired.", 404);
  }
  if (flow.expiresAt <= Date.now()) {
    await deviceFlowStore.delete(flowId);
    return { status: "expired" as const };
  }

  const reserved = await deviceFlowStore.update(flowId, (current) => {
    if (!current || current.userId !== userId) {
      throw new GrokConnectionError("This Grok connection request is missing or expired.", 404);
    }
    if (current.nextPollAt > Date.now()) {
      throw new GrokConnectionError("Grok authorization is still pending.", 429);
    }
    return {
      value: { ...current, nextPollAt: Date.now() + current.intervalMs },
      ttlMs: Math.max(1_000, current.expiresAt - Date.now()),
    };
  });
  const result = await pollGrokDeviceToken(reserved.deviceCode);

  if (result.status === "success") {
    await credentialsStore.set(userId, result.tokens);
    await deviceFlowStore.delete(flowId);
    return { status: "connected" as const };
  }
  if (result.status === "denied" || result.status === "expired") {
    await deviceFlowStore.delete(flowId);
    return { status: result.status };
  }

  const intervalMs = result.slowDown ? reserved.intervalMs + 5_000 : reserved.intervalMs;
  await deviceFlowStore.update(flowId, (current) => ({
    value: {
      ...(current ?? reserved),
      intervalMs,
      nextPollAt: Date.now() + intervalMs,
    },
    ttlMs: Math.max(1_000, reserved.expiresAt - Date.now()),
  }));
  return { status: "pending" as const, intervalMs };
}

export async function getGrokConnectionStatus(userId: string) {
  const credentials = await credentialsStore.get(userId);
  if (!credentials) return { connected: false as const };
  const fresh = await getFreshGrokCredentials(userId, credentials);
  const models = await getAvailableGrokModels(userId, fresh);
  const identity = decodeGrokIdentity(fresh.idToken ?? fresh.accessToken);
  return {
    connected: true as const,
    ...identity,
    models,
    expiresAt: fresh.expiresAt,
  };
}

export async function disconnectGrok(userId: string) {
  await credentialsStore.delete(userId);
}

export async function createGrokAgentGrant(grant: GrokAgentGrant) {
  const grantId = nanoid(32);
  await agentGrantStore.set(grantId, grant, { ttlMs: GROK_AGENT_GRANT_TTL_MS });
  return grantId;
}

export function revokeGrokAgentGrant(grantId: string) {
  return agentGrantStore.delete(grantId);
}

async function resolveGrokAgentGrant(grantId: string, expected: GrokAgentGrant) {
  const grant = await agentGrantStore.take(grantId);
  if (!grant) {
    throw new GrokConnectionError(
      "Grok credentials for this run are missing or expired. Send the message again to start a fresh run.",
      401,
    );
  }
  if (grant.userId !== expected.userId || grant.taskId !== expected.taskId || grant.contextId !== expected.contextId) {
    throw new GrokConnectionError("Grok credentials do not match this agent run.", 401);
  }
  return grant;
}

/** Creates a model that redeems the run's grant lazily, once, and refreshes the subscription token per request. */
export async function createGrokResponsesModel(options: {
  modelId: string;
  promptCacheKey?: string;
  credentialsGrantId: string;
  credentialsGrantContext: GrokAgentGrant;
}): Promise<GrokResponsesModel> {
  const resolveUserId = onceUntilRejected(async () =>
    (await resolveGrokAgentGrant(options.credentialsGrantId, options.credentialsGrantContext)).userId);
  const provider = createGrokOAuthProvider({
    accessToken: async () => (await getFreshGrokCredentials(await resolveUserId())).accessToken,
    promptCacheKey: options.promptCacheKey,
  });
  return provider.responses(options.modelId);
}

function isFresh(credentials: GrokStoredCredentials) {
  return credentials.expiresAt > Date.now() + TOKEN_REFRESH_SKEW_MS
    && !grokAccessTokenIsExpiring(credentials.accessToken, TOKEN_REFRESH_SKEW_MS);
}

async function getFreshGrokCredentials(userId: string, loaded?: GrokStoredCredentials): Promise<GrokStoredCredentials> {
  const current = loaded ?? await credentialsStore.get(userId);
  if (!current) throw new GrokConnectionError("Connect Grok before starting an AI stream.", 401);
  if (isFresh(current)) return current;

  const existingRefresh = refreshPromises.get(userId);
  if (existingRefresh) return existingRefresh;
  const refresh = refreshGrokCredentialsWithLease(userId)
    .finally(() => {
      if (refreshPromises.get(userId) === refresh) refreshPromises.delete(userId);
    });
  refreshPromises.set(userId, refresh);
  return refresh;
}

async function refreshGrokCredentialsWithLease(userId: string): Promise<GrokStoredCredentials> {
  const leaseId = nanoid(16);
  const leased = await credentialsStore.update(userId, (latest) => {
    if (!latest) throw new GrokConnectionError("Connect Grok before starting an AI stream.", 401);
    if (isFresh(latest)) return { value: latest };
    if (latest.refreshLease && latest.refreshLease.expiresAt > Date.now()) return { value: latest };
    return { value: { ...latest, refreshLease: { id: leaseId, expiresAt: Date.now() + REFRESH_LEASE_MS } } };
  });
  if (!leased.refreshLease) return leased;
  if (leased.refreshLease.id !== leaseId) {
    return waitForGrokCredentialRefresh(userId, leased.refreshLease.expiresAt);
  }

  try {
    const refreshed = await refreshGrokTokens(leased.refreshToken);
    const completeRefresh = {
      ...refreshed,
      idToken: refreshed.idToken ?? leased.idToken,
      scope: refreshed.scope ?? leased.scope,
      tokenType: refreshed.tokenType ?? leased.tokenType,
      models: leased.models,
      modelsUpdatedAt: leased.modelsUpdatedAt,
    };
    return await credentialsStore.update(userId, (latest) => {
      if (!latest) {
        throw new GrokConnectionError("Grok was disconnected while refreshing credentials.", 401);
      }

      return {
        value: latest.refreshLease?.id === leaseId
          ? completeRefresh
          : latest,
      };
    });
  } catch (error) {
    await credentialsStore.update(userId, (latest) => {
      if (!latest) {
        throw new GrokConnectionError("Grok was disconnected while refreshing credentials.", 401);
      }

      return {
        value: latest.refreshLease?.id === leaseId
          ? { ...latest, refreshLease: undefined }
          : latest,
      };
    }).catch((releaseError: unknown) => {
      console.warn("Could not release the Grok refresh lease; it expires on its own", releaseError);
    });
    throw error;
  }
}

async function getAvailableGrokModels(userId: string, credentials: GrokStoredCredentials) {
  const cachedModels = credentials.models?.length ? credentials.models : undefined;
  if (cachedModels && (credentials.modelsUpdatedAt ?? 0) > Date.now() - GROK_MODEL_CACHE_TTL_MS) {
    return cachedModels;
  }

  const discovered = await fetchGrokModels(credentials.accessToken).catch(() => undefined);
  const models = discovered?.length
    ? discovered
    : cachedModels ?? [...GROK_FALLBACK_MODELS];
  await credentialsStore.update(userId, (latest) => {
    if (!latest) {
      throw new GrokConnectionError("Grok was disconnected while loading models.", 401);
    }

    return {
      value: {
        ...latest,
        models,
        modelsUpdatedAt: Date.now(),
      },
    };
  }).catch((error: unknown) => {
    console.warn("Could not cache the Grok model list", error);
  });
  return models;
}

async function waitForGrokCredentialRefresh(userId: string, leaseExpiresAt: number) {
  while (Date.now() < leaseExpiresAt) {
    await new Promise<void>((resolve) => setTimeout(resolve, 250));
    const current = await credentialsStore.get(userId);
    if (!current) throw new GrokConnectionError("Connect Grok before starting an AI stream.", 401);
    if (!current.refreshLease) {
      return isFresh(current) ? current : refreshGrokCredentialsWithLease(userId);
    }
  }
  return refreshGrokCredentialsWithLease(userId);
}
