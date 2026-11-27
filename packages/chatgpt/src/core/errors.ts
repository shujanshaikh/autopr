import { Schema } from "effect";

const UpstreamFields = {
  status: Schema.optional(Schema.Number),
  body: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect()),
};

export class DeviceCodeDisabled extends Schema.TaggedError<DeviceCodeDisabled>()("DeviceCodeDisabled", {}) {}

export class DeviceCodeRequestFailed extends Schema.TaggedError<DeviceCodeRequestFailed>()(
  "DeviceCodeRequestFailed",
  UpstreamFields,
) {}

export class TokenExchangeFailed extends Schema.TaggedError<TokenExchangeFailed>()(
  "TokenExchangeFailed",
  UpstreamFields,
) {}

export class TokenRefreshFailed extends Schema.TaggedError<TokenRefreshFailed>()(
  "TokenRefreshFailed",
  UpstreamFields,
) {}

export class RefreshTokenInvalid extends Schema.TaggedError<RefreshTokenInvalid>()("RefreshTokenInvalid", {
  status: Schema.Number,
  body: Schema.String,
  error: Schema.String,
}) {}

export class NotAuthenticated extends Schema.TaggedError<NotAuthenticated>()("NotAuthenticated", {}) {}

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

export class ChatGPTAuthError extends Schema.TaggedError<ChatGPTAuthError>()("ChatGPTAuthError", {
  reason: ChatGPTAuthErrorReason,
  message: Schema.String,
}) {
  get status(): number | undefined {
    return "status" in this.reason ? this.reason.status : undefined;
  }
}

export class ChatGPTStoreError extends Schema.TaggedError<ChatGPTStoreError>()("ChatGPTStoreError", {
  operation: Schema.Literals(["get", "set", "delete", "update"]),
  cause: Schema.Defect(),
}) {}
