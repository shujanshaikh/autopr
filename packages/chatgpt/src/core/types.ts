import { Schema } from "effect";

export const LoginStatus = Schema.Literals(["unauthenticated", "pending", "authenticated", "expired", "error"]);
export type LoginStatus = typeof LoginStatus.Type;

/** Public profile derived from the id token — safe to expose to the browser. */
export const ChatGPTUser = Schema.Struct({
  accountId: Schema.String,
  email: Schema.optional(Schema.String),
  name: Schema.optional(Schema.String),
  /** ChatGPT plan, e.g. `"free"`, `"plus"`, `"pro"`, when present in the token. */
  plan: Schema.optional(Schema.String),
});
export type ChatGPTUser = typeof ChatGPTUser.Type;

/**
 * A pending device-code login. Show `userCode` to the user and send them to
 * `verificationUrl`; the backend then polls until they authorize.
 */
export const DeviceCode = Schema.Struct({
  deviceAuthId: Schema.String,
  userCode: Schema.String,
  verificationUrl: Schema.String,
  /** Minimum seconds to wait between polls. */
  interval: Schema.Number,
  /** Epoch milliseconds after which the code is no longer valid. */
  expiresAt: Schema.Number,
});
export type DeviceCode = typeof DeviceCode.Type;
