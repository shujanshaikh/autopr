import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const oauth = vi.hoisted(() => ({
  requestDeviceCode: vi.fn(),
  pollDeviceToken: vi.fn(),
  fetchModels: vi.fn(),
  refreshTokens: vi.fn(),
}));

vi.mock("@workos-inc/node", async () => (await import("./workos-vault-store.fake")).workOSModule);

vi.mock("@autopr/grok/core", async (importOriginal) => ({
  ...await importOriginal<typeof import("@autopr/grok/core")>(),
  requestGrokDeviceCode: oauth.requestDeviceCode,
  pollGrokDeviceToken: oauth.pollDeviceToken,
  fetchGrokModels: oauth.fetchModels,
  refreshGrokTokens: oauth.refreshTokens,
}));

import {
  disconnectGrok,
  getGrokConnectionStatus,
  pollGrokDeviceAuthorization,
  startGrokDeviceAuthorization,
} from "./grok-auth-runtime-server";
import { resetFakeVault, vaultObjectsByName } from "./workos-vault-store.fake";

beforeEach(() => {
  resetFakeVault();
  vi.clearAllMocks();
  oauth.requestDeviceCode.mockResolvedValue({
    deviceCode: "device-1",
    userCode: "ABCD-EFGH",
    verificationUri: "https://x.ai/device",
    verificationUriComplete: "https://x.ai/device?code=ABCD-EFGH",
    expiresInSeconds: 600,
    intervalSeconds: 1,
  });
  oauth.pollDeviceToken.mockResolvedValue({
    status: "success",
    tokens: {
      accessToken: "access-1",
      refreshToken: "refresh-1",
      expiresAt: Date.now() + 3_600_000,
    },
  });
  oauth.refreshTokens.mockResolvedValue({
    accessToken: "access-refreshed",
    refreshToken: "refresh-refreshed",
    expiresAt: Date.now() + 3_600_000,
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("Grok connection status", () => {
  it("stays connected when subscription model discovery is unavailable", async () => {
    oauth.fetchModels.mockRejectedValue(new Error("API-key-only model discovery"));
    const flow = await startGrokDeviceAuthorization("user-1");
    expect(flow.verificationUrl).toBe("https://x.ai/device?code=ABCD-EFGH");

    await expect(pollGrokDeviceAuthorization("user-1", flow.flowId)).resolves.toEqual({
      status: "connected",
    });
    await expect(getGrokConnectionStatus("user-1")).resolves.toMatchObject({
      connected: true,
      models: expect.arrayContaining(["grok-build-0.1", "grok-4.5"]),
    });
    expect(vaultObjectsByName.size).toBe(1);
  });

  it("does not restore credentials when a refresh finishes after disconnect", async () => {
    let finishRefresh: ((tokens: {
      accessToken: string;
      refreshToken: string;
      expiresAt: number;
    }) => void) | undefined;
    oauth.pollDeviceToken.mockResolvedValue({
      status: "success",
      tokens: {
        accessToken: "access-expiring",
        refreshToken: "refresh-1",
        expiresAt: Date.now() + 30_000,
      },
    });
    oauth.refreshTokens.mockImplementation(() => new Promise((resolve) => {
      finishRefresh = resolve;
    }));
    const flow = await startGrokDeviceAuthorization("user-1");
    await pollGrokDeviceAuthorization("user-1", flow.flowId);

    const status = getGrokConnectionStatus("user-1");
    await vi.waitFor(() => expect(oauth.refreshTokens).toHaveBeenCalledWith("refresh-1"));
    await disconnectGrok("user-1");
    finishRefresh?.({
      accessToken: "access-refreshed",
      refreshToken: "refresh-refreshed",
      expiresAt: Date.now() + 3_600_000,
    });

    await expect(status).rejects.toThrow("disconnected while refreshing");
    await expect(getGrokConnectionStatus("user-1")).resolves.toEqual({ connected: false });
    expect(vaultObjectsByName.size).toBe(0);
  });
});
