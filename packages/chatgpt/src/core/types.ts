export type FetchLike = typeof fetch;

/**
 * OAuth tokens for a signed-in ChatGPT user.
 *
 * `accessToken` is short-lived; `refreshToken` mints new access tokens. Both are
 * secrets — keep them server-side. `accountId` is derived from the id token and
 * is required on every model request.
 */
export interface ChatGPTTokens {
  accessToken: string;
  refreshToken?: string;
  idToken?: string;
  /** ChatGPT account id (`chatgpt_account_id` claim), sent as a request header. */
  accountId?: string;
  /** Epoch milliseconds at which `accessToken` expires, when known. */
  expiresAt?: number;
}

/** Public profile derived from the id token — safe to expose to the browser. */
export interface ChatGPTUser {
  accountId: string;
  email?: string;
  name?: string;
  /** ChatGPT plan, e.g. `"free"`, `"plus"`, `"pro"`, when present in the token. */
  plan?: string;
}

/**
 * A pending device-code login. Show {@link userCode} to the user and send them
 * to {@link verificationUrl}; the backend then polls until they authorize.
 */
export interface DeviceCode {
  deviceAuthId: string;
  userCode: string;
  verificationUrl: string;
  /** Minimum seconds to wait between polls. */
  interval: number;
  /** Epoch milliseconds after which the code is no longer valid. */
  expiresAt: number;
}

export type DevicePollResult =
  | { status: "pending" }
  | {
      status: "authorized";
      authorizationCode: string;
      codeChallenge: string;
      codeVerifier: string;
    };

export type LoginStatus =
  | "unauthenticated"
  | "pending"
  | "authenticated"
  | "expired"
  | "error";
