import { Schema } from "effect";

export const LoginStatus = Schema.Literals(["unauthenticated", "pending", "authenticated", "expired", "error"]);
export type LoginStatus = typeof LoginStatus.Type;

export const ChatGPTUser = Schema.Struct({
  accountId: Schema.String,
  email: Schema.optional(Schema.String),
  name: Schema.optional(Schema.String),
  plan: Schema.optional(Schema.String),
});
export type ChatGPTUser = typeof ChatGPTUser.Type;

export const DeviceCode = Schema.Struct({
  deviceAuthId: Schema.String,
  userCode: Schema.String,
  verificationUrl: Schema.String,
  interval: Schema.Number,
  expiresAt: Schema.Number,
});
export type DeviceCode = typeof DeviceCode.Type;
