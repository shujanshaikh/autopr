import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  fetchGrokModels,
  pollGrokDeviceToken,
  refreshGrokTokens,
  requestGrokDeviceCode,
} from "../../src/core/index";

describe("Grok OAuth", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("starts the public Grok CLI device flow with subscription scopes", async () => {
    const request = viRequest({
      device_code: "device",
      user_code: "ABCD-EFGH",
      verification_uri: "https://x.ai/device",
      verification_uri_complete: "https://x.ai/device?code=ABCD-EFGH",
      expires_in: 600,
      interval: 5,
    });
    const result = await requestGrokDeviceCode({ fetch: request });
    const body = new URLSearchParams(String(request.mock.calls[0]?.[1]?.body));

    expect(body.get("client_id")).toBeTruthy();
    expect(body.get("scope")).toContain("grok-cli:access");
    expect(body.get("scope")).toContain("api:access");
    expect(result.verificationUriComplete).toContain("ABCD-EFGH");
  });

  it("distinguishes pending, slowdown, denial, expiry, and success", async () => {
    for (const [error, expected] of [
      ["authorization_pending", { status: "pending", slowDown: false }],
      ["slow_down", { status: "pending", slowDown: true }],
      ["access_denied", { status: "denied" }],
      ["expired_token", { status: "expired" }],
    ] as const) {
      await expect(pollGrokDeviceToken("device", {
        fetch: viRequest({ error }, 400),
      })).resolves.toEqual(expected);
    }

    vi.useFakeTimers({ now: 1_000 });
    const request = viRequest({ access_token: "access", refresh_token: "refresh", expires_in: 60 });
    const result = await pollGrokDeviceToken("device", { fetch: request });
    const body = new URLSearchParams(String(request.mock.calls[0]?.[1]?.body));
    expect(body.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:device_code");
    expect(result).toMatchObject({ status: "success", tokens: { expiresAt: 61_000 } });
  });

  it("keeps a rotating refresh token when xAI omits a replacement", async () => {
    vi.useFakeTimers({ now: 10 });
    await expect(refreshGrokTokens("refresh-old", {
      fetch: viRequest({ access_token: "access-new", expires_in: 3600 }),
    })).resolves.toMatchObject({ refreshToken: "refresh-old", expiresAt: 3_600_010 });
  });

  it("discovers every model returned for the subscription", async () => {
    await expect(fetchGrokModels("access", {
      fetch: viRequest({ data: [{ id: "grok-4" }, { id: "grok-code-fast-1" }, { id: "grok-4" }] }),
    })).resolves.toEqual(["grok-4", "grok-code-fast-1"]);
  });

  it("keeps harness-compatible Grok models out of mixed xAI catalogs", async () => {
    await expect(fetchGrokModels("access", {
      fetch: viRequest({
        data: ["grok-4.5", "grok-imagine-image", "grok-4.20-multi-agent-0309", "grok-build-0.1", "embed-1"]
          .map((id) => ({ id })),
      }),
    })).resolves.toEqual(["grok-4.5", "grok-build-0.1"]);
  });
});

function viRequest(body: unknown, status = 200) {
  return vi.fn(async () => Response.json(body, { status })) as unknown as typeof fetch & {
    mock: { calls: Parameters<typeof fetch>[] };
  };
}
