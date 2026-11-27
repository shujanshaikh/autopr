import { Cause, Clock, Context, Effect, Layer, Option, Redacted, Schema } from "effect";
import { HttpClient, HttpClientRequest, type HttpClientResponse } from "effect/http";
import { ChatGPTConfig } from "./config.ts";
import { DEVICE_CODE_TTL_MS } from "./constants.ts";
import {
  ChatGPTAuthError,
  type ChatGPTAuthErrorReason,
  DeviceCodeDisabled,
  DeviceCodeRequestFailed,
  NetworkError,
  NotAuthenticated,
  RefreshTokenInvalid,
  TokenExchangeFailed,
  TokenRefreshFailed,
} from "./errors.ts";
import { lenient } from "./internal/schema.ts";
import { deriveAccountId, getTokenExpiry } from "./jwt.ts";
import { type ChatGPTTokens, isAccessTokenExpired, withAccountId } from "./tokens.ts";
import type { DeviceCode } from "./types.ts";

/** What one device poll found: keep waiting, or the code + server-made PKCE verifier to exchange. */
export type DevicePollResult =
  | { readonly status: "pending" }
  | {
      readonly status: "authorized";
      readonly authorizationCode: Redacted.Redacted<string>;
      readonly codeChallenge: string;
      readonly codeVerifier: Redacted.Redacted<string>;
    };

export interface AuthorizationCodeGrant {
  readonly code: Redacted.Redacted<string>;
  readonly codeVerifier: Redacted.Redacted<string>;
  readonly redirectUri: string;
}

/**
 * Login with ChatGPT against OpenAI's auth server. The device flow is:
 *
 * 1. `requestDeviceCode` — get a short `userCode` + a verification URL.
 * 2. Show them to the user; they open the URL and enter the code.
 * 3. `pollDeviceCode` — poll until OpenAI returns an authorization code.
 * 4. `exchangeDeviceAuthorization` — exchange that code for tokens.
 *
 * Each step is a single request, so a server can advance one poll per status
 * request without blocking. `ensureFresh` refreshes tokens near expiry.
 * Every exchange, body included, is bounded by `ChatGPTConfig.requestTimeout`.
 */
export class ChatGPTOAuth extends Context.Service<
  ChatGPTOAuth,
  {
    readonly requestDeviceCode: Effect.Effect<DeviceCode, ChatGPTAuthError>;
    readonly pollDeviceCode: (
      device: Pick<DeviceCode, "deviceAuthId" | "userCode">,
    ) => Effect.Effect<DevicePollResult, ChatGPTAuthError>;
    readonly exchangeAuthorizationCode: (grant: AuthorizationCodeGrant) => Effect.Effect<ChatGPTTokens, ChatGPTAuthError>;
    readonly exchangeDeviceAuthorization: (
      poll: Extract<DevicePollResult, { status: "authorized" }>,
    ) => Effect.Effect<ChatGPTTokens, ChatGPTAuthError>;
    /** Exchanges a refresh token for a fresh access token (and possibly a new refresh token). */
    readonly refreshTokens: (refreshToken: Redacted.Redacted<string>) => Effect.Effect<ChatGPTTokens, ChatGPTAuthError>;
    /**
     * Returns tokens fresh enough for an API call, refreshing them when the
     * access token is within a minute of expiring. Fails with
     * `NotAuthenticated` when nothing usable is available.
     */
    readonly ensureFresh: (
      tokens: ChatGPTTokens | undefined,
    ) => Effect.Effect<{ readonly tokens: ChatGPTTokens; readonly refreshed: boolean }, ChatGPTAuthError>;
  }
