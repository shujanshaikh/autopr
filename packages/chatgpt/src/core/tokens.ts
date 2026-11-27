import { Redacted, Schema } from "effect";
import { deriveAccountId, getTokenExpiry } from "./jwt.ts";

/**
 * OAuth tokens for a signed-in ChatGPT user. Every token is `Redacted` in
 * memory and encodes to its plain string, so encrypt the encoded form before
 * it reaches storage.
 *
 * `accessToken` is short-lived; `refreshToken` mints new access tokens.
 * `accountId` is derived from the id token and is required on every model
 * request.
 */
export const ChatGPTTokens = Schema.Struct({
  accessToken: Schema.RedactedFromValue(Schema.String),
  refreshToken: Schema.optional(Schema.RedactedFromValue(Schema.String)),
  idToken: Schema.optional(Schema.RedactedFromValue(Schema.String)),
  /** ChatGPT account id (`chatgpt_account_id` claim), sent as a request header. */
  accountId: Schema.optional(Schema.String),
  /** Epoch milliseconds at which `accessToken` expires, when known. */
  expiresAt: Schema.optional(Schema.Number),
});
export type ChatGPTTokens = typeof ChatGPTTokens.Type;

/** Refresh when the access token is within this window of expiring. */
const EXPIRY_MARGIN_MS = 60 * 1000;

/** `true` when the access token is missing, expired, or expires within a minute of `now` (epoch ms). */
export function isAccessTokenExpired(tokens: ChatGPTTokens, now: number): boolean {
  if (Redacted.value(tokens.accessToken) === "") return true;
  const expiresAt = tokens.expiresAt ?? getTokenExpiry(tokens.accessToken);
  if (expiresAt === undefined) return false;
  return expiresAt <= now + EXPIRY_MARGIN_MS;
}

/** Fills in `accountId` from the id token, then the access token, when it is missing. */
export function withAccountId(tokens: ChatGPTTokens): ChatGPTTokens {
  if (tokens.accountId) return tokens;
  const accountId = deriveAccountId(tokens.idToken) ?? deriveAccountId(tokens.accessToken);
  return accountId ? { ...tokens, accountId } : tokens;
}
