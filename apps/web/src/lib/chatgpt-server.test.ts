import { createHash } from "node:crypto";

import { AUTH_CLAIM, DEFAULT_CLIENT_ID } from "@opencoredev/loginwithchatgpt-core";
import { streamText } from "ai";
import { Effect, Fiber, Redacted } from "effect";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { userModel } from "./agent-model-server";
import { codexUsage, deviceSignIn } from "./chatgpt-device-server";
import { chatGPTSession, chatGPTModels, disconnectChatGPT, finishChatGPT, startChatGPT } from "./chatgpt-server";
import { activeChatGPT, harnessKeyHints, readHarnessKeys, removeHarnessKey, saveHarnessKey, selectOpenAISource, updateChatGPT } from "./harness-keys-server";
import type { WorkOSAuth } from "./workos-session";
import { fakeVault, fakeWorkOSLayer, resetFakeVault } from "./workos-vault-store.fake";

const issuer = "https://auth.openai.com";
const clientId = "oaiapp_test";
const redirectUri = "https://app.test/api/harness/chatgpt";
const auth = { user: { id: "owner", email: "owner@example.com", emailVerified: true }, sessionId: "session", accessToken: Redacted.make("workos") } as WorkOSAuth;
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
  vi.useRealTimers();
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
      yield* Effect.flip(finishChatGPT(auth, new URLSearchParams({ code: "other", state: "other" })));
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
      yield* Effect.flip(chatGPTSession("owner", id));
      expect(yield* readHarnessKeys("owner")).toEqual({ openai: "sk-saved-1234" });
    }).pipe(Effect.provide(fakeWorkOSLayer)));
  });

  it("keeps a saved key and the plan independent when changing the billing source", async () => {
    await Effect.runPromise(Effect.gen(function* () {
      yield* finishChatGPT(auth, (yield* start).params);
      yield* Effect.flip(selectOpenAISource("owner", "key"));
      yield* saveHarnessKey("owner", "openai", "sk-new-1234");
      const plan = activeChatGPT(yield* readHarnessKeys("owner"));
      expect(plan).toBeDefined();
      yield* selectOpenAISource("owner", "key");
      yield* saveHarnessKey("owner", "openai", "sk-replaced-4321");
      expect(activeChatGPT(yield* readHarnessKeys("owner"))).toBeUndefined();
      expect((yield* chatGPTSession("owner", plan!.id)).accessToken).toBe("access");
      yield* removeHarnessKey("owner", "openai");
      expect(activeChatGPT(yield* readHarnessKeys("owner"))).toEqual(plan);
    }).pipe(Effect.provide(fakeWorkOSLayer)));
  });

  it.each(["HTTP", "Codex", "stream"])("pauses on a %s plan limit until the user resumes, even with a saved key", async (kind) => {
    await Effect.runPromise(Effect.gen(function* () {
      yield* finishChatGPT(auth, (yield* start).params);
      yield* saveHarnessKey("owner", "openai", "sk-saved-1234");
      const id = (yield* readHarnessKeys("owner")).chatgpt!.id;
      const { model } = yield* userModel("owner", { provider: "openai", model: "gpt-test", chatGPTSessionId: id });
      const error = { code: "subscription_sharing_usage_limit_exceeded", message: "Usage limit reached", param: null };
      const frame = { type: "error", sequence_number: 1, ...error };
      const limit = vi.fn(async () => {
        if (kind === "Codex") return Response.json({ error: { type: "usage_limit_reached", message: "Usage limit reached" } }, { status: 429 });
        if (kind === "HTTP") return Response.json({ error: { type: "usage_limit_error", ...error } }, { status: 429 });
        return new Response(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`, { headers: { "Content-Type": "text/event-stream" } });
      });
      vi.stubGlobal("fetch", limit);
      const onError = vi.fn();
      yield* Effect.promise(() => streamText({ model, prompt: "test", onError }).consumeStream());
      expect(limit).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledWith(expect.objectContaining({
        error: expect.objectContaining({ message: expect.stringContaining("ChatGPT usage limit") }),
      }));
      expect(activeChatGPT(yield* readHarnessKeys("owner"))?.limitReached).toBe(true);
      yield* Effect.flip(chatGPTSession("owner", id));
      yield* selectOpenAISource("owner", "chatgpt");
      expect((yield* chatGPTSession("owner", id)).accessToken).toBe("access");
    }).pipe(Effect.provide(fakeWorkOSLayer)));
  });

  it("rejects identity-only grants and an invalid nonce", async () => {
    await Effect.runPromise(Effect.gen(function* () {
      scope = "openid profile email";
      yield* Effect.flip(finishChatGPT(auth, (yield* start).params));
      scope = "resource.invoke chatgpt.tokens.use.direct";
      const attempt = yield* start;
      nonce = "wrong";
      yield* Effect.flip(finishChatGPT(auth, attempt.params));
      expect(yield* readHarnessKeys("owner")).toEqual({});
    }).pipe(Effect.provide(fakeWorkOSLayer)));
  });

  it("rejects discovery metadata that would send the grant outside OpenAI", async () => {
    vi.stubGlobal("fetch", async () => Response.json({
      issuer, authorization_endpoint: issuer + "/authorize", jwks_uri: issuer + "/keys", token_endpoint: issuer + ".example.org/token",
    }));
    await Effect.runPromise(Effect.flip(startChatGPT(auth)).pipe(Effect.provide(fakeWorkOSLayer)));
  });

  it("keeps credentials after transient errors and clears a rejected grant without switching to the saved key", async () => {
    lifetime = 20;
    await Effect.runPromise(Effect.gen(function* () {
      yield* saveHarnessKey("owner", "openai", "sk-saved-1234");
      yield* finishChatGPT(auth, (yield* start).params);
      const id = (yield* readHarnessKeys("owner")).chatgpt!.id;
      const fallback = globalThis.fetch;
      const refresh = vi.fn()
        .mockResolvedValueOnce(new Response(null, { status: 503 }))
        .mockResolvedValueOnce(Response.json({ error: { code: "invalid_grant" } }, { status: 400 }));
      vi.stubGlobal("fetch", (url: string, init: RequestInit) => url.endsWith("/token") ? refresh() : fallback(url, init));
      yield* Effect.flip(chatGPTSession("owner", id));
      expect((yield* readHarnessKeys("owner")).chatgpt?.refreshToken).toBe("refresh");
      yield* Effect.flip(chatGPTSession("owner", id));
      yield* Effect.flip(chatGPTSession("owner", id));
      expect(refresh).toHaveBeenCalledTimes(2);
      const keys = yield* readHarnessKeys("owner");
      expect(keys.openai).toBe("sk-saved-1234");
      expect(activeChatGPT(keys)).toMatchObject({ id, accessToken: "", refreshToken: "" });
    }).pipe(Effect.provide(fakeWorkOSLayer)));
  });

  it("preserves Resume when a usage refresh finishes", async () => {
    lifetime = 20;
    await Effect.runPromise(Effect.gen(function* () {
      yield* finishChatGPT(auth, (yield* start).params);
      const { chatgpt } = yield* updateChatGPT("owner", (session) => Effect.succeed({ ...session!, limitReached: true }));
      const fallback = globalThis.fetch;
      vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
        if (url.endsWith("/token")) await Effect.runPromise(selectOpenAISource("owner", "chatgpt").pipe(Effect.provide(fakeWorkOSLayer)));
        return fallback(url, init);
      });
      yield* chatGPTSession("owner", chatgpt!.id, "usage");
      expect((yield* chatGPTSession("owner", chatgpt!.id)).accessToken).toBe("renewed");
    }).pipe(Effect.provide(fakeWorkOSLayer)));
  });

  it("rotates an expiring token once across concurrent workers", async () => {
    lifetime = 20;
    await Effect.runPromise(Effect.gen(function* () {
      yield* finishChatGPT(auth, (yield* start).params);
      const id = (yield* readHarnessKeys("owner")).chatgpt!.id;
      const access = Effect.map(chatGPTSession("owner", id), (session) => session.accessToken);
      expect(yield* Effect.all([access, access], { concurrency: "unbounded" })).toEqual(["renewed", "renewed"]);
      expect(grants.map((grant) => grant.get("grant_type"))).toEqual(["authorization_code", "refresh_token"]);
      expect((yield* readHarnessKeys("owner")).chatgpt?.refreshToken).toBe("rotated");
    }).pipe(Effect.provide(fakeWorkOSLayer)));
  });
});

describe("ChatGPT device login", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.stubEnv("CHATGPT_CLIENT_ID", undefined);
    vi.stubEnv("CHATGPT_REDIRECT_URI", undefined);
    vi.stubEnv("CHATGPT_DEVICE_LOGIN", undefined);
    vi.stubEnv("CHATGPT_CLIENT_SECRET", undefined);
    const fallback = globalThis.fetch;
    let polls = 0;
    vi.stubGlobal("fetch", async (input: string, init: RequestInit) => {
      const url = new URL(input);
      if (url.pathname === "/api/accounts/deviceauth/usercode") {
        return Response.json({ device_auth_id: "private", user_code: "TEST-CODE", interval: "5" });
      }
      if (url.pathname === "/api/accounts/deviceauth/token") {
        if (!polls++) return new Response(null, { status: 403 });
        return Response.json({ authorization_code: "code", code_verifier: "verifier", code_challenge: "challenge" });
      }
      if (url.pathname === "/oauth/token") {
        if (typeof init.body === "string") {
          expect(JSON.parse(init.body)).toMatchObject({ grant_type: "refresh_token", refresh_token: "device-refresh", client_id: DEFAULT_CLIENT_ID });
          return Response.json({ access_token: "fresh", refresh_token: "rotated", expires_in: 3600 });
        }
        const idToken = await new SignJWT({ email: "Owner@example.com", email_verified: true, [AUTH_CLAIM]: { chatgpt_account_id: "account" } })
          .setProtectedHeader({ alg: "RS256", kid: "test" }).setIssuer(issuer).setSubject("user")
          .setAudience(DEFAULT_CLIENT_ID).setIssuedAt().setExpirationTime("5m").sign(key.privateKey);
        return Response.json({ access_token: "device-access", refresh_token: "device-refresh", expires_in: 30, id_token: idToken });
      }
      if (url.origin === "https://chatgpt.com") {
        const headers = new Headers(init.headers);
        expect(headers.get("authorization")).toBe("Bearer fresh");
        expect(headers.get("chatgpt-account-id")).toBe("account");
        if (url.pathname === "/backend-api/wham/usage") return Response.json({ rate_limit: {
          primary_window: { used_percent: 26, limit_window_seconds: 604800, reset_at: 2000000000 },
          secondary_window: { used_percent: 0, limit_window_seconds: 18000 },
        } });
        expect(url.pathname).toBe("/backend-api/codex/models");
        expect(url.searchParams.get("client_version")).toBeTruthy();
        return Response.json({ models: [{ slug: "gpt-test", display_name: "Test", visibility: "list" }] });
      }
      return fallback(input, init);
    });
  });

  it("binds device approval to the initiating browser and rotates credentials for models and limits", async () => {
    await Effect.runPromise(Effect.gen(function* () {
      const challenge = yield* deviceSignIn(auth, { action: "start" });
      if (!challenge.id) throw new Error("Missing challenge");
      expect(challenge).toEqual({ id: expect.any(String), userCode: "TEST-CODE", verificationUrl: issuer + "/codex/device", interval: 5 });
      const poll = { action: "poll", id: challenge.id } as const;
      yield* Effect.flip(deviceSignIn({ ...auth, sessionId: "another" }, poll));
      yield* Effect.flip(deviceSignIn(auth, { action: "start" }));
      expect(yield* deviceSignIn(auth, poll)).toEqual({ connected: false });
      vi.advanceTimersByTime(5000);
      expect(yield* deviceSignIn(auth, poll)).toEqual({ connected: false });
      expect(yield* readHarnessKeys("owner")).toEqual({});
      vi.advanceTimersByTime(5000);
      expect(yield* deviceSignIn(auth, poll)).toEqual({ connected: true });
      yield* Effect.flip(deviceSignIn(auth, poll));
      const plan = (yield* readHarnessKeys("owner")).chatgpt!;
      expect((yield* chatGPTModels("owner", plan.id)).defaultModel).toBe("gpt-test");
      expect(yield* codexUsage("owner")).toEqual([
        { label: "5h", remaining: 100, resetAt: null }, { label: "7d", remaining: 74, resetAt: 2000000000000 },
      ]);
      expect(yield* disconnectChatGPT("owner")).toBe(true);
      expect(grants.at(-1)?.get("token")).toBe("rotated");
    }).pipe(Effect.provide(fakeWorkOSLayer)));
  });

  it("rejects and revokes approval from another email without linking the subscription", async () => {
    const other = { ...auth, user: { ...auth.user, email: "other@example.com" } };
    await Effect.runPromise(Effect.gen(function* () {
      const challenge = yield* deviceSignIn(other, { action: "start" });
      if (!challenge.id) throw new Error("Missing challenge");
      const poll = { action: "poll", id: challenge.id } as const;
      vi.advanceTimersByTime(5000);
      yield* deviceSignIn(other, poll);
      vi.advanceTimersByTime(5000);
      expect(yield* Effect.flip(deviceSignIn(other, poll))).toMatchObject({ code: "ACCOUNT_MISMATCH" });
      expect(grants.at(-1)?.get("token")).toBe("device-refresh");
      expect(yield* readHarnessKeys("owner")).toEqual({});
    }).pipe(Effect.provide(fakeWorkOSLayer)));
  });

  it("reports the connection when Cancel overlaps the final Vault write", async () => {
    await Effect.runPromise(Effect.gen(function* () {
      const { id } = yield* deviceSignIn(auth, { action: "start" });
      if (!id) throw new Error("Missing challenge");
      const poll = deviceSignIn(auth, { action: "poll", id });
      vi.advanceTimersByTime(5000);
      yield* poll;
      vi.advanceTimersByTime(5000);
      const writing = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const create = fakeVault.createObject.getMockImplementation()!;
      fakeVault.createObject.mockImplementationOnce(async (input) => {
        writing.resolve();
        await release.promise;
        return create(input);
      });
      const approval = yield* Effect.forkChild(poll);
      yield* Effect.promise(() => writing.promise);
      const cancel = yield* Effect.forkChild(deviceSignIn(auth, { action: "cancel", id }));
      yield* Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)));
      release.resolve();
      expect(yield* Fiber.join(cancel)).toEqual({ connected: true });
      yield* Fiber.join(approval);
    }).pipe(Effect.provide(fakeWorkOSLayer)));
  });

  it("invalidates cancelled codes and respects the deployment opt-out", async () => {
    await Effect.runPromise(Effect.gen(function* () {
      const challenge = yield* deviceSignIn(auth, { action: "start" });
      if (!challenge.id) throw new Error("Missing challenge");
      yield* deviceSignIn(auth, { action: "cancel", id: challenge.id });
      vi.advanceTimersByTime(10_000);
      yield* Effect.flip(deviceSignIn(auth, { action: "poll", id: challenge.id }));
      vi.stubEnv("CHATGPT_DEVICE_LOGIN", "false");
      yield* Effect.flip(deviceSignIn(auth, { action: "start" }));
      expect(yield* readHarnessKeys("owner")).toEqual({});
    }).pipe(Effect.provide(fakeWorkOSLayer)));
  });
});