>()("@autopr/chatgpt/core/oauth/ChatGPTOAuth") {
  static readonly layer: Layer.Layer<ChatGPTOAuth, never, HttpClient.HttpClient> = Layer.effect(
    ChatGPTOAuth,
    Effect.gen(function* () {
      const config = yield* ChatGPTConfig;
      // Scoped, so an exchange that answers from the status alone still releases the body.
      const client = (yield* HttpClient.HttpClient).pipe(
        HttpClient.mapRequest(HttpClientRequest.acceptJson),
        HttpClient.withScope,
      );

      const fail = (reason: ChatGPTAuthErrorReason, message: string) =>
        Effect.fail(new ChatGPTAuthError({ reason, message }));

      /**
       * Sends one request and bounds the whole exchange that `use` runs on
       * the response. An unreachable endpoint or a passed deadline fails
       * with `NetworkError` and `unreachable`.
       */
      const exchange = <A>(
        request: HttpClientRequest.HttpClientRequest,
        unreachable: string,
        use: (response: HttpClientResponse.HttpClientResponse) => Effect.Effect<A, ChatGPTAuthError>,
      ) =>
        client.execute(request).pipe(
          Effect.catchTag("HttpClientError", (cause) => fail(new NetworkError({ cause }), unreachable)),
          Effect.flatMap(use),
          Effect.scoped,
          Effect.timeoutOrElse({
            duration: config.requestTimeout,
            orElse: () => fail(new NetworkError({ cause: new Cause.TimeoutError() }), unreachable),
          }),
        );

      /** A body that fails to read is `""`, so it never masks the status. */
      const readBody = (response: HttpClientResponse.HttpClientResponse) =>
        response.text.pipe(Effect.orElseSucceed(() => ""));

      const readJson = <S extends Schema.Decoder<unknown>>(
        schema: S,
        response: HttpClientResponse.HttpClientResponse,
        onInvalid: (cause: unknown) => ChatGPTAuthErrorReason,
        message: string,
      ) =>
        readBody(response).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(schema))),
          Effect.catchTag("SchemaError", (cause) => fail(onInvalid(cause), message)),
        );

      const toTokens = Effect.fnUntraced(function* (json: unknown, previousRefreshToken?: Redacted.Redacted<string>) {
        // Valid JSON that is not an object reads as `{}`: a missing access_token.
        const raw = Option.getOrElse(
          Schema.decodeUnknownOption(TokenResponse)(json),
          (): typeof TokenResponse.Type => ({}),
        );
        if (!raw.access_token) {
          return yield* fail(new TokenExchangeFailed({}), "Token response missing access_token.");
        }
        const now = yield* Clock.currentTimeMillis;
        return {
          accessToken: Redacted.make(raw.access_token),
          refreshToken: raw.refresh_token === undefined ? previousRefreshToken : Redacted.make(raw.refresh_token),
          idToken: raw.id_token === undefined ? undefined : Redacted.make(raw.id_token),
          accountId: deriveAccountId(raw.id_token) ?? deriveAccountId(raw.access_token),
          expiresAt: raw.expires_in !== undefined ? now + raw.expires_in * 1000 : getTokenExpiry(raw.access_token),
        } satisfies ChatGPTTokens;
      });

      const requestDeviceCode = exchange(
        HttpClientRequest.post(`${config.deviceApiBase}/deviceauth/usercode`).pipe(
          HttpClientRequest.bodyJsonUnsafe({ client_id: config.clientId }),
        ),
        "Failed to reach the device authorization endpoint.",
        Effect.fnUntraced(function* (response) {
          if (response.status === 404) {
            return yield* fail(
              new DeviceCodeDisabled({}),
              "Device-code login is not enabled for this server. Verify the issuer URL.",
            );
          }
          if (response.status < 200 || response.status >= 300) {
            const body = yield* readBody(response);
            return yield* fail(
              new DeviceCodeRequestFailed({ status: response.status, body }),
              `Device code request failed (${response.status}).`,
            );
          }
          const raw = yield* readJson(
            UserCodeResponse,
            response,
            (cause) => new DeviceCodeRequestFailed({ status: response.status, cause }),
            "Device authorization endpoint returned an invalid JSON response.",
          );
          const userCode = raw.user_code ?? raw.usercode;
          if (!raw.device_auth_id || !userCode) {
            return yield* fail(new DeviceCodeRequestFailed({}), "Device code response was missing required fields.");
          }
          return {
            deviceAuthId: raw.device_auth_id,
            userCode,
            verificationUrl: config.deviceVerificationUrl,
            interval: normalizeInterval(raw.interval),
            expiresAt: (yield* Clock.currentTimeMillis) + DEVICE_CODE_TTL_MS,
          } satisfies DeviceCode;
        }),
      ).pipe(Effect.withSpan("ChatGPTOAuth.requestDeviceCode"));

      const pollDeviceCode = Effect.fn("ChatGPTOAuth.pollDeviceCode")(function* (
        device: Pick<DeviceCode, "deviceAuthId" | "userCode">,
      ) {
        return yield* exchange(
          HttpClientRequest.post(`${config.deviceApiBase}/deviceauth/token`).pipe(
            HttpClientRequest.bodyJsonUnsafe({ device_auth_id: device.deviceAuthId, user_code: device.userCode }),
          ),
          "Failed to reach the device token endpoint.",
          Effect.fnUntraced(function* (response): Effect.fn.Return<DevicePollResult, ChatGPTAuthError> {
            // 403/404 are the documented "keep waiting" responses. 429 is a
            // transient Cloudflare rate-limit/challenge — also retryable.
            if (response.status === 403 || response.status === 404 || response.status === 429) {
              return { status: "pending" };
            }
            if (response.status < 200 || response.status >= 300) {
              const body = yield* readBody(response);
              return yield* fail(
                new TokenExchangeFailed({ status: response.status, body }),
                `Device authorization failed (${response.status}).`,
              );
            }
            const raw = yield* readJson(
              TokenPollResponse,
              response,
              (cause) => new TokenExchangeFailed({ status: response.status, cause }),
              "Device token endpoint returned an invalid JSON response.",
            );
            if (!raw.authorization_code || !raw.code_verifier || !raw.code_challenge) {
              // A 200 without a code means it is still binding — treat as pending.
              return { status: "pending" };
            }
            return {
              status: "authorized",
              authorizationCode: Redacted.make(raw.authorization_code),
              codeChallenge: raw.code_challenge,
              codeVerifier: Redacted.make(raw.code_verifier),
            };
          }),
        );
      });

      const exchangeAuthorizationCode = Effect.fn("ChatGPTOAuth.exchangeAuthorizationCode")(function* (
        grant: AuthorizationCodeGrant,
      ) {
        return yield* exchange(
          HttpClientRequest.post(config.tokenUrl).pipe(
            HttpClientRequest.bodyUrlParams({
              grant_type: "authorization_code",
              client_id: config.clientId,
              code: Redacted.value(grant.code),
              code_verifier: Redacted.value(grant.codeVerifier),
              redirect_uri: grant.redirectUri,
            }),
          ),
          UNREACHABLE,
          Effect.fnUntraced(function* (response) {
            if (response.status < 200 || response.status >= 300) {
              const body = yield* readBody(response);
              return yield* fail(
                new TokenExchangeFailed({ status: response.status, body }),
                `Authorization code exchange failed (${response.status}).`,
              );
            }
            const json = yield* readJson(
              Schema.Unknown,
              response,
              (cause) => new TokenExchangeFailed({ status: response.status, cause }),
              INVALID_JSON,
            );
            return yield* toTokens(json);
          }),
        );
      });

      const refreshTokens = Effect.fn("ChatGPTOAuth.refreshTokens")(function* (refreshToken: Redacted.Redacted<string>) {
        return yield* exchange(
          HttpClientRequest.post(config.tokenUrl).pipe(
            HttpClientRequest.bodyJsonUnsafe({
              grant_type: "refresh_token",
              refresh_token: Redacted.value(refreshToken),
              client_id: config.clientId,
              scope: config.scope,
            }),
          ),
          UNREACHABLE,
          Effect.fnUntraced(function* (response) {
            if (response.status < 200 || response.status >= 300) {
              const body = yield* readBody(response);
              const dead = Schema.decodeUnknownOption(DeadRefreshTokenBody)(body);
              return yield* Option.isSome(dead)
                ? fail(
                    new RefreshTokenInvalid({ status: response.status, body, error: dead.value.error }),
                    `Refresh token is no longer valid (${dead.value.error}). The user must sign in again.`,
                  )
                : fail(
                    new TokenRefreshFailed({ status: response.status, body }),
                    `Token refresh failed (${response.status}).`,
                  );
            }
            const json = yield* readJson(
              Schema.Unknown,
              response,
              (cause) => new TokenRefreshFailed({ status: response.status, cause }),
              INVALID_JSON,
            );
            return yield* toTokens(json, refreshToken);
          }),
        );
      });

      const ensureFresh = Effect.fn("ChatGPTOAuth.ensureFresh")(function* (tokens: ChatGPTTokens | undefined) {
        if (tokens && !isAccessTokenExpired(tokens, yield* Clock.currentTimeMillis)) {
          return { tokens: withAccountId(tokens), refreshed: false };
        }
        if (!tokens?.refreshToken) {
          return yield* fail(new NotAuthenticated({}), "No ChatGPT credentials available. The user must sign in.");
        }
        return { tokens: withAccountId(yield* refreshTokens(tokens.refreshToken)), refreshed: true };
      });

      return ChatGPTOAuth.of({
        requestDeviceCode,
        pollDeviceCode,
        exchangeAuthorizationCode,
        exchangeDeviceAuthorization: (poll) =>
          exchangeAuthorizationCode({
            code: poll.authorizationCode,
            codeVerifier: poll.codeVerifier,
            redirectUri: config.deviceRedirectUri,
          }),
        refreshTokens,
        ensureFresh,
      });
    }),
  );
}

const UNREACHABLE = "Failed to reach the token endpoint.";
const INVALID_JSON = "Token endpoint returned an invalid JSON response.";

const UserCodeResponse = Schema.Struct({
  device_auth_id: lenient(Schema.String),
  user_code: lenient(Schema.String),
  usercode: lenient(Schema.String),
  interval: lenient(Schema.Union([Schema.Number, Schema.String])),
});

const TokenPollResponse = Schema.Struct({
  authorization_code: lenient(Schema.String),
  code_challenge: lenient(Schema.String),
  code_verifier: lenient(Schema.String),
});

const TokenResponse = Schema.Struct({
  access_token: lenient(Schema.String),
  refresh_token: lenient(Schema.String),
  id_token: lenient(Schema.String),
  expires_in: lenient(Schema.Number),
});

/** Error codes OpenAI returns when a refresh token can no longer be used. */
const DeadRefreshTokenBody = Schema.fromJsonString(
  Schema.Struct({
    error: Schema.Literals(["refresh_token_expired", "refresh_token_reused", "refresh_token_invalidated", "invalid_grant"]),
  }),
);

function normalizeInterval(value: string | number | undefined): number {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
  if (typeof value === "string") {
    const parsed = Number.parseInt(value.trim(), 10);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return 5;
}
