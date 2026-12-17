import { createHash } from "node:crypto";

import { Effect, Redacted } from "effect";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { chatGPTAccessToken, chatGPTModels, disconnectChatGPT, finishChatGPT, startChatGPT } from "./chatgpt-server";
import { harnessKeyHints, readHarnessKeys, saveHarnessKey } from "./harness-keys-server";
import type { WorkOSAuth } from "./workos-session";
import { fakeWorkOSLayer, resetFakeVault } from "./workos-vault-store.fake";

const issuer = "https://auth.openai.com";
const clientId = "oaiapp_test";
const redirectUri = "https://app.test/api/harness/chatgpt";
const auth = { user: { id: "owner" }, sessionId: "session", accessToken: Redacted.make("workos") } as WorkOSAuth;
const key = await generateKeyPair("RS256");
const publicKey = await exportJWK(key.publicKey);
const grants: URLSearchParams[] = [];
let scope = "";
let nonce = "";
let lifetime = 3600;

beforeEach(() => {
  resetFakeVault();
  grants.length = 0;
  scope = "openid resource.invoke chatgpt.tokens.use.direct";
  lifetime = 3600;
  vi.stubEnv("CHATGPT_CLIENT_ID", clientId);
  vi.stubEnv("CHATGPT_REDIRECT_URI", redirectUri);
  vi.stubGlobal("fetch", async (input: string | URL, init: RequestInit) => {
    const url = new URL(input);
    if (url.pathname === "/.well-known/openid-configuration") return Response.json({
      issuer, authorization_endpoint: issuer + "/authorize", token_endpoint: issuer + "/token",
      jwks_uri: issuer + "/keys", revocation_endpoint: issuer + "/revoke",
    });
    if (url.pathname === "/keys") return Response.json({ keys: [{ ...publicKey, kid: "test" }] });
    if (url.pathname === "/v1/models") {
      expect(new Headers(init.headers).get("authorization")).toBe("Bearer access");
      return Response.json({ models: [
        { slug: "hidden", display_name: "Hidden", visibility: "hide" },
        { slug: "gpt-test", display_name: "GPT Test", visibility: "list" },
      ] });
    }
    if (!(init.body instanceof URLSearchParams)) throw new Error("Expected a form");
    const form = init.body;
    grants.push(form);
    if (url.pathname === "/revoke") return new Response(null);
    if (form.get("grant_type") === "refresh_token") {
      return Response.json({ token_type: "Bearer", access_token: "renewed", refresh_token: "rotated", expires_in: 3600 });
    }
    const idToken = await new SignJWT({ nonce }).setProtectedHeader({ alg: "RS256", kid: "test" })
      .setIssuer(issuer).setSubject("subject").setAudience(clientId).setIssuedAt().setExpirationTime("5m").sign(key.privateKey);
    return Response.json({ id_token: idToken, token_type: "Bearer", access_token: "access", refresh_token: "refresh", expires_in: lifetime, scope });
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const start = Effect.gen(function* () {
  const url = new URL(yield* startChatGPT(auth));
  nonce = url.searchParams.get("nonce")!;
  return {
    params: new URLSearchParams({ state: url.searchParams.get("state")!, code: "code" }),
    challenge: url.searchParams.get("code_challenge"),
  };
});

describe("ChatGPT plan authorization", () => {
  it("binds a single use grant to the WorkOS session, verifies PKCE and lists only eligible models", async () => {
    await Effect.runPromise(Effect.gen(function* () {
      yield* saveHarnessKey("owner", "openai", "sk-saved-1234");
      const { params, challenge } = yield* start;
      yield* Effect.flip(finishChatGPT({ ...auth, sessionId: "other" }, params));
      yield* finishChatGPT(auth, params);
      yield* Effect.flip(finishChatGPT(auth, params));
      expect(grants).toHaveLength(1);
      expect(grants[0]!.get("redirect_uri")).toBe(redirectUri);
      expect(createHash("sha256").update(grants[0]!.get("code_verifier")!).digest("base64url")).toBe(challenge);
      const keys = yield* readHarnessKeys("owner");
      expect(harnessKeyHints(keys)).toEqual({ openai: { hint: "1234" } });
      const id = keys.chatgpt!.id;
      expect((yield* chatGPTModels("owner", id)).models.map((model) => model.id)).toEqual(["gpt-test"]);
      expect(yield* disconnectChatGPT("owner")).toBe(true);
      expect(grants.at(-1)?.get("token")).toBe("refresh");
      yield* Effect.flip(chatGPTAccessToken("owner", id));
      expect(yield* readHarnessKeys("owner")).toEqual({ openai: "sk-saved-1234" });
    }).pipe(Effect.provide(fakeWorkOSLayer)));
  });

  it("rejects mismatched state, identity-only grants and an invalid nonce", async () => {
    await Effect.runPromise(Effect.gen(function* () {
      const { params } = yield* start;
      params.set("state", "other");
      yield* Effect.flip(finishChatGPT(auth, params));
      expect(grants).toHaveLength(0);
      scope = "openid profile email";
      yield* Effect.flip(finishChatGPT(auth, (yield* start).params));
      scope = "resource.invoke chatgpt.tokens.use.direct";
      const attempt = yield* start;
      nonce = "wrong";
      yield* Effect.flip(finishChatGPT(auth, attempt.params));
      expect(yield* readHarnessKeys("owner")).toEqual({});
    }).pipe(Effect.provide(fakeWorkOSLayer)));
  });

  it("rotates an expiring token once across concurrent workers", async () => {
    lifetime = 20;
    await Effect.runPromise(Effect.gen(function* () {
      yield* finishChatGPT(auth, (yield* start).params);
      const id = (yield* readHarnessKeys("owner")).chatgpt!.id;
      const access = chatGPTAccessToken("owner", id);
      expect(yield* Effect.all([access, access], { concurrency: "unbounded" })).toEqual(["renewed", "renewed"]);
      expect(grants.map((grant) => grant.get("grant_type"))).toEqual(["authorization_code", "refresh_token"]);
      expect((yield* readHarnessKeys("owner")).chatgpt?.refreshToken).toBe("rotated");
    }).pipe(Effect.provide(fakeWorkOSLayer)));
  });
});
