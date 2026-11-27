import { Redacted, Schema } from "effect";
import { deriveAccountId, getTokenExpiry } from "./jwt.ts";

export const ChatGPTTokens = Schema.Struct({
  accessToken: Schema.RedactedFromValue(Schema.String),
  refreshToken: Schema.optional(Schema.RedactedFromValue(Schema.String)),
  idToken: Schema.optional(Schema.RedactedFromValue(Schema.String)),
  accountId: Schema.optional(Schema.String),
  expiresAt: Schema.optional(Schema.Number),
});
export type ChatGPTTokens = typeof ChatGPTTokens.Type;

const EXPIRY_MARGIN_MS = 60 * 1000;

export function isAccessTokenExpired(tokens: ChatGPTTokens, now: number): boolean {
  if (Redacted.value(tokens.accessToken) === "") return true;
  const expiresAt = tokens.expiresAt ?? getTokenExpiry(tokens.accessToken);
  if (expiresAt === undefined) return false;
  return expiresAt <= now + EXPIRY_MARGIN_MS;
}

export function withAccountId(tokens: ChatGPTTokens): ChatGPTTokens {
  if (tokens.accountId) return tokens;
  const accountId = deriveAccountId(tokens.idToken) ?? deriveAccountId(tokens.accessToken);
  return accountId ? { ...tokens, accountId } : tokens;
}
