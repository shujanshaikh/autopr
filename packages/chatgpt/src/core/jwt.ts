import { Option, Redacted, Schema } from "effect";
import { AUTH_CLAIM } from "./constants.ts";
import { lenient } from "./internal/schema.ts";
import type { ChatGPTUser } from "./types.ts";

/** The base64url JSON object between a JWT's two dots. */
const JwtPayload = Schema.StringFromBase64Url.pipe(
  Schema.decodeTo(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown))),
);

const ChatGPTClaims = Schema.Struct({
  exp: lenient(Schema.Number),
  email: lenient(Schema.NonEmptyString),
  name: lenient(Schema.NonEmptyString),
  [AUTH_CLAIM]: lenient(
    Schema.Struct({
      chatgpt_account_id: lenient(Schema.String),
      chatgpt_plan_type: lenient(Schema.NonEmptyString),
    }),
  ),
});

type Token = string | Redacted.Redacted<string> | undefined;

/**
 * Decodes a JWT payload without verifying its signature.
 *
 * These tokens come straight from OpenAI's token endpoint over TLS, so we only
 * read claims we already trust. Never use this to validate a token from an
 * untrusted source.
 */
export function decodeJwt(token: Token): Record<string, unknown> | undefined {
  if (token === undefined) return undefined;
  const parts = (Redacted.isRedacted(token) ? Redacted.value(token) : token).split(".");
  if (parts.length !== 3 || !parts[1]) return undefined;
  return Option.getOrUndefined(Schema.decodeUnknownOption(JwtPayload)(parts[1]));
}

function decodeClaims(token: Token) {
  const payload = decodeJwt(token);
  return payload ? Option.getOrUndefined(Schema.decodeUnknownOption(ChatGPTClaims)(payload)) : undefined;
}

/** Extracts the `exp` claim as epoch milliseconds, or `undefined`. */
export function getTokenExpiry(token: Token): number | undefined {
  const exp = decodeClaims(token)?.exp;
  return exp === undefined ? undefined : exp * 1000;
}

/** Reads the ChatGPT account id from an id (or access) token. */
export function deriveAccountId(token: Token): string | undefined {
  return decodeClaims(token)?.[AUTH_CLAIM]?.chatgpt_account_id;
}

/** Builds a public {@link ChatGPTUser} profile from an id token. */
export function parseUser(idToken: Token): ChatGPTUser | undefined {
  const claims = decodeClaims(idToken);
  const accountId = claims?.[AUTH_CLAIM]?.chatgpt_account_id;
  if (!claims || !accountId) return undefined;
  return {
    accountId,
    email: claims.email,
    name: claims.name,
    plan: claims[AUTH_CLAIM]?.chatgpt_plan_type,
  };
}
