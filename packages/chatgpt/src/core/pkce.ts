import { base64UrlEncode } from "./internal/base64.ts";

/** Returns `length` cryptographically-random bytes as a base64url string. */
export function randomToken(length = 32): string {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return base64UrlEncode(bytes);
}
