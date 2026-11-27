import { assert, describe, it } from "@effect/vitest";
import { DateTime, Duration, Effect, Layer, Redacted, Schema } from "effect";
import { HttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";
import { afterEach, expect, vi } from "vite-plus/test";

import {
  GrokOAuth,
  GrokTokens,
  pollGrokDeviceToken,
  refreshGrokTokens,
} from "../../src/core/index";

/** A `GrokOAuth` whose HTTP client answers every request with `body` and records what was sent. */
function xai(body: unknown, status = 200) {
  const requests: Array<HttpClientRequest.HttpClientRequest> = [];
  const client = HttpClient.make((request) => {
    requests.push(request);
    return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(body, { status })));
  });
  return {
    requests,
    layer: GrokOAuth.layer.pipe(Layer.provide(Layer.succeed(HttpClient.HttpClient, client))),
  };
}

function form(request: HttpClientRequest.HttpClientRequest | undefined) {
  return new URLSearchParams(request?.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "");
}

const jwt = (claims: object) => `header.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signature`;

describe("GrokOAuth", () => {
  it.effect("starts the public Grok CLI device flow with subscription scopes", () => {
    const { requests, layer } = xai({
      device_code: "device",
      user_code: "ABCD-EFGH",
      verification_uri: "https://x.ai/device",
      verification_uri_complete: "https://x.ai/device?code=ABCD-EFGH",
      expires_in: 600,
      interval: 5,
    });
    return Effect.gen(function* () {
      const device = yield* (yield* GrokOAuth).requestDeviceCode;
      const body = form(requests[0]);

      assert.isTrue(Boolean(body.get("client_id")));
      assert.include(body.get("scope"), "grok-cli:access");
      assert.include(body.get("scope"), "api:access");
      assert.include(device.verificationUriComplete, "ABCD-EFGH");
      assert.strictEqual(Redacted.value(device.deviceCode), "device");
      assert.isTrue(Duration.equals(device.expiresIn, Duration.seconds(600)));
    }).pipe(Effect.provide(layer));
  });

  it.effect("falls back to the RFC 8628 defaults when xAI omits the timings", () => {
    const { layer } = xai({ device_code: "device", user_code: "CODE", verification_uri: "https://x.ai/device" });
    return Effect.gen(function* () {
      const device = yield* (yield* GrokOAuth).requestDeviceCode;
      assert.isTrue(Duration.equals(device.expiresIn, Duration.seconds(300)));
      assert.isTrue(Duration.equals(device.interval, Duration.seconds(5)));
      assert.isUndefined(device.verificationUriComplete);
    }).pipe(Effect.provide(layer));
  });

  it.effect.each([
    ["authorization_pending", "AuthorizationPending"],
    ["slow_down", "SlowDown"],
    ["access_denied", "AccessDenied"],
    ["authorization_denied", "AccessDenied"],
    ["expired_token", "DeviceCodeExpired"],
  ] as const)("fails a %s poll with its reason", ([error, reason]) =>
    Effect.gen(function* () {
      const failure = yield* (yield* GrokOAuth).pollDeviceToken(Redacted.make("device")).pipe(Effect.flip);
      assert.strictEqual(failure.reason._tag, reason);
    }).pipe(Effect.provide(xai({ error }, 400).layer)));

  it.effect("exchanges an approved device code for tokens that expire by the clock", () => {
    const { requests, layer } = xai({ access_token: "access", refresh_token: "refresh", expires_in: 60 });
    return Effect.gen(function* () {
      yield* TestClock.setTime(1_000);
      const tokens = yield* (yield* GrokOAuth).pollDeviceToken(Redacted.make("device"));

      assert.strictEqual(form(requests[0]).get("grant_type"), "urn:ietf:params:oauth:grant-type:device_code");
      assert.strictEqual(form(requests[0]).get("device_code"), "device");
      assert.strictEqual(DateTime.toEpochMillis(tokens.expiresAt), 61_000);
      assert.strictEqual(Redacted.value(tokens.accessToken), "access");
    }).pipe(Effect.provide(layer));
  });

  it.effect("keeps a rotating refresh token when xAI omits a replacement", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(10);
      const tokens = yield* (yield* GrokOAuth).refreshTokens(Redacted.make("refresh-old"));
      assert.strictEqual(Redacted.value(tokens.refreshToken), "refresh-old");
      assert.strictEqual(DateTime.toEpochMillis(tokens.expiresAt), 3_600_010);
    }).pipe(Effect.provide(xai({ access_token: "access-new", expires_in: 3600 }).layer)));

  it.effect("rejects a device token without a refresh token as an invalid response", () =>
    Effect.gen(function* () {
      const failure = yield* (yield* GrokOAuth).pollDeviceToken(Redacted.make("device")).pipe(Effect.flip);
      assert.strictEqual(failure.reason._tag, "InvalidResponse");
      assert.strictEqual(failure.status, 502);
    }).pipe(Effect.provide(xai({ access_token: "access" }).layer)));

  it.effect("rejects a device authorization without a device code as an invalid response", () =>
    Effect.gen(function* () {
      const failure = yield* (yield* GrokOAuth).requestDeviceCode.pipe(Effect.flip);
      assert.strictEqual(failure.reason._tag, "InvalidResponse");
      assert.strictEqual(failure.message, "xAI device authorization returned an unexpected response");
    }).pipe(Effect.provide(xai({ user_code: "CODE", verification_uri: "https://x.ai/device" }).layer)));

  it.effect("reports other xAI failures with their status and description", () =>
    Effect.gen(function* () {
      const failure = yield* (yield* GrokOAuth).refreshTokens(Redacted.make("refresh")).pipe(Effect.flip);
      assert.strictEqual(failure.status, 401);
      assert.strictEqual(failure.message, "xAI token refresh failed (401): Refresh token revoked");
      assert.deepInclude(failure.reason, { code: "invalid_grant" });
    }).pipe(Effect.provide(xai({ error: "invalid_grant", error_description: "Refresh token revoked" }, 401).layer)));

  it.effect("reports a request that never got a response as a transport failure", () => {
    const offline = HttpClient.make((request) =>
      Effect.fail(new HttpClientError.HttpClientError({
        reason: new HttpClientError.TransportError({ request, cause: new Error("offline") }),
      })));
    return Effect.gen(function* () {
      const failure = yield* (yield* GrokOAuth).listModels(Redacted.make("access")).pipe(Effect.flip);
      assert.strictEqual(failure.reason._tag, "TransportError");
      assert.strictEqual(failure.status, 502);
    }).pipe(Effect.provide(GrokOAuth.layer.pipe(Layer.provide(Layer.succeed(HttpClient.HttpClient, offline)))));
  });

  it.effect("keeps device-flow error codes as plain failures outside the token poll", () =>
    Effect.gen(function* () {
      const failure = yield* (yield* GrokOAuth).requestDeviceCode.pipe(Effect.flip);
      assert.strictEqual(failure.reason._tag, "ErrorResponse");
      assert.strictEqual(failure.status, 403);
      assert.strictEqual(failure.message, "xAI device authorization failed (403): Client blocked");
    }).pipe(Effect.provide(xai({ error: "access_denied", error_description: "Client blocked" }, 403).layer)));

  it.effect("rejects a model catalog without data as an invalid response", () =>
    Effect.gen(function* () {
      const failure = yield* (yield* GrokOAuth).listModels(Redacted.make("access")).pipe(Effect.flip);
      assert.strictEqual(failure.reason._tag, "InvalidResponse");
    }).pipe(Effect.provide(xai({ models: [] }).layer)));

  it.effect("discovers every model returned for the subscription", () => {
    const { requests, layer } = xai({ data: [{ id: "grok-4" }, { id: "grok-code-fast-1" }, { id: "grok-4" }] });
    return Effect.gen(function* () {
      const models = yield* (yield* GrokOAuth).listModels(Redacted.make("access"));
      assert.deepStrictEqual(models, ["grok-4", "grok-code-fast-1"]);
      assert.strictEqual(requests[0]?.headers.authorization, "Bearer access");
    }).pipe(Effect.provide(layer));
  });

  it.effect("keeps harness-compatible Grok models out of mixed xAI catalogs", () =>
    Effect.gen(function* () {
      const models = yield* (yield* GrokOAuth).listModels(Redacted.make("access"));
      assert.deepStrictEqual(models, ["grok-4.5", "grok-build-0.1"]);
    }).pipe(Effect.provide(xai({
      data: [
        ...["grok-4.5", "grok-imagine-image", "grok-4.20-multi-agent-0309", "grok-build-0.1", "embed-1"].map((id) => ({ id })),
        { id: 42 },
        "not-a-model",
      ],
    }).layer)));
});

