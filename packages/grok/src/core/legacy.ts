/**
 * Promise adapters over `GrokOAuth` for `apps/web` until it yields the service directly.
 * The web PR switches over and deletes this file.
 */
import { Duration, Effect, Layer, Redacted, Schema } from "effect";
import { FetchHttpClient } from "effect/http";

import { GROK_TOKEN_REFRESH_SKEW, GrokOAuth, GrokOAuthError, GrokTokens, jwtExpiresBy } from "./oauth";

/** @deprecated Use `GrokTokens`; this is its JSON-encoded form (`typeof GrokTokens.Encoded`). */
export type GrokOAuthTokens = typeof GrokTokens.Encoded;

const encodeTokens = Schema.encodeEffect(GrokTokens);

const run = <A>(effect: Effect.Effect<A, GrokOAuthError | Schema.SchemaError, GrokOAuth>) =>
  Effect.runPromise(effect.pipe(
    Effect.catchTag("SchemaError", Effect.die),
    Effect.provide(GrokOAuth.layer.pipe(Layer.provide(FetchHttpClient.layer))),
  ));

/** @deprecated Use `GrokOAuth.requestDeviceCode`. */
export function requestGrokDeviceCode() {
  return run(Effect.gen(function* () {
    const device = yield* (yield* GrokOAuth).requestDeviceCode;
    return {
      deviceCode: Redacted.value(device.deviceCode),
      userCode: device.userCode,
      verificationUri: device.verificationUri,
      verificationUriComplete: device.verificationUriComplete,
      expiresInSeconds: Duration.toSeconds(device.expiresIn),
      intervalSeconds: Duration.toSeconds(device.interval),
    };
  }));
}

type GrokDeviceTokenResult =
  | { status: "pending"; slowDown: boolean }
  | { status: "success"; tokens: GrokOAuthTokens }
  | { status: "denied" }
  | { status: "expired" };

/** @deprecated Use `GrokOAuth.pollDeviceToken` and `Effect.catchReasons("GrokOAuthError", ...)`. */
export function pollGrokDeviceToken(deviceCode: string) {
  return run(Effect.gen(function* () {
    const tokens = yield* (yield* GrokOAuth).pollDeviceToken(Redacted.make(deviceCode));
    const result: GrokDeviceTokenResult = { status: "success", tokens: yield* encodeTokens(tokens) };
    return result;
  }).pipe(
    Effect.catchReasons("GrokOAuthError", {
      AuthorizationPending: () => Effect.succeed({ status: "pending" as const, slowDown: false }),
      SlowDown: () => Effect.succeed({ status: "pending" as const, slowDown: true }),
      AccessDenied: () => Effect.succeed({ status: "denied" as const }),
      DeviceCodeExpired: () => Effect.succeed({ status: "expired" as const }),
    }),
  ));
}

/** @deprecated Use `GrokOAuth.refreshTokens`. */
export function refreshGrokTokens(refreshToken: string) {
  return run(Effect.gen(function* () {
    return yield* encodeTokens(yield* (yield* GrokOAuth).refreshTokens(Redacted.make(refreshToken)));
  }));
}

/** @deprecated Use `GrokOAuth.listModels`. */
export function fetchGrokModels(accessToken: string) {
  return run(Effect.gen(function* () {
    return [...yield* (yield* GrokOAuth).listModels(Redacted.make(accessToken))];
  }));
}

/** @deprecated Use `GROK_TOKEN_REFRESH_SKEW`. */
export const GROK_TOKEN_REFRESH_SKEW_MS = Duration.toMillis(GROK_TOKEN_REFRESH_SKEW);

/** @deprecated Use `GrokTokens.needsRefresh`. Whether a JWT access token expires within the refresh skew. */
export function grokAccessTokenIsExpiring(token: string | undefined): boolean {
  return jwtExpiresBy(token, Date.now() + GROK_TOKEN_REFRESH_SKEW_MS);
}
