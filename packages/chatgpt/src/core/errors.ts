import { Schema } from "effect";

/** What OpenAI answered when it rejected a request, when there was an answer. */
const UpstreamFields = {
  status: Schema.optional(Schema.Number),
  body: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect()),
};

/** The issuer has no device-code endpoint (`404`); the issuer URL is likely wrong. */
export class DeviceCodeDisabled extends Schema.TaggedError<DeviceCodeDisabled>()("DeviceCodeDisabled", {}) {}

export class DeviceCodeRequestFailed extends Schema.TaggedError<DeviceCodeRequestFailed>()(
  "DeviceCodeRequestFailed",
  UpstreamFields,
) {}

/** Exchanging a device authorization or an authorization code for tokens failed. */
export class TokenExchangeFailed extends Schema.TaggedError<TokenExchangeFailed>()(
  "TokenExchangeFailed",
  UpstreamFields,
) {}

/** A refresh failed for a reason other than a dead refresh token; retrying may work. */
export class TokenRefreshFailed extends Schema.TaggedError<TokenRefreshFailed>()(
  "TokenRefreshFailed",
  UpstreamFields,
) {}

/** OpenAI no longer accepts the refresh token (expired, reused, revoked). The user must sign in again. */
export class RefreshTokenInvalid extends Schema.TaggedError<RefreshTokenInvalid>()("RefreshTokenInvalid", {
  status: Schema.Number,
  body: Schema.String,
  error: Schema.String,
}) {}

/** No usable credentials: nothing stored, or an expired access token without a refresh token. */
export class NotAuthenticated extends Schema.TaggedError<NotAuthenticated>()("NotAuthenticated", {}) {}

/** OpenAI could not be reached, or did not answer before the request deadline. */
export class NetworkError extends Schema.TaggedError<NetworkError>()("NetworkError", {
  cause: Schema.Defect(),
}) {}

export class ModelsRequestFailed extends Schema.TaggedError<ModelsRequestFailed>()(
  "ModelsRequestFailed",
  UpstreamFields,
) {}

export const ChatGPTAuthErrorReason = Schema.Union([
  DeviceCodeDisabled,
  DeviceCodeRequestFailed,
  TokenExchangeFailed,
  TokenRefreshFailed,
  RefreshTokenInvalid,
  NotAuthenticated,
  NetworkError,
  ModelsRequestFailed,
]);
export type ChatGPTAuthErrorReason = typeof ChatGPTAuthErrorReason.Type;

/**
 * Raised by every auth and transport operation. Branch on `reason` with
 * `Effect.catchReason("ChatGPTAuthError", "RefreshTokenInvalid", ...)`.
 */
export class ChatGPTAuthError extends Schema.TaggedError<ChatGPTAuthError>()("ChatGPTAuthError", {
  reason: ChatGPTAuthErrorReason,
  message: Schema.String,
}) {
  /** The upstream HTTP status, when OpenAI answered. */
  get status(): number | undefined {
    return "status" in this.reason ? this.reason.status : undefined;
  }
}

/** A session or rate-limit store failed to read or write. */
export class ChatGPTStoreError extends Schema.TaggedError<ChatGPTStoreError>()("ChatGPTStoreError", {
  operation: Schema.Literals(["get", "set", "delete", "update"]),
  cause: Schema.Defect(),
}) {}
