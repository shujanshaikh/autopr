import { GrokDeviceCode, GrokOAuth, GrokOAuthError, GrokTokens, SlowDown, TransportError } from "@autopr/grok/core";
import { assert, describe, it } from "@effect/vitest";
import { DateTime, Deferred, Duration, Effect, Fiber, Layer, Redacted } from "effect";
import { beforeEach } from "vite-plus/test";

import { GrokAccounts } from "./grok-auth-runtime-server";
import { fakeWorkOSLayer, resetFakeVault, vaultObjectsByName } from "./workos-vault-store.fake";

beforeEach(() => {
  resetFakeVault();
});

const deviceCode = new GrokDeviceCode({
  deviceCode: Redacted.make("device-1"),
  userCode: "ABCD-EFGH",
  verificationUri: "https://x.ai/device",
  verificationUriComplete: "https://x.ai/device?code=ABCD-EFGH",
  expiresIn: Duration.seconds(600),
  interval: Duration.seconds(1),
});

/** Tokens for `accessToken` that expire `expiresIn` from the test clock's now. */
const tokens = (accessToken: string, refreshToken: string, expiresIn: Duration.Input) =>
  Effect.map(DateTime.now, (now) => new GrokTokens({
    accessToken: Redacted.make(accessToken),
    refreshToken: Redacted.make(refreshToken),
    expiresAt: DateTime.addDuration(now, expiresIn),
  }));

const modelDiscoveryUnavailable = Effect.fail(new GrokOAuthError({
  operation: "xAI model discovery",
  reason: new TransportError({ cause: new Error("API-key-only model discovery") }),
}));

/** `GrokAccounts` over the fake vault and an xAI that answers with `oauth`. */
const accountsLayer = (oauth: Partial<GrokOAuth["Service"]>) =>
  GrokAccounts.layer.pipe(
    Layer.provide(Layer.succeed(GrokOAuth, GrokOAuth.of({
      requestDeviceCode: Effect.succeed(deviceCode),
      pollDeviceToken: () => tokens("access-1", "refresh-1", "1 hour"),
      refreshTokens: () => tokens("access-refreshed", "refresh-refreshed", "1 hour"),
      listModels: () => modelDiscoveryUnavailable,
      ...oauth,
    }))),
    Layer.provideMerge(fakeWorkOSLayer),
  );

describe("Grok connection status", () => {
  it.effect("stays connected when subscription model discovery is unavailable", () => Effect.gen(function* () {
    const accounts = yield* GrokAccounts;
    const flow = yield* accounts.startDeviceAuthorization("user-1");
    assert.strictEqual(flow.verificationUrl, "https://x.ai/device?code=ABCD-EFGH");

    assert.deepStrictEqual(yield* accounts.pollDeviceAuthorization("user-1", flow.flowId), { status: "connected" });
    const status = yield* accounts.connectionStatus("user-1");
    assert.isTrue(status.connected);
    assert.includeMembers(status.connected ? [...status.models] : [], ["grok-build-0.1", "grok-4.5"]);
    assert.strictEqual(vaultObjectsByName.size, 1);
  }).pipe(Effect.provide(accountsLayer({}))));

  it.effect("keeps polling slower after xAI asks it to slow down", () => Effect.gen(function* () {
    const accounts = yield* GrokAccounts;
    const flow = yield* accounts.startDeviceAuthorization("user-1");
    assert.deepStrictEqual(yield* accounts.pollDeviceAuthorization("user-1", flow.flowId), { status: "pending", intervalMs: 6_000 });
    const early = yield* Effect.flip(accounts.pollDeviceAuthorization("user-1", flow.flowId));
    assert.strictEqual(early._tag === "GrokConnectionError" && early.status, 429);
  }).pipe(Effect.provide(accountsLayer({
    pollDeviceToken: () => Effect.fail(new GrokOAuthError({
      operation: "xAI device token exchange",
      reason: new SlowDown(),
    })),
  }))));

  it.effect("does not restore credentials when a refresh finishes after disconnect", () => Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const finish = yield* Deferred.make<GrokTokens>();
    const layer = accountsLayer({
      pollDeviceToken: () => tokens("access-expiring", "refresh-1", "30 seconds"),
      refreshTokens: (refreshToken) => Effect.gen(function* () {
        assert.strictEqual(Redacted.value(refreshToken), "refresh-1");
        yield* Deferred.succeed(started, undefined);
        return yield* Deferred.await(finish);
      }),
    });

    yield* Effect.gen(function* () {
      const accounts = yield* GrokAccounts;
      const flow = yield* accounts.startDeviceAuthorization("user-1");
      yield* accounts.pollDeviceAuthorization("user-1", flow.flowId);

      const status = yield* Effect.forkChild(accounts.connectionStatus("user-1"));
      yield* Deferred.await(started);
      yield* accounts.disconnect("user-1");
      yield* Deferred.succeed(finish, yield* tokens("access-refreshed", "refresh-refreshed", "1 hour"));

      const failure = yield* Effect.flip(Fiber.join(status));
      assert.include(failure.message, "disconnected while refreshing");
      assert.deepStrictEqual(yield* accounts.connectionStatus("user-1"), { connected: false });
      assert.strictEqual(vaultObjectsByName.size, 0);
    }).pipe(Effect.provide(layer));
  }));
});