describe("GrokTokens", () => {
  const tokens = (accessToken: string, expiresAt: number, idToken?: string) => new GrokTokens({
    accessToken: Redacted.make(accessToken),
    refreshToken: Redacted.make("refresh"),
    expiresAt: DateTime.makeUnsafe(expiresAt),
    ...(idToken !== undefined && { idToken: Redacted.make(idToken) }),
  });
  const now = DateTime.makeUnsafe(1_000_000);

  it("needs a refresh within two minutes of expiry, by expiresAt or the JWT exp", () => {
    assert.isFalse(tokens("opaque", 1_000_000 + 121_000).needsRefresh(now));
    assert.isTrue(tokens("opaque", 1_000_000 + 120_000).needsRefresh(now));
    assert.isTrue(tokens(jwt({ exp: 1_100 }), 1_000_000 + 3_600_000).needsRefresh(now));
    assert.isFalse(tokens(jwt({ exp: 2_000 }), 1_000_000 + 3_600_000).needsRefresh(now));
  });

  it("reads the identity from the ID token before the access token", () => {
    assert.deepStrictEqual(tokens(jwt({ email: "a@x.ai" }), 0, jwt({ email: "id@x.ai", name: "Ada", sub: "u1" })).identity, {
      email: "id@x.ai",
      name: "Ada",
      subject: "u1",
    });
    assert.deepStrictEqual(tokens(jwt({ email: "a@x.ai" }), 0).identity, { email: "a@x.ai" });
    assert.deepStrictEqual(tokens("opaque", 0).identity, {});
  });

  it("keeps the ID token out of inspection", () => {
    assert.notInclude(JSON.stringify(tokens("access", 0, "secret-id-token")), "secret-id-token");
  });

  it("encodes to the plain stored credential shape", () => {
    assert.deepStrictEqual(Schema.encodeSync(GrokTokens)(tokens("access", 5_000, "id")), {
      accessToken: "access",
      refreshToken: "refresh",
      expiresAt: 5_000,
      idToken: "id",
    });
  });
});

describe("deprecated Promise adapters", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("maps poll reasons back to statuses", async () => {
    for (const [error, expected] of [
      ["authorization_pending", { status: "pending", slowDown: false }],
      ["slow_down", { status: "pending", slowDown: true }],
      ["access_denied", { status: "denied" }],
      ["expired_token", { status: "expired" }],
    ] as const) {
      vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error }, { status: 400 })));
      await expect(pollGrokDeviceToken("device")).resolves.toEqual(expected);
    }
  });

  it("returns plain tokens and rejects with the GrokOAuthError", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ access_token: "access-new", expires_in: 60 })));
    await expect(refreshGrokTokens("refresh-old")).resolves.toMatchObject({
      accessToken: "access-new",
      refreshToken: "refresh-old",
    });

    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "invalid_grant" }, { status: 400 })));
    await expect(refreshGrokTokens("refresh-old")).rejects.toMatchObject({
      _tag: "GrokOAuthError",
      status: 400,
      message: "xAI token refresh failed (400): invalid_grant",
    });
  });
});
