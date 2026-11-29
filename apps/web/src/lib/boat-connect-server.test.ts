import { getFunctionName } from "convex/server";
import { Effect, Layer, Option, Redacted } from "effect";
import { Base64Url } from "effect/encoding";
import { HttpServerRequest } from "effect/http";
import { describe, expect, it } from "vite-plus/test";

import { finishBoatConnect, startBoatConnect } from "#/lib/boat-connect-server";
import { ConvexServer } from "#/lib/convex-server";
import { WorkOSSession } from "#/lib/workos-session";

function convex() {
  const calls: Array<{ name: string; args: Record<string, string> }> = [];
  const action = (ref: Parameters<typeof getFunctionName>[0], args: Record<string, string>) => {
    calls.push({ name: getFunctionName(ref), args });
    return Effect.succeed(calls.at(-1)!.name === "boatAccounts:authorizationUrl" ? "https://boat.dev/api/boat/oauth2/authorize?x=1" : null);
  };
  return { calls, layer: Layer.succeed(ConvexServer, { action } as unknown as ConvexServer["Service"]) };
}

const signedIn = (userId: string) => WorkOSSession.layerTest(Option.some({
  user: { id: userId } as never,
  accessToken: Redacted.make("token"),
  sessionId: "session",
}));

const asRequest = (request: Request, userId = "user-1") => <A, E>(effect: Effect.Effect<A, E, WorkOSSession | HttpServerRequest.HttpServerRequest>) =>
  effect.pipe(Effect.provide(signedIn(userId)), Effect.provideService(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(request)));

const cookieValue = (response: Response) => response.headers.get("set-cookie")!.split(";")[0]!;

const SETTINGS = "https://autopr.dev/dashboard?settings=sandboxes";

async function start(query = "") {
  const server = convex();
  const request = new Request(`https://autopr.dev/api/boat/connect${query}`);
  const response = await Effect.runPromise(startBoatConnect(request).pipe(Effect.provide(server.layer), asRequest(request)));
  const pending = JSON.parse(new TextDecoder().decode(
    Base64Url.decode(cookieValue(response).split("=")[1]!).pipe((result) => result._tag === "Success" ? result.success : new Uint8Array()),
  )) as { state: string; verifier: string };
  return { response, pending, cookie: cookieValue(response), calls: server.calls };
}

const finish = (query: string, cookie?: string, userId?: string) => {
  const server = convex();
  const request = new Request(`https://autopr.dev/api/boat/callback?${query}`, cookie ? { headers: { cookie } } : undefined);
  return Effect.runPromise(Effect.result(finishBoatConnect(request).pipe(Effect.provide(server.layer), asRequest(request, userId))))
    .then((result) => ({ result, calls: server.calls }));
};

describe("Boat connect", () => {
  it("sends the browser to Boat with a PKCE challenge and remembers the verifier in a short-lived cookie", async () => {
    const { response, pending, calls } = await start();
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("https://boat.dev/api/boat/oauth2/authorize?x=1");
    expect(response.headers.get("set-cookie")).toMatch(/Path=\/api\/boat; HttpOnly; SameSite=Lax; Max-Age=600; Secure$/);

    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(pending.verifier));
    expect(calls).toEqual([{
      name: "boatAccounts:authorizationUrl",
      args: {
        redirectUri: "https://autopr.dev/api/boat/callback",
        state: pending.state,
        codeChallenge: Base64Url.encode(new Uint8Array(digest)),
      },
    }]);
  });

  it("always returns to Sandboxes settings, whatever the connect link asked for", async () => {
    const { pending, cookie } = await start(`?returnTo=${encodeURIComponent("/\t/evil.example")}`);
    const { result } = await finish(`code=code-1&state=${pending.state}`, cookie);
    if (result._tag !== "Success") throw result.failure;
    expect(result.success.headers.get("location")).toBe(SETTINGS);
  });

  it("exchanges the code with the remembered verifier and returns to settings", async () => {
    const { pending, cookie } = await start();
    const { result, calls } = await finish(`code=code-1&state=${pending.state}`, cookie);
    if (result._tag !== "Success") throw result.failure;
    expect(result.success.status).toBe(302);
    expect(result.success.headers.get("location")).toBe(SETTINGS);
    expect(result.success.headers.get("set-cookie")).toContain("Max-Age=0");
    expect(calls).toEqual([{
      name: "boatAccounts:connect",
      args: { code: "code-1", codeVerifier: pending.verifier, redirectUri: "https://autopr.dev/api/boat/callback" },
    }]);
  });

  it("returns to settings without connecting when the user cancels on Boat", async () => {
    const { pending, cookie } = await start();
    const { result, calls } = await finish(`error=access_denied&state=${pending.state}`, cookie);
    expect(result._tag).toBe("Success");
    expect(calls).toEqual([]);
  });

  it("rejects a callback finished by a different Autopr user than the one who started it", async () => {
    const { pending, cookie } = await start();
    const { result, calls } = await finish(`code=code-1&state=${pending.state}`, cookie, "user-2");
    if (result._tag !== "Failure") throw new Error("expected a failure");
    expect(result.failure).toMatchObject({ status: 400, code: "BOAT_CONNECT_EXPIRED" });
    expect(calls).toEqual([]);
  });

  it("rejects a callback whose state does not match this browser's sign-in", async () => {
    const { cookie } = await start();
    for (const [query, header] of [["code=code-1&state=forged", cookie], ["code=code-1&state=x", undefined]] as const) {
      const { result, calls } = await finish(query, header);
      if (result._tag !== "Failure") throw new Error("expected a failure");
      expect(result.failure).toMatchObject({ status: 400, code: "BOAT_CONNECT_EXPIRED" });
      expect(calls).toEqual([]);
    }
  });
});
