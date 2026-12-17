import { createHash } from "node:crypto";

import { streamText } from "ai";
import { Effect, Redacted } from "effect";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { userModel } from "./agent-model-server";
import { chatGPTSession, chatGPTModels, disconnectChatGPT, finishChatGPT, startChatGPT } from "./chatgpt-server";
import { activeChatGPT, harnessKeyHints, readHarnessKeys, removeHarnessKey, saveHarnessKey, selectOpenAISource } from "./harness-keys-server";
import type { WorkOSAuth } from "./workos-session";
import { fakeWorkOSLayer, resetFakeVault } from "./workos-vault-store.fake";

const issuer = "https://auth.openai.com";
const clientId = "oaiapp_test";
const redirectUri = "https://app.test/api/harness/chatgpt";
const auth = { user: { id: "owner", email: "owner@example.com", emailVerified: true }, sessionId: "session", accessToken: Redacted.make("workos") } as WorkOSAuth;
const key = await generateKeyPair("RS256");
const publicKey = await exportJWK(key.publicKey);
const grants: URLSearchParams[] = [];
let subject = "";
let scope = "";
let nonce = "";
let lifetime = 3600;

beforeEach(() => {
  resetFakeVault();
  grants.length = 0;
  subject = "subject";
  vi.stubEnv("CHATGPT_CLIENT_SECRET", undefined);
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
    const idToken = await new SignJWT({ nonce, email: "owner@example.com" }).setProtectedHeader({ alg: "RS256", kid: "test" })
      .setIssuer(issuer).setSubject(subject).setAudience(clientId).setIssuedAt().setExpirationTime("5m").sign(key.privateKey);
    return Response.json({ id_token: idToken, token_type: "Bearer", access_token: "access", refresh_token: "refresh", expires_in: lifetime, scope });
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const begin = Effect.fnUntraced(function* (origin: string, account?: string) {
  const url = new URL(yield* startChatGPT(auth, origin, account));
  nonce = url.searchParams.get("nonce")!;
  const callback = new URL(url.searchParams.get("redirect_uri")!);
  callback.search = new URLSearchParams({ state: url.searchParams.get("state")!, code: "code" }).toString();
  return { callback, request: url.searchParams, challenge: url.searchParams.get("code_challenge") };
});
const start = begin("https://app.test");

describe("ChatGPT plan authorization", () => {
  it("binds a single use grant to the WorkOS session, verifies PKCE and lists only eligible models", async () => {
    await Effect.runPromise(Effect.gen(function* () {
      yield* saveHarnessKey("owner", "openai", "sk-saved-1234");
      const { callback, challenge } = yield* start;
      yield* Effect.flip(finishChatGPT({ ...auth, sessionId: "other" }, callback));
      yield* Effect.flip(finishChatGPT(auth, new URL(redirectUri + "?state=other&code=other")));
      yield* finishChatGPT(auth, callback);
      yield* Effect.flip(finishChatGPT(auth, callback));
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
      const disconnected = yield* readHarnessKeys("owner");
      expect(disconnected.openai).toBe("sk-saved-1234");
      expect(disconnected.chatgpt).toBeUndefined();
    }).pipe(Effect.provide(fakeWorkOSLayer)));
  });

  it("keeps a saved key and the plan independent when changing the billing source", async () => {
    await Effect.runPromise(Effect.gen(function* () {
      yield* finishChatGPT(auth, (yield* start).callback);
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

  it.each(["HTTP", "response.failed", "stream"])("pauses on a %s plan limit until the user resumes, even with a saved key", async (kind) => {
    await Effect.runPromise(Effect.gen(function* () {
      yield* finishChatGPT(auth, (yield* start).callback);
      yield* saveHarnessKey("owner", "openai", "sk-saved-1234");
      const id = (yield* readHarnessKeys("owner")).chatgpt!.id;
      const { model } = yield* userModel("owner", { provider: "openai", model: "gpt-test", chatGPTSessionId: id });
      const error = { code: "subscription_sharing_usage_limit_exceeded", message: "Usage limit reached", param: null };
      const frame = kind === "response.failed"
        ? { type: kind, sequence_number: 1, response: { error } }
        : { type: "error", sequence_number: 1, ...error };
      const limit = vi.fn(async () => {
        if (kind === "HTTP") return Response.json({ error: { type: "usage_limit_error", ...error } }, { status: 429 });
        const started = { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_1" } };
        const events = kind === "response.failed" ? [started, frame] : [frame];
        const body = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
        return new Response(body + "data: [DONE]\n\n", { headers: { "Content-Type": "text/event-stream" } });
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

  it("keeps identity-only grants out of billing and rejects an invalid nonce", async () => {
    await Effect.runPromise(Effect.gen(function* () {
      scope = "openid profile email";
      expect(yield* finishChatGPT(auth, (yield* start).callback)).toBe("consent");
      scope = "resource.invoke chatgpt.tokens.use.direct";
      const attempt = yield* start;
      nonce = "wrong";
      yield* Effect.flip(finishChatGPT(auth, attempt.callback));
      expect((yield* readHarnessKeys("owner")).chatgpt).toBeUndefined();
    }).pipe(Effect.provide(fakeWorkOSLayer)));
  });

  it("rejects discovery metadata that would send the grant outside OpenAI", async () => {
    vi.stubGlobal("fetch", async () => Response.json({
      issuer, authorization_endpoint: issuer + "/authorize", jwks_uri: issuer + "/keys", token_endpoint: issuer + ".example.org/token",
    }));
    await Effect.runPromise(Effect.flip(startChatGPT(auth, "https://app.test")).pipe(Effect.provide(fakeWorkOSLayer)));
  });

  it("keeps credentials after transient errors and clears a rejected grant without switching to the saved key", async () => {
    lifetime = 20;
    await Effect.runPromise(Effect.gen(function* () {
      yield* saveHarnessKey("owner", "openai", "sk-saved-1234");
      yield* finishChatGPT(auth, (yield* start).callback);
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

  it("rotates an expiring token once across concurrent workers", async () => {
    lifetime = 20;
    await Effect.runPromise(Effect.gen(function* () {
      yield* finishChatGPT(auth, (yield* start).callback);
      const id = (yield* readHarnessKeys("owner")).chatgpt!.id;
      const access = Effect.map(chatGPTSession("owner", id), (session) => session.accessToken);
      expect(yield* Effect.all([access, access], { concurrency: "unbounded" })).toEqual(["renewed", "renewed"]);
      expect(grants.map((grant) => grant.get("grant_type"))).toEqual(["authorization_code", "refresh_token"]);
      expect((yield* readHarnessKeys("owner")).chatgpt?.refreshToken).toBe("rotated");
    }).pipe(Effect.provide(fakeWorkOSLayer)));
  });
});

describe("Open-source ChatGPT registration", () => {
  const origin = "http://127.0.0.1:3001";

  beforeEach(() => {
    vi.stubEnv("CHATGPT_CLIENT_ID", undefined);
    vi.stubEnv("CHATGPT_REDIRECT_URI", undefined);
    vi.stubEnv("WORKOS_REDIRECT_URI", origin + "/callback");
  });

  it("exchanges and refreshes with the issued ID, then reuses the registration and host after disconnect", async () => {
    lifetime = 20;
    await Effect.runPromise(Effect.gen(function* () {
      const { request, callback } = yield* begin(origin);
      const host = request.get("ext_agent_host_id");
      expect(host).toMatch(/^urn:uuid:[a-f0-9-]{36}$/);
      expect(Object.fromEntries(request)).toMatchObject({
        client_id: "dynamic_agent_client", agent_name_hint: "Autopr", code_challenge_method: "S256",
        redirect_uri: origin + "/api/harness/chatgpt", resource: "https://api.openai.com/v1",
        scope: "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct",
      });
      callback.searchParams.set("client_id", clientId);
      expect(yield* finishChatGPT(auth, callback)).toBe("welcome");
      const session = (yield* readHarnessKeys("owner")).chatgpt!;
      expect(session).toMatchObject({ clientId, hostId: host, subject, scope });
      expect((yield* chatGPTSession("owner", session.id)).accessToken).toBe("renewed");
      expect(grants[0]?.get("redirect_uri")).toBe(request.get("redirect_uri"));
      expect(grants[1]?.has("scope")).toBe(false);
      expect((yield* begin(origin)).request.get("id_token_hint")).toBe(session.idToken);
      yield* disconnectChatGPT("owner");
      expect(grants.map((form) => form.get("client_id"))).toEqual([clientId, clientId, clientId]);
      const again = yield* begin(origin, clientId);
      expect(again.request.get("client_id")).toBe(clientId);
      expect(again.request.get("ext_agent_host_id")).toBe(host);
      expect(again.request.has("agent_name_hint")).toBe(false);
      expect(again.request.has("id_token_hint")).toBe(false);
      expect(again.challenge).not.toBe(request.get("code_challenge"));
      expect(yield* finishChatGPT(auth, again.callback)).toBe("connected");
    }).pipe(Effect.provide(fakeWorkOSLayer)));
  });

  it("rejects denied or incomplete callbacks before exchange and only accepts the registered identity on return", async () => {
    await Effect.runPromise(Effect.gen(function* () {
      for (const query of ["", "&client_id=dynamic_agent_client", "&error=access_denied&client_id=oaiapp_test"]) {
        const { callback } = yield* begin(origin);
        callback.search += query;
        yield* Effect.flip(finishChatGPT(auth, callback));
        callback.searchParams.delete("error");
        callback.searchParams.set("client_id", clientId);
        yield* Effect.flip(finishChatGPT(auth, callback));
      }
      expect(grants).toHaveLength(0);
      const first = yield* begin(origin);
      first.callback.searchParams.set("client_id", clientId);
      scope = "openid profile email";
      expect(yield* finishChatGPT(auth, first.callback)).toBe("consent");
      const mismatch = yield* begin(origin, clientId);
      expect(mismatch.request.get("prompt")).toBe("consent");
      mismatch.callback.searchParams.set("client_id", "other");
      yield* Effect.flip(finishChatGPT(auth, mismatch.callback));
      expect(grants.filter((form) => form.has("code"))).toHaveLength(1);
      subject = "other";
      scope = "resource.invoke chatgpt.tokens.use.direct";
      yield* Effect.flip(finishChatGPT(auth, (yield* begin(origin, clientId)).callback));
      expect((yield* readHarnessKeys("owner")).chatgpt).toBeUndefined();
    }).pipe(Effect.provide(fakeWorkOSLayer)));
  });

  it("requires a matching loopback deployment and never falls back to a public client for hosted apps", async () => {
    await Effect.runPromise(Effect.gen(function* () {
      yield* Effect.flip(begin("https://app.test"));
      yield* Effect.flip(begin(origin, "someone-elses-client"));
      vi.stubEnv("WORKOS_REDIRECT_URI", "https://app.test/callback");
      yield* Effect.flip(begin(origin));
      yield* Effect.flip(begin("https://app.test"));
      vi.stubEnv("CHATGPT_CLIENT_ID", "dynamic_agent_client");
      vi.stubEnv("CHATGPT_REDIRECT_URI", redirectUri);
      yield* Effect.flip(begin("https://app.test"));
    }).pipe(Effect.provide(fakeWorkOSLayer)));
  });
});
