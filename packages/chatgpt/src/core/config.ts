import {
  DEFAULT_CLIENT_ID,
  DEFAULT_CLIENT_VERSION,
  DEFAULT_CODEX_BASE_URL,
  DEFAULT_ISSUER,
  DEFAULT_ORIGINATOR,
  DEFAULT_SCOPE,
} from "./constants.ts";
import type { FetchLike } from "./types.ts";

/** Overrides for every auth/transport call; {@link resolveConfig} fills in the Codex defaults. */
export interface ChatGPTConfig {
  clientId?: string;
  issuer?: string;
  scope?: string;
  codexBaseUrl?: string;
  originator?: string;
  /** Sent as `client_version`; the ChatGPT backend gates the available models on it. */
  clientVersion?: string;
  fetch?: FetchLike;
  /**
   * Deadline for receiving response headers from OpenAI. Streaming response
   * bodies may outlive it; caller cancellation remains active. Defaults to 30 seconds.
   */
  requestTimeoutMs?: number;
}

export interface ResolvedConfig {
  clientId: string;
  issuer: string;
  scope: string;
  codexBaseUrl: string;
  originator: string;
  clientVersion: string;
  fetch: FetchLike;
  requestTimeoutMs: number;
  tokenUrl: string;
  deviceApiBase: string;
  deviceVerificationUrl: string;
  deviceRedirectUri: string;
}

const stripTrailingSlash = (value: string): string => value.replace(/\/+$/, "");

function resolveFetch(custom?: FetchLike): FetchLike {
  if (typeof custom === "function") return custom;
  if (typeof globalThis.fetch === "function") return globalThis.fetch.bind(globalThis);
  throw new TypeError(
    "No fetch implementation available. Pass `fetch` in the config on runtimes without a global fetch.",
  );
}

/** Applies defaults and derives every endpoint URL from the issuer. */
export function resolveConfig(config: ChatGPTConfig = {}): ResolvedConfig {
  const issuer = stripTrailingSlash(config.issuer ?? DEFAULT_ISSUER);
  return {
    clientId: config.clientId ?? DEFAULT_CLIENT_ID,
    issuer,
    scope: config.scope ?? DEFAULT_SCOPE,
    codexBaseUrl: stripTrailingSlash(config.codexBaseUrl ?? DEFAULT_CODEX_BASE_URL),
    originator: config.originator ?? DEFAULT_ORIGINATOR,
    clientVersion: config.clientVersion ?? DEFAULT_CLIENT_VERSION,
    fetch: resolveFetch(config.fetch),
    requestTimeoutMs:
      typeof config.requestTimeoutMs === "number" &&
      Number.isFinite(config.requestTimeoutMs) &&
      config.requestTimeoutMs > 0
        ? config.requestTimeoutMs
        : 30_000,
    tokenUrl: `${issuer}/oauth/token`,
    deviceApiBase: `${issuer}/api/accounts`,
    deviceVerificationUrl: `${issuer}/codex/device`,
    deviceRedirectUri: `${issuer}/deviceauth/callback`,
  };
}
