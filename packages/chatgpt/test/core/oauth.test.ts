import { describe, expect, test } from "vite-plus/test";
import { resolveConfig } from "../../src/core/config.ts";
import { ChatGPTAuthError } from "../../src/core/errors.ts";
import { exchangeAuthorizationCode, refreshTokens } from "../../src/core/oauth.ts";
import { createMockFetch, jsonResponse, makeIdToken } from "./helpers.ts";

describe("oauth", () => {
  test("exchanges an authorization code for tokens", async () => {
    const idToken = makeIdToken({ accountId: "acct_9" });
    const fetch = createMockFetch(() =>
      jsonResponse({ access_token: "at", refresh_token: "rt", id_token: idToken, expires_in: 3600 }),
    );
    const config = resolveConfig({ fetch });
    const tokens = await exchangeAuthorizationCode(config, {
      code: "code",
      codeVerifier: "verifier",
      redirectUri: "https://auth.openai.com/deviceauth/callback",
    });
    expect(tokens.accessToken).toBe("at");
    expect(tokens.refreshToken).toBe("rt");
    expect(tokens.accountId).toBe("acct_9");
    expect(tokens.expiresAt).toBeGreaterThan(Date.now());

    const body = String(fetch.calls[0]?.init?.body);
    expect(body).toContain("grant_type=authorization_code");
    expect(body).toContain("code_verifier=verifier");
  });

  test("refreshes tokens and keeps the old refresh token when none is returned", async () => {
    const fetch = createMockFetch(() => jsonResponse({ access_token: "at2", id_token: makeIdToken() }));
    const config = resolveConfig({ fetch });
    const tokens = await refreshTokens(config, "old-refresh");
    expect(tokens.accessToken).toBe("at2");
    expect(tokens.refreshToken).toBe("old-refresh");
  });

  test("maps a dead refresh token to refresh_token_invalid", async () => {
    const fetch = createMockFetch(() => jsonResponse({ error: "refresh_token_expired" }, 400));
    const config = resolveConfig({ fetch });
    await expect(refreshTokens(config, "dead")).rejects.toMatchObject({
      code: "refresh_token_invalid",
    } satisfies Partial<ChatGPTAuthError>);
  });

  test("maps other refresh failures to token_refresh_failed", async () => {
    const fetch = createMockFetch(() => jsonResponse({ error: "server_error" }, 500));
    const config = resolveConfig({ fetch });
    await expect(refreshTokens(config, "x")).rejects.toMatchObject({ code: "token_refresh_failed" });
  });

  test("maps malformed token responses to a typed auth error", async () => {
    const fetch = createMockFetch(() =>
      new Response("not json", { status: 200, headers: { "content-type": "application/json" } }),
    );
    const config = resolveConfig({ fetch });

    await expect(refreshTokens(config, "x")).rejects.toMatchObject({ code: "token_refresh_failed" });
  });

  test("applies the configured request deadline", async () => {
    let signal: AbortSignal | null | undefined;
    const fetch = createMockFetch((_url, init) => {
      signal = init?.signal;
      return jsonResponse({ access_token: "at", refresh_token: "rt", id_token: makeIdToken() });
    });
    const config = resolveConfig({ fetch, requestTimeoutMs: 1234 });

    await refreshTokens(config, "x");
    expect(signal).toBeInstanceOf(AbortSignal);
  });
});
